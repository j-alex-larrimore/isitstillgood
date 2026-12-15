// Auto-syncs newly-released and soon-to-release video games via IGDB —
// the game equivalent of sync-new-releases.js/sync-new-tv.js. Meant to run
// on a schedule (see .github/workflows/sync-new-releases.yml).
//
// Two passes, since a single popularity metric doesn't work across both:
//   1. Released games — a TRAILING SWEEP filtered by rating_count.
//   2. Upcoming games (next ~90 days) — filtered by hypes instead, IGDB's
//      pre-release anticipation metric, since an unreleased game has zero
//      accumulated ratings by definition. Confirmed empirically: GTA VI
//      correctly surfaces as the most-hyped upcoming title.
//
// Pass 1 used to ask for games released in the last 8 days with
// rating_count over 10, and that combination can never match anything.
// rating_count is a lifetime total that accrues over months, so an 8-day-old
// game has barely any. Measured against IGDB on 2026-12-01:
//
//     released 0-30 days ago     3 games clear rating_count 10
//     released 30-90 days ago   23
//     released 90-365 days ago  86
//     released 0-8 days ago      0   <- what the sync actually asked for
//
// Zero, every week, since the day it was written. Every game the sync has
// ever added came from pass 2, which means anything without pre-release
// hype was invisible to it permanently: the 8-day window shut roughly three
// months before the metric gating it could move.
//
// So pass 1 now re-sweeps a trailing year on every run instead of a
// non-overlapping slice. The passes deliberately overlap, because a lagging
// metric needs a window wide enough to outlast the lag — a game is picked up
// in whichever week it finally crosses the floor. Re-running is free:
// findDuplicate below skips everything already stored, so the sweep is
// idempotent and most candidates are no-ops.
//
// verified:true — auto-publish, matching the movie/TV/book syncs' choice.
//
// Usage: node scripts/sync-new-games.js [--dry-run]
//                                       [--lookback-days=N]
//                                       [--rating-count-floor=N]
//
// Both overrides exist for one-off historical backfills; the weekly job
// passes neither and takes the trailing year at the floor below.
//
// They belong together, because rating_count means different things at
// different ages. A game released last month sitting at 5 ratings is new and
// still climbing. A 2017 game STILL at 5 nine years later is obscure — it
// had a decade to accumulate and did not. So a floor tuned for recent
// releases is too low for a wide sweep, and widening the window without
// raising the floor drags in the long tail of everything ever shipped:
//
//     --lookback-days=4000, floor   5    5397 candidates
//                           floor  10    3285
//                           floor  25    1623
//                           floor  50     909
//                           floor 100     505
//
// e.g. --lookback-days=4000 --rating-count-floor=50 for the last decade's
// reasonably-played games.
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { slugify, uniqueSlug, normalizeGameGenres, findDuplicate, normalizeTitleForSearch } = require('../src/lib/mediaHelpers');
const { discoverNewGames } = require('../src/services/mediaLookup');

/* 5, not the old 10. The floor decides which games exist on this site at
   all, and 10 cut off real, commercially released, widely-played titles:
   Stranded: Alien Dawn sits at rating_count 7 and would never have appeared
   at any window width. Measured over a trailing year, the floor buys:

       floor 25    47 candidates,   1 missing from the catalogue
       floor 10   112 candidates,  28 missing
       floor  5   208 candidates, 113 missing
       floor  3   255 candidates, 157 missing

   5 roughly quadruples what gets found versus 10 while still requiring a
   game to have been rated by real people. Dropping to 3 adds a further 44
   and starts pulling in asset flips. */
const RATING_COUNT_FLOOR = 5;
const HYPES_FLOOR = 5;          // upcoming games — hype accrues more slowly pre-release than ratings do after it
const LOOKBACK_DAYS = 365;      // pass 1's trailing sweep; see the header

/* Edition and bundle variants are not separate games. Adding "Baldur's Gate
   3: Digital Deluxe Edition" next to Baldur's Gate 3 splits one game's
   ratings across two pages, and findDuplicate cannot catch it — the titles
   genuinely differ, so it is a title rule or nothing.

   The variant word has to follow a separator (": ", " - ", " – ", or a
   bracket), which is what distinguishes "Persona 5 Royal: Limited Edition"
   from a game whose own name merely ends that way. "Just Dance 2023 Edition"
   and "Dr Livesey Rom and Death Edition" are the real names of those
   releases, not variants of a base title, and are left alone. \b keeps
   "edition" from matching inside "Expedition" (Expeditions: Viking,
   Curious Expedition 2, Clair Obscur: Expedition 33).

   Measured on the decade-wide sweep: 37 of 2500 candidates matched, all of
   them genuine variants. */
const VARIANT_RE = /(?:[:–—-]\s*|\()[^:()]*\b(?:edition|bundle|season pass|pack|upgrade|dlc)\b\s*\)?$/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));
function dateStr(d) { return d.toISOString().split('T')[0]; }

async function importCandidates(candidates, dryRun, results) {
  for (const g of candidates) {
    try {
      if (VARIANT_RE.test(g.title)) {
        console.log(`⚠ "${g.title}" — edition/bundle variant, skipping`);
        results.variants.push(g.title);
        continue;
      }

      // igdbId first — findDuplicate checks it ahead of the title and it is
      // the only key that survives the two ways the title check fails here.
      // Punctuation: IGDB returns "NieR:Automata", the catalogue holds
      // "NieR: Automata", and the title check is an exact match. Year drift:
      // IGDB reports a game's newest release date, so Valheim came back as
      // 2026 against a 2021 row and Golf With Your Friends as 2020 against
      // 2016, both outside the ±2-year window. Every one of the 8652 games
      // already stored has its IGDB id, so this costs nothing.
      const duplicate = await findDuplicate({ title: g.title, mediaType: 'VIDEO_GAME', releaseYear: g.releaseYear, igdbId: g.igdbId });
      if (duplicate) {
        console.log(`⚠ "${g.title}" — already in database (${duplicate.slug}), skipping`);
        results.skipped.push(g.title);
        await sleep(200);
        continue;
      }

      const genres = normalizeGameGenres(g.genres || []);

      if (dryRun) {
        console.log(`+ "${g.title}" (${g.releaseYear || 'year unknown'}) — genres: ${genres.join(', ')} — would be added`);
        results.added.push(g.title);
        await sleep(200);
        continue;
      }

      const slug = await uniqueSlug(slugify(g.title, g.releaseYear));
      await prisma.mediaItem.create({
        data: {
          mediaType: 'VIDEO_GAME',
          title: g.title,
          normalizedTitle: normalizeTitleForSearch(g.title),
          slug,
          releaseYear: g.releaseYear,
          verified: true,
          description: g.description || null,
          imageUrl: g.imageUrl || null,
          genres,
          openCriticId: g.igdbId,
          openCriticScore: g.rating || null,
        },
      });
      console.log(`✓ "${g.title}" (${g.releaseYear || 'year unknown'}) — added`);
      results.added.push(g.title);
    } catch (err) {
      console.log(`✗ "${g.title}" — ${err.message}`);
      results.failed.push({ title: g.title, error: err.message });
    }
    await sleep(200);
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const results = { added: [], skipped: [], variants: [], failed: [] };

  const lookbackArg = process.argv.find(a => a.startsWith('--lookback-days='));
  const lookback = lookbackArg ? parseInt(lookbackArg.split('=')[1], 10) : LOOKBACK_DAYS;
  if (!Number.isInteger(lookback) || lookback < 1) {
    console.error('--lookback-days must be a positive integer');
    process.exit(1);
  }

  const floorArg = process.argv.find(a => a.startsWith('--rating-count-floor='));
  const floor = floorArg ? parseInt(floorArg.split('=')[1], 10) : RATING_COUNT_FLOOR;
  if (!Number.isInteger(floor) || floor < 1) {
    console.error('--rating-count-floor must be a positive integer');
    process.exit(1);
  }

  const until = new Date();
  const since = new Date(until.getTime() - lookback * 24 * 60 * 60 * 1000);
  console.log(`Released sweep (${dateStr(since)} to ${dateStr(until)}, ${lookback} days), rating_count >= ${floor}...`);
  const recent = await discoverNewGames({ sinceDate: dateStr(since), untilDate: dateStr(until), ratingCountFloor: floor });
  console.log(`Found ${recent.length} candidate(s).\n`);
  await importCandidates(recent, dryRun, results);

  const upcomingUntil = new Date(until.getTime() + 90 * 24 * 60 * 60 * 1000);
  console.log(`\nUpcoming (${dateStr(until)} to ${dateStr(upcomingUntil)}), hypes >= ${HYPES_FLOOR}...`);
  const upcoming = await discoverNewGames({ sinceDate: dateStr(until), untilDate: dateStr(upcomingUntil), hypesFloor: HYPES_FLOOR });
  console.log(`Found ${upcoming.length} candidate(s).\n`);
  await importCandidates(upcoming, dryRun, results);

  console.log(`\nDone. Added ${results.added.length}, skipped ${results.skipped.length}, edition variants ${results.variants.length}, failed ${results.failed.length}.`);
  if (results.failed.length) {
    console.log('\nFailures:');
    for (const f of results.failed) console.log(`  - ${f.title}: ${f.error}`);
  }
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
