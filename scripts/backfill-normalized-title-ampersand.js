// Re-sync MediaItem.normalizedTitle for rows whose stored value no longer
// matches what normalizeTitleForSearch produces.
//
// Written for the change that made "&" normalize to the word "and" instead of
// being stripped as punctuation (see the comment on normalizeTitleForSearch in
// src/lib/mediaHelpers.js). Before it, "Pride & Prejudice" was stored as
// "pride prejudice" and a search for "Pride and Prejudice" asked for
// "pride and prejudice" — so the film could not be found by its own name.
//
// Not specific to that change, though: it recomputes from the current
// normalizer and writes back only where the stored value differs, so it is the
// right script to re-run after ANY edit to normalizeTitleForSearch. Safe to
// re-run; a second run finds nothing to do.
//
// This matters beyond search. Several exact-match lookups compare a freshly
// computed normalized title against the stored column — the Letterboxd and
// Goodreads CSV imports (src/routes/imports.js) and
// scripts/resolve-pending-imports.js — and a stale row makes those miss
// silently, reporting a film the catalogue already holds as "not found".
//
// Usage:
//   node scripts/backfill-normalized-title-ampersand.js --dry-run
//   node scripts/backfill-normalized-title-ampersand.js
//
// NOTE: local .env points DATABASE_URL at production. --dry-run reads only.
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { normalizeTitleForSearch } = require('../src/lib/mediaHelpers');

const prisma = new PrismaClient();

const DRY_RUN = process.argv.includes('--dry-run');

// Deliberately small. This database's volume is tight relative to
// max_wal_size and has crash-looped on a full disk before, so the write is
// spread over many small transactions rather than one large one. The row
// count here is in the low thousands, so the extra round-trips cost seconds.
const BATCH_SIZE = 25;

// Read in pages — the catalogue is ~72k rows and only the title and the
// stored normalized value are needed to decide whether a row is stale.
const SCAN_PAGE = 5000;

async function main() {
  console.log(DRY_RUN ? 'DRY RUN — no writes\n' : 'LIVE — writing to the database\n');

  const stale = [];
  let scanned = 0;
  let cursor = undefined;

  for (;;) {
    const page = await prisma.mediaItem.findMany({
      take: SCAN_PAGE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' },
      select: { id: true, title: true, normalizedTitle: true },
    });
    if (page.length === 0) break;

    for (const row of page) {
      const want = normalizeTitleForSearch(row.title);
      if (row.normalizedTitle !== want) stale.push({ id: row.id, title: row.title, from: row.normalizedTitle, to: want });
    }

    scanned += page.length;
    cursor = page[page.length - 1].id;
    process.stdout.write(`\rscanned ${scanned}…`);
  }

  console.log(`\rscanned ${scanned} rows; ${stale.length} stale\n`);
  if (stale.length === 0) return;

  const sample = stale.slice(0, 25);
  for (const s of sample) {
    console.log(`  ${JSON.stringify(s.title)}\n    ${JSON.stringify(s.from)} -> ${JSON.stringify(s.to)}`);
  }
  if (stale.length > sample.length) console.log(`  … and ${stale.length - sample.length} more`);

  if (DRY_RUN) {
    console.log('\nDry run, nothing written.');
    return;
  }

  console.log('');
  let updated = 0;
  for (let i = 0; i < stale.length; i += BATCH_SIZE) {
    const batch = stale.slice(i, i + BATCH_SIZE);
    // One bulk UPDATE per batch rather than one per row — tens of thousands
    // of individual awaits over the remote Railway connection have dropped
    // mid-run before (see scripts/backfill-normalized-title.js).
    await prisma.$executeRawUnsafe(
      `UPDATE "MediaItem" AS m
       SET "normalizedTitle" = v.normalized
       FROM (SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS normalized) AS v
       WHERE m.id = v.id`,
      batch.map(b => b.id),
      batch.map(b => b.to),
    );
    updated += batch.length;
    process.stdout.write(`\r${updated}/${stale.length}`);
  }

  console.log(`\nDone. Updated ${updated} rows.`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
