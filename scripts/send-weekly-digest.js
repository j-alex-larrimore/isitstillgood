// Sends the weekly friend-activity digest: how many reviews each user's
// friends added in the previous week, with a link to their home feed.
//
// Runs from .github/workflows/weekly-digest.yml (Mondays). Needs
// DATABASE_URL and RESEND_API_KEY; without the latter, email.js logs each
// message to stdout instead of sending, which makes a --dry-run here and a
// real run differ only in whether the database is touched at all.
//
// Usage:
//   node scripts/send-weekly-digest.js --dry-run   # count and report only
//   node scripts/send-weekly-digest.js             # send
//   node scripts/send-weekly-digest.js --only=alex # one user, for testing
//
// Dry run is NOT the default here, unlike tag-holidays.js. That script
// updates existing catalogue rows, where a mistaken run is a mess to undo;
// this one only reads, and its side effect is email that the weekly cron
// has to be able to send unattended.
//
// ── Who gets one ─────────────────────────────────────────────────────────
// A user is skipped unless all of these hold:
//
//   emailWeeklyDigest  true   — the opt-out
//   isVerified         true   — never mail an unconfirmed address
//   canceledAt         null   — a canceled account is gone (see the schema)
//   friends            >0     — a digest about nobody is not a digest
//   countable reviews  >0     — see below
//
// A zero-count week sends nothing. "Your friends added 0 reviews" tells the
// reader the site is quiet, which is the opposite of the reason to send it,
// and at this stage most weeks would be that email for most users — the
// fastest way to train people to filter the sender. The digest only arrives
// when there is something in it.
//
// ── Ratings and written reviews are counted separately ───────────────────
// Every Review row carries a 1-10 rating; reviewText is optional. So a row
// is either a bare rating or a rating someone wrote up, and the email
// reports the two as separate numbers rather than one blended "activity"
// figure. Measured in this database: 755 of 1200 rows are bare ratings,
// 445 are written, and no row has empty or whitespace-only text — so
// `reviewText: { not: null }` is an exact test for "written".
//
// This is what makes imports countable (below), and it is also just more
// honest: "3 reviews" and "3 ratings" are different weeks.
//
// ── What counts ──────────────────────────────────────────────────────────
// Rows created in the window by accepted friends, excluding:
//   · drafts            — filtered by the shared client in src/lib/prisma.js
//   · PRIVATE reviews   — being someone's friend doesn't make their private
//                         notes yours; FRIENDS_ONLY does count, that is what
//                         it is for
//   · hiddenFromFeed    — chosen by the reviewer, separate from visibility:
//                         the review stays public and still counts toward
//                         the title's score, it just isn't broadcast. A
//                         digest is broadcast, so it honours that. Only 4
//                         rows site-wide, but it is a consent flag, not a
//                         volume problem.
//   · muted media types — each user's own digestMutedTypes
//
// Imports are NOT excluded, though the activity feed does exclude them.
// The feed is a timeline, where 912 rows from one import drown out
// everything else; this is a weekly total, where "912 more of this
// friend's opinions are now readable" is the single most useful thing the
// email could tell you. Splitting ratings from written reviews is what
// makes that safe to say — an import shows up as ratings, which is what it
// is, and cannot inflate the written-review count (all 49 imported rows
// here have no text, as expected: importers carry stars, not prose).
//
// Everything above except the muting is one shared WHERE clause, COUNTABLE
// below, so the counts and the "which friends posted" query cannot drift.
//
// Counting is done per media type in ONE groupBy per user rather than a
// query per type, then filtered in JS, so muting is a free filter on a
// result we already have.
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { sendWeeklyDigestEmail } = require('../src/services/email');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── The six things a review can be about ─────────────────────────────────
// Four MediaType values, but six readable kinds, because two of them are
// reviewed at two different levels and "3 shows" and "3 TV seasons" are not
// the same news:
//
//   TV — a parent show row (parentId null) holds the overall-series rating;
//        each season is its OWN MediaItem row with parentId set. So the
//        level is the row, and Review.seasonNumber is unused for TV
//        (verified: null on all 83 TV reviews in this database).
//
//   BOOKS — there is no series row at all. The lowest-numbered book doubles
//        as the series page, so a series review and a book-1 review sit on
//        the same MediaItem, told apart ONLY by Review.seasonNumber:
//        0 means "this is about the whole series", null means "this is
//        about this book". That convention is defined by the read side in
//        src/routes/media.js (see seriesReviewWhere, ~line 2199) and is the
//        single non-obvious thing in this file — getting it backwards would
//        silently relabel 120 of 312 book reviews.
//
// Muting stays on the four MediaType values: MUTE_TYPE maps a kind back to
// the type a user can switch off, so turning off BOOK removes both books
// and series, and the preferences UI keeps four toggles rather than six.
function reviewKind(mediaType, parentId, seasonNumber) {
  if (mediaType === 'TV_SHOW') return parentId ? 'TV_SEASON' : 'TV_SHOW';
  if (mediaType === 'BOOK')    return seasonNumber === 0 ? 'BOOK_SERIES' : 'BOOK';
  return mediaType;
}

const MUTE_TYPE = {
  MOVIE: 'MOVIE', VIDEO_GAME: 'VIDEO_GAME',
  TV_SHOW: 'TV_SHOW', TV_SEASON: 'TV_SHOW',
  BOOK: 'BOOK', BOOK_SERIES: 'BOOK',
};

// Resend's default rate limit is 2 requests/second. 600ms keeps a margin
// without making a real send slow at this list size; revisit with batching
// if the user count ever makes this the long pole.
const SEND_GAP_MS = 600;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const onlyArg = process.argv.find(a => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.split('=')[1] : null;

  // The seven days ending at the most recent UTC midnight — deliberately
  // NOT a fixed Monday-to-Monday week.
  //
  // Tying the window to a weekday means the window and the cron have to
  // agree, and they silently disagreed the moment the send day moved: a
  // Saturday send reporting a Monday-to-Monday week is five days stale, and
  // anything posted Tuesday to Friday stays invisible until the following
  // email. Ending the window at the run instead makes the day of the week a
  // pure scheduling choice — change the cron in
  // .github/workflows/weekly-digest.yml and nothing here needs touching.
  //
  // This is still not a rolling window in the sense that would double-count:
  // consecutive runs are exactly 7 days apart, so consecutive windows abut
  // and never overlap. Flooring to midnight (rather than using "now") is
  // what guarantees that, since a cron does not fire at a precise instant —
  // two runs 7 days and 40 seconds apart would otherwise leave a 40-second
  // hole, and reviews falling in it would be reported by neither email.
  const until = new Date();
  until.setUTCHours(0, 0, 0, 0);
  const since = new Date(until.getTime() - 7 * 24 * 60 * 60 * 1000);

  console.log(`Week counted: ${since.toISOString()} → ${until.toISOString()}`);
  if (dryRun) console.log('DRY RUN — no email will be sent.\n');

  const recipients = await prisma.user.findMany({
    where: {
      emailWeeklyDigest: true,
      isVerified: true,
      canceledAt: null,
      ...(only ? { username: only } : {}),
    },
    select: {
      id: true, email: true, username: true, displayName: true,
      digestMutedTypes: true,
    },
  });
  console.log(`${recipients.length} user(s) have the digest enabled.\n`);

  const stats = { sent: 0, noFriends: 0, nothingToReport: 0, allMuted: 0, failed: 0 };

  for (const user of recipients) {
    try {
      // Friendship is symmetric but stored directionally, so a friend is
      // the OTHER side of any ACCEPTED row this user appears in.
      const friendships = await prisma.friendship.findMany({
        where: {
          status: 'ACCEPTED',
          OR: [{ initiatorId: user.id }, { receiverId: user.id }],
        },
        select: { initiatorId: true, receiverId: true },
      });
      const friendIds = friendships.map(f =>
        f.initiatorId === user.id ? f.receiverId : f.initiatorId);

      if (!friendIds.length) {
        stats.noFriends++;
        continue;
      }

      // Everything a digest may count, in one place — see "What counts".
      // Drafts are absent on purpose: the client extension in
      // src/lib/prisma.js injects isDraft:false into groupBy and findMany
      // (both are in its FILTERABLE_READS set), so repeating it here would
      // only suggest it were optional.
      const COUNTABLE = {
        userId: { in: friendIds },
        createdAt: { gte: since, lt: until },
        visibility: { in: ['PUBLIC', 'FRIENDS_ONLY'] },
        hiddenFromFeed: false,
      };

      // Grouped by item AND seasonNumber, because seasonNumber is what
      // separates a book-series review from a book review (see reviewKind).
      // Two passes over the same window — everything, then only the rows
      // with text — and subtracting gives the bare-rating count per bucket.
      // Cheaper and less fragile than pulling every row's reviewText back
      // here just to test it for emptiness.
      const [grouped, groupedWritten] = await Promise.all([
        prisma.review.groupBy({
          by: ['mediaItemId', 'seasonNumber'], where: COUNTABLE, _count: { _all: true },
        }),
        prisma.review.groupBy({
          by: ['mediaItemId', 'seasonNumber'],
          where: { ...COUNTABLE, reviewText: { not: null } },
          _count: { _all: true },
        }),
      ]);
      if (!grouped.length) {
        stats.nothingToReport++;
        continue;
      }

      // groupBy can't reach through to the related mediaItem, so resolve
      // mediaType and parentId in one follow-up query keyed by the ids it
      // returned. parentId is what tells a TV season from a whole show.
      const items = await prisma.mediaItem.findMany({
        where: { id: { in: [...new Set(grouped.map(g => g.mediaItemId))] } },
        select: { id: true, mediaType: true, parentId: true },
      });
      const itemById = new Map(items.map(i => [i.id, i]));

      const bucketKey = g => `${g.mediaItemId}\u0000${g.seasonNumber}`;
      const writtenBy = new Map(groupedWritten.map(g => [bucketKey(g), g._count._all]));

      const counts = {};
      for (const g of grouped) {
        const item = itemById.get(g.mediaItemId);
        if (!item) continue;
        const kind = reviewKind(item.mediaType, item.parentId, g.seasonNumber);
        const written = writtenBy.get(bucketKey(g)) || 0;
        counts[kind] = counts[kind] || { reviews: 0, ratings: 0 };
        counts[kind].reviews += written;
        counts[kind].ratings += g._count._all - written;
      }

      // Muting is by MediaType, so a kind is dropped when the type behind
      // it is muted — turning off BOOK removes books and series together.
      const muted = new Set(user.digestMutedTypes);
      const byType = Object.entries(counts)
        .filter(([kind]) => !muted.has(MUTE_TYPE[kind]))
        .map(([kind, c]) => ({ kind, ...c, total: c.reviews + c.ratings }))
        .sort((a, b) => b.total - a.total);
      const totalReviews = byType.reduce((n, t) => n + t.reviews, 0);
      const totalRatings = byType.reduce((n, t) => n + t.ratings, 0);
      const total = totalReviews + totalRatings;

      if (!total) {
        // Distinguished from nothingToReport so the log says whether a
        // quiet week or the user's own muting produced the silence.
        if (muted.size) stats.allMuted++;
        else stats.nothingToReport++;
        continue;
      }

      // friendCount is the friends who actually posted, not the whole
      // friend list — "12 reviews across 3 friends" should describe the 12.
      const activeFriends = await prisma.review.findMany({
        where: {
          ...COUNTABLE,
          mediaItem: muted.size ? { mediaType: { notIn: [...muted] } } : undefined,
        },
        select: { userId: true },
        distinct: ['userId'],
      });

      const summary = `${totalReviews} review(s) + ${totalRatings} rating(s) — `
        + byType.map(t => `${t.kind}:${t.reviews}w/${t.ratings}r`).join(' ');
      if (dryRun) {
        console.log(`+ ${user.username} <${user.email}> — ${summary} from ${activeFriends.length} friend(s)`);
        stats.sent++;
        continue;
      }

      await sendWeeklyDigestEmail({
        to: user.email,
        displayName: user.displayName,
        username: user.username,
        totalReviews,
        totalRatings,
        byType,
        friendCount: activeFriends.length,
      });
      console.log(`✓ ${user.username} — ${summary}`);
      stats.sent++;
      await sleep(SEND_GAP_MS);
    } catch (err) {
      // One bad recipient must not end the run — the rest of the list still
      // deserves its email.
      console.log(`✗ ${user.username} — ${err.message}`);
      stats.failed++;
    }
  }

  console.log(`\nDone. ${dryRun ? 'Would send' : 'Sent'} ${stats.sent}.`);
  console.log(`  skipped, no friends yet   : ${stats.noFriends}`);
  console.log(`  skipped, quiet week       : ${stats.nothingToReport}`);
  console.log(`  skipped, all types muted  : ${stats.allMuted}`);
  console.log(`  failed                    : ${stats.failed}`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
