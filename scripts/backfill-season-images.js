// Fills in imageUrl (and description, where it's also missing) on TV season
// rows that were created without them.
//
// Usage:
//   node scripts/backfill-season-images.js --dry-run        # report only
//   node scripts/backfill-season-images.js --parent-only    # no TMDB calls
//   node scripts/backfill-season-images.js                  # full run
//   node scripts/backfill-season-images.js --limit=500      # a slice
//
// Dry run is NOT the default: this only ever fills a NULL, so the worst a
// mistaken run can do is put a poster on a page that had none.
//
// ── Why these rows exist ─────────────────────────────────────────────────
// Three scripts create season rows — sync-new-tv.js, sync-new-seasons.js and
// import-missing-tv.js — and all three shared one block that set title,
// slug, year, genres and cast but never imageUrl or description. The data
// was already in hand: getTvSeasonCast fetches
// /tv/{id}/season/{n}?append_to_response=credits, which carries poster_path
// and overview, and returned only the year and the cast list. That is fixed
// at source now; this is for the 20,542 of 25,410 season rows (80.8%)
// created before it was.
//
// ── Two passes, cheapest first ───────────────────────────────────────────
// 1. PARENT pass — no network at all. Copies the parent show's poster onto
//    its image-less seasons. On a 5,000-row sample, 89% of image-less
//    seasons had a parent that already has a poster, so this clears most of
//    the backlog in one pass with zero API calls. It is also exactly what
//    backfill-tv-seasons.js has always done for the rows it created.
// 2. TMDB pass — only for what pass 1 could not fix (parent has no poster
//    either). Fetches the season's own artwork, one call per row, rate
//    limited. --parent-only stops after pass 1.
//
// A season's own poster is better than the show's where TMDB has one, but
// not better enough to justify 20,000 API calls: the parent poster is the
// right image for the show, and a visible poster beats a placeholder. Rows
// filled from the parent are left eligible for a later --prefer-season run
// if that ever seems worth it.
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { getTvSeasonCast } = require('../src/services/mediaLookup');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Railway's Postgres volume is small relative to max_wal_size, and a few
// thousand updates in one transaction is the write shape that has filled the
// disk and crash-looped the database before. 25 at a time, same as
// tag-holidays.js.
const BATCH = 25;
const TMDB_GAP_MS = 120;   // ~8 req/s, well inside TMDB's limit

async function writeBatches(updates, label) {
  let done = 0;
  for (let i = 0; i < updates.length; i += BATCH) {
    const slice = updates.slice(i, i + BATCH);
    await Promise.all(slice.map(u =>
      prisma.mediaItem.update({ where: { id: u.id }, data: u.data })));
    done += slice.length;
    process.stdout.write(`\r  ${label}: written ${done}/${updates.length}`);
  }
  if (updates.length) process.stdout.write('\n');
  return done;
}

async function main() {
  const dryRun     = process.argv.includes('--dry-run');
  const parentOnly = process.argv.includes('--parent-only');
  const limitArg   = process.argv.find(a => a.startsWith('--limit='));
  const limit      = limitArg ? parseInt(limitArg.split('=')[1], 10) : null;
  if (limitArg && (!Number.isInteger(limit) || limit < 1)) {
    console.error('--limit must be a positive integer');
    process.exit(1);
  }

  const total = await prisma.mediaItem.count({
    where: { mediaType: 'TV_SHOW', parentId: { not: null } },
  });
  const rows = await prisma.mediaItem.findMany({
    where: { mediaType: 'TV_SHOW', parentId: { not: null }, imageUrl: null },
    select: {
      id: true, title: true, seasonNumber: true, description: true,
      parent: { select: { id: true, title: true, imageUrl: true, tmdbId: true } },
    },
    ...(limit ? { take: limit } : {}),
  });

  console.log(`season rows: ${total}`);
  console.log(`without an image: ${rows.length}${limit ? ` (limited to ${limit})` : ''}`);
  if (dryRun) console.log('DRY RUN — nothing will be written.');

  // ── Pass 1: inherit the parent's poster ────────────────────────────────
  const fromParent = rows.filter(r => r.parent?.imageUrl);
  const stillBlank = rows.filter(r => !r.parent?.imageUrl);
  console.log(`\npass 1 — parent has a poster : ${fromParent.length}`);
  console.log(`pass 2 — needs a TMDB lookup : ${stillBlank.length}`);
  console.log(`  of those, parent has no tmdbId (unfixable): ${stillBlank.filter(r => !r.parent?.tmdbId).length}`);

  if (!dryRun && fromParent.length) {
    const updates = fromParent.map(r => ({ id: r.id, data: { imageUrl: r.parent.imageUrl } }));
    await writeBatches(updates, 'pass 1');
  }

  if (parentOnly) {
    console.log(`\nStopping after pass 1 (--parent-only). ${stillBlank.length} row(s) left without an image.`);
    return;
  }

  // ── Pass 2: ask TMDB for the season's own artwork ──────────────────────
  const fixable = stillBlank.filter(r => r.parent?.tmdbId && r.seasonNumber != null);
  console.log(`\npass 2 — ${fixable.length} row(s) to look up${dryRun ? ' (dry run, no calls made)' : ''}`);

  if (dryRun || !fixable.length) {
    if (dryRun) console.log('\nDRY RUN — nothing written. Re-run without --dry-run.');
    return;
  }

  const updates = [];
  let checked = 0, noArt = 0, failed = 0;
  for (const r of fixable) {
    try {
      const season = await getTvSeasonCast(r.parent.tmdbId, r.seasonNumber);
      checked++;
      if (season?.imageUrl) {
        updates.push({
          id: r.id,
          data: {
            imageUrl: season.imageUrl,
            // Only fill a description that is actually missing — never
            // overwrite one somebody or an earlier import already wrote.
            ...(r.description ? {} : (season.description ? { description: season.description } : {})),
          },
        });
      } else {
        noArt++;
      }
    } catch (err) {
      failed++;
      if (failed <= 5) console.log(`\n  ✗ ${r.title}: ${err.message}`);
    }
    if (checked % 100 === 0) process.stdout.write(`\r  looked up ${checked}/${fixable.length}, found ${updates.length}`);
    await sleep(TMDB_GAP_MS);
  }
  process.stdout.write('\n');

  await writeBatches(updates, 'pass 2');

  console.log(`\nDone.`);
  console.log(`  filled from the parent show : ${dryRun ? 0 : fromParent.length}`);
  console.log(`  filled from TMDB            : ${updates.length}`);
  console.log(`  TMDB had no season artwork  : ${noArt}`);
  console.log(`  lookup failed               : ${failed}`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
