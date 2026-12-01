// Tags holiday films and shows with "Holiday" plus the specific holiday —
// Christmas, Halloween, Thanksgiving and so on.
//
// Usage:
//   node scripts/tag-holidays.js                      # dry run, every holiday
//   node scripts/tag-holidays.js --holiday=Christmas  # dry run, one holiday
//   node scripts/tag-holidays.js --apply              # write the tags
//
// Note the inversion from bulk-import.js, which writes unless you pass
// --dry-run. This one is the other way round and needs --apply, because it
// UPDATES hundreds of existing catalogue rows rather than inserting new
// ones. A mistaken run here edits the live catalogue; a mistaken dry run
// costs nothing.
//
// It only ever ADDS tags. Existing tags are preserved (Batman Returns keeps
// "DC", Hawkeye keeps "Marvel"/"MCU"), everything goes through normalizeTags
// so casing and dedupe match every other tag write, and a title that already
// carries the holiday tag is skipped.
//
// ── Why two tiers ────────────────────────────────────────────────────────
// Candidates come from Wikipedia's "List of films set around X" pages, and
// "set around" is far broader than "is a holiday film". Those lists include
// Spider-Man: No Way Home, Jurassic World, Forrest Gump and To Kill a
// Mockingbird — films with one scene at a holiday. Tagging all of them would
// make the Holiday tag meaningless.
//
// Filtering by keyword instead fails the opposite way: Toy Story of Terror
// is a Halloween special whose title and synopsis never say "Halloween".
// Neither rule works alone, so:
//
//   tier 1, automatic — the holiday is named in the title or the synopsis.
//   tier 2, by hand   — holiday-overrides.json "keep", for the films tier 1
//                       misses. Anything matched but in neither tier is
//                       dropped, and the report lists what was dropped so a
//                       later pass can rescue it.
//
// "exclude" runs the other way: the synopsis names the holiday, so tier 1
// would take it, but it is a drama that happens to be set then rather than
// something anyone picks for the occasion (Ironweed, Radio Days).
//
// Adding a holiday is a data change, not a code one: append to
// holiday-candidates.json and add a marker regex to MARKERS below.
require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const prisma = require('../src/lib/prisma');
const { normalizeTags } = require('../src/lib/mediaHelpers');

const CANDIDATES = path.join(__dirname, 'holiday-candidates.json');
const OVERRIDES  = path.join(__dirname, 'holiday-overrides.json');
const REPORT     = path.join(__dirname, 'holiday-tag-report.txt');

// Words that mean the holiday is unambiguously the subject. Checked against
// the title and the synopsis, so they have to be specific: "haunted" catches
// Halloween specials, but something as loose as "winter" would sweep in half
// the catalogue.
const MARKERS = {
  'Christmas':         /christmas|santa|xmas|yuletide|nativity|scrooge|grinch|noel|st\.? nick|reindeer|nutcracker|humbug|north pole|jingle|mistletoe|advent/i,
  'Halloween':         /hallowe|pumpkin|trick.?or.?treat|all hallows|hocus pocus|spooky|haunted/i,
  'Thanksgiving':      /thanksgiving|pilgrim|turkey day|mayflower/i,
  "Valentine's Day":   /valentine/i,
  'New Year':          /new year|hogmanay/i,
  'Easter':            /easter|resurrection|passion of the christ|crucifix|peter cottontail/i,
  "St. Patrick's Day": /st\.? patrick|leprechaun|shamrock/i,
};

// Ignores case, punctuation, diacritics and a leading article, so
// "Joyeux Noël" matches "Joyeux Noel" and "The Snowman" matches "Snowman".
const key = s => s
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/&/g, 'and')
  .replace(/[^a-z0-9 ]+/g, ' ')
  .replace(/^(the|a|an) /, '')
  .replace(/\s+/g, ' ').trim();

function loadPairs(obj, holidays) {
  const set = new Set();
  for (const h of holidays) for (const e of (obj[h] || [])) set.add(h + '\u0000' + key(e.split('|')[0]));
  return set;
}

async function main() {
  const apply   = process.argv.includes('--apply');
  const oneArg  = process.argv.find(a => a.startsWith('--holiday='));
  const wanted  = oneArg ? oneArg.split('=')[1] : null;

  const lists = JSON.parse(fs.readFileSync(CANDIDATES, 'utf8'));
  const over  = fs.existsSync(OVERRIDES) ? JSON.parse(fs.readFileSync(OVERRIDES, 'utf8')) : {};
  const holidays = Object.keys(lists).filter(k => !k.startsWith('_'));

  if (wanted && !holidays.includes(wanted)) {
    console.error(`Unknown holiday "${wanted}". Known: ${holidays.join(', ')}`);
    process.exit(1);
  }
  const run = wanted ? [wanted] : holidays;
  for (const h of run) {
    if (!MARKERS[h]) {
      console.error(`No marker regex for "${h}" — add one to MARKERS in this file.`);
      process.exit(1);
    }
  }

  const keepSet = loadPairs(over.keep || {}, holidays);
  const dropSet = loadPairs(over.exclude || {}, holidays);

  // Seasons (parentId set) are never what a film list means, and they carry
  // their own noindex rule in prerender.js.
  const items = await prisma.mediaItem.findMany({
    where: { mediaType: { in: ['MOVIE', 'TV_SHOW'] }, parentId: null },
    select: { id: true, title: true, releaseYear: true, tags: true, description: true },
  });
  const byKey = new Map();
  for (const m of items) {
    const k = key(m.title);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(m);
  }

  const planned = new Map();   // id -> { item, holidays:Set }
  const named = [], kept = [], dropped = [], misses = [], already = [];

  for (const holiday of run) {
    for (const entry of lists[holiday]) {
      const [title, yearRaw] = entry.split('|');
      const year  = parseInt(yearRaw, 10);
      const cands = byKey.get(key(title)) || [];
      // ±1 year: release years drift between TMDB and Wikipedia (festival
      // versus general release, and the odd New Year's Eve premiere).
      const hit = cands.find(c => c.releaseYear && Math.abs(c.releaseYear - year) <= 1);
      if (!hit) { misses.push(`${holiday}: ${title} (${year})`); continue; }
      if (hit.tags.includes(holiday)) { already.push(`${holiday}: ${hit.title} (${hit.releaseYear})`); continue; }

      const pair = holiday + '\u0000' + key(hit.title);
      const isNamed = MARKERS[holiday].test(hit.title) || MARKERS[holiday].test(hit.description || '');
      const verdict = dropSet.has(pair) ? 'dropped'
                    : isNamed ? 'named'
                    : keepSet.has(pair) ? 'kept'
                    : 'dropped';
      if (verdict === 'dropped') { dropped.push(`${holiday}: ${hit.title} (${hit.releaseYear})`); continue; }

      if (!planned.has(hit.id)) planned.set(hit.id, { item: hit, holidays: new Set() });
      planned.get(hit.id).holidays.add(holiday);
      (verdict === 'named' ? named : kept).push(`${holiday}: ${hit.title} (${hit.releaseYear})`);
    }
  }

  const changes = [];
  for (const { item, holidays: hs } of planned.values()) {
    const wantedTags = normalizeTags([...item.tags, 'Holiday', ...hs]);
    const added = wantedTags.filter(t => !item.tags.includes(t));
    if (added.length) changes.push({ item, wantedTags, added });
  }

  const out = [];
  out.push(`Holiday tagging — ${apply ? 'APPLIED' : 'DRY RUN'} — ${new Date().toISOString()}`);
  out.push(`holidays            : ${run.join(', ')}`);
  out.push(`catalogue scanned   : ${items.length} films and shows (seasons excluded)`);
  out.push(`list entries        : ${run.reduce((n, h) => n + lists[h].length, 0)}`);
  out.push(`rows to change      : ${changes.length}  (${named.length} named, ${kept.length} hand-kept)`);
  out.push(`already tagged      : ${already.length}`);
  out.push(`dropped, scene only : ${dropped.length}`);
  out.push(`not in the catalogue: ${misses.length}`);
  for (const [label, rows] of [
    ['named in title or synopsis', named],
    ['hand-kept via holiday-overrides.json', kept],
    ['matched but DROPPED — add to overrides "keep" to rescue', dropped],
    ['already carried the tag', already],
    ['not in the catalogue', misses],
  ]) {
    out.push('', `── ${rows.length} ${label} ──`, ...rows.slice().sort().map(r => '  ' + r));
  }
  fs.writeFileSync(REPORT, out.join('\n'), 'utf8');
  console.log(out.slice(0, 8).join('\n'));
  console.log(`\nreport: ${REPORT}`);

  if (!apply) { console.log('\nDRY RUN — nothing written. Re-run with --apply.'); return; }

  // Batched: Railway's volume is small relative to max_wal_size, and a few
  // hundred updates in one transaction is the shape of write that has filled
  // the disk before.
  let done = 0;
  for (let i = 0; i < changes.length; i += 25) {
    const slice = changes.slice(i, i + 25);
    await Promise.all(slice.map(c =>
      prisma.mediaItem.update({ where: { id: c.item.id }, data: { tags: c.wantedTags } })));
    done += slice.length;
    process.stdout.write(`\r  written ${done}/${changes.length}`);
  }
  console.log(`\nApplied ${done} updates.`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
