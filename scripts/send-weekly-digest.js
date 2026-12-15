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

// Four is what fits on one line at phone width without wrapping into a
// second row of links, and a fifth genre adds little — the tail is long
// and thin, so ranks 5+ are usually single-item noise.
const MAX_GENRES_PER_FRIEND = 4;

// Three is what the email can carry without turning into a directory. The
// list is a nudge, not a browse page — friends.html has the full ranking.
const MAX_SUGGESTIONS_IN_EMAIL = 3;

// How recently a reader must have been sent one before a re-run refuses to
// send again. Six rather than seven so a cron that drifts an hour early is
// not mistaken for a double send, and well under the 8–17h lateness this
// repo's scheduler actually exhibits.
const MIN_RESEND_MS = 6 * 24 * 60 * 60 * 1000;

// How far back a suggested person's activity still counts as "recent" on
// their suggestion row. Wider than a week on purpose: this is a reason to
// follow somebody, not a report of a window, and a reader does not care
// whether the reviews landed six days ago or nine. At seven days a genuinely
// active user who happened to post last weekend showed up with no activity
// at all, which is the opposite of the point.
const SUGGEST_RECENT_MS = 14 * 24 * 60 * 60 * 1000;

// ── One-off: reviews the 2026-12-12 digest already reported ────────────
// That send covered Dec 5 → Dec 12 and told 11 people about these four. It
// missed everything else, because the window closed at midnight while the
// email did not leave until 20:02Z — two of the owner's own reviews landed
// 8 and 19 minutes inside the blind spot, and a second participant's reviews
// sat a day before the window opened.
//
// The fix is to reach the next window back to Dec 4 so the missed activity
// is recovered. These four would then be reported twice, which reads as a
// duplicate email, so they are suppressed once.
//
// Self-expiring on purpose. After SUPPRESS_BEFORE the list is ignored, so a
// stale constant can never quietly hide real activity from a later digest —
// the failure mode of a permanent exclusion list is silent and this file has
// already produced one silent failure.
const ALREADY_REPORTED = [
  'cmrwejpoq006jltgcelfnyv7n', // The Immortal Prince
  'cmxddnxxw06dh4dmprz7lzipn', // The Chaos Crystal
  'cmxgk3j2z07rk4dmpx9kyfpc6', // Battle Brothers
  'cmxgvkhwm07td4dmps27cnu89', // VisionQuest — Season 1
];
// Dec 21, not Dec 20: the run this suppression is for is the 12-19 09:00Z
// slot, and this repo's scheduler has been seen 22.4h late. A Dec 20 expiry
// would let a late run slip past it and report the four anyway.
const SUPPRESS_BEFORE = new Date('2026-12-21T00:00:00.000Z');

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
  const force  = process.argv.includes('--force');
  const prefixArg = process.argv.find(a => a.startsWith('--subject-prefix='));
  const subjectPrefix = prefixArg ? prefixArg.slice('--subject-prefix='.length) : '';
  const onlyArg = process.argv.find(a => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.split('=')[1] : null;

  // The window ends NOW and starts where this reader's last digest ended.
  //
  // It used to floor both ends to UTC midnight, to guarantee that
  // consecutive windows abut even though a cron does not fire at a precise
  // instant. That reasoning was right about the hazard and wrong about the
  // fix, and it cost a real send. Flooring makes the window a function of
  // the calendar rather than of what has actually been reported, so the
  // hours between a window closing and the email leaving belong to no
  // window at all. GitHub's scheduler on this repo runs 8–17 hours late
  // (measured over 59 runs), so that gap is not theoretical: the first real
  // digest went out at 20:02Z reporting a window that closed at 00:00Z, and
  // six reviews written at 17:00Z — three hours BEFORE the email was sent —
  // appeared in neither that email nor, without this change, any other.
  //
  // A per-reader high-water mark fixes it properly. lastDigestSentAt is the
  // end of the window the last successful email covered, so the next window
  // picks up exactly there and runs to the moment of sending. Windows abut
  // by construction, with no dependence on the cron being punctual or even
  // on the right day, and nothing can fall between two of them. The cost is
  // one column; see the guard below for the other thing it buys.
  const until = new Date();
  const defaultSince = new Date(until.getTime() - 7 * 24 * 60 * 60 * 1000);

  // A reader who has never been sent one has no mark to carry forward, so
  // they get a trailing week.
  //
  // Friend suggestions count activity over their own, wider span, and it is
  // deliberately NOT per-reader: it describes the suggested person's own
  // recent activity, not the window the reader is being sent.
  const suggestSince = new Date(until.getTime() - SUGGEST_RECENT_MS);

  console.log(`Run at: ${until.toISOString()} (default window from ${defaultSince.toISOString()})`);
  if (until < SUPPRESS_BEFORE && ALREADY_REPORTED.length) {
    console.log(`Suppressing ${ALREADY_REPORTED.length} review(s) already reported by the 2026-12-12 send.`);
  }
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
      digestMutedTypes: true, lastDigestSentAt: true,
    },
  });
  console.log(`${recipients.length} user(s) have the digest enabled.\n`);

  // ── Friend-suggestion inputs ────────────────────────────────────────
  // Fetched once for the whole run rather than per recipient: the data is
  // the same for everybody and the loop would otherwise issue five more
  // queries per email.
  //
  // The ranking here is NOT the one GET /api/friends/suggestions uses, and
  // the difference is deliberate. On the site an empty list is a dead page,
  // so that endpoint falls back to taste overlap and raw activity to make
  // sure everyone sees somebody. An email is uninvited, so it holds a
  // higher bar: no mutual friend, no suggestion, even if that means sending
  // a digest with no suggestions at all.
  const [allFriendships, allDismissals, suggestable, writtenTotals, writtenRecent, ratedTotals] = await Promise.all([
    prisma.friendship.findMany({ select: { initiatorId: true, receiverId: true, status: true } }),
    prisma.suggestionDismissal.findMany({ select: { userId: true, dismissedId: true } }),
    prisma.user.findMany({
      where: { canceledAt: null, isVerified: true },
      select: { id: true, username: true, displayName: true },
    }),
    // PUBLIC only, on both counts. A FRIENDS_ONLY review is invisible to
    // someone you are not yet friends with, so ranking a stranger by it
    // would rank them on something the reader is not entitled to see.
    prisma.review.groupBy({
      by: ['userId'],
      where: { visibility: 'PUBLIC', hiddenFromFeed: false, reviewText: { not: null } },
      _count: { _all: true },
    }),
    prisma.review.groupBy({
      by: ['userId'],
      where: {
        visibility: 'PUBLIC', hiddenFromFeed: false, reviewText: { not: null },
        updatedAt: { gte: suggestSince, lt: until },
      },
      _count: { _all: true },
    }),
    // Everything they have rated, text or not — every Review row carries a
    // 1-10 score, so this is the size of someone's catalogue rather than
    // how much of it they wrote up. It is the more useful thing to show a
    // stranger: Annie has 23 written reviews against 64 rated titles, and
    // the 64 is what says whether following her is worth it.
    prisma.review.groupBy({
      by: ['userId'],
      where: { visibility: 'PUBLIC', hiddenFromFeed: false },
      _count: { _all: true },
    }),
  ]);

  const totalWritten  = new Map(writtenTotals.map(r => [r.userId, r._count._all]));
  const recentWritten = new Map(writtenRecent.map(r => [r.userId, r._count._all]));
  const totalRated    = new Map(ratedTotals.map(r => [r.userId, r._count._all]));
  const dismissedBy   = new Map();
  for (const d of allDismissals) {
    if (!dismissedBy.has(d.userId)) dismissedBy.set(d.userId, new Set());
    dismissedBy.get(d.userId).add(d.dismissedId);
  }

  // Who each user is already connected to, in ANY state — accepted, pending
  // either way, or blocked either way. All of them are off the table.
  const relatedTo = new Map();
  const friendsOf = new Map();
  const note = (m, a, b) => { if (!m.has(a)) m.set(a, new Set()); m.get(a).add(b); };
  for (const f of allFriendships) {
    note(relatedTo, f.initiatorId, f.receiverId);
    note(relatedTo, f.receiverId, f.initiatorId);
    if (f.status === 'ACCEPTED') {
      note(friendsOf, f.initiatorId, f.receiverId);
      note(friendsOf, f.receiverId, f.initiatorId);
    }
  }

  // Ranked exactly as specified: mutual friends, then reviews written this
  // week, then reviews written in total. At least one mutual friend is a
  // gate, not a tie-break — a candidate with none is never returned.
  function suggestionsFor(userId) {
    const mine    = friendsOf.get(userId) || new Set();
    const related = relatedTo.get(userId) || new Set();
    const denied  = dismissedBy.get(userId) || new Set();
    if (!mine.size) return [];

    const out = [];
    for (const c of suggestable) {
      if (c.id === userId || related.has(c.id) || denied.has(c.id)) continue;
      let mutual = 0;
      for (const f of friendsOf.get(c.id) || []) if (mine.has(f)) mutual++;
      if (!mutual) continue;
      out.push({
        id: c.id,
        username: c.username,
        displayName: c.displayName || c.username,
        mutualFriends: mutual,
        recentReviews: recentWritten.get(c.id) || 0,
        totalReviews:  totalWritten.get(c.id)  || 0,
        totalRatings:  totalRated.get(c.id)    || 0,
      });
    }
    return out.sort((a, b) =>
      b.mutualFriends - a.mutualFriends ||
      b.recentReviews - a.recentReviews ||
      b.totalReviews  - a.totalReviews  ||
      // Everything above can tie on a small graph; without a final
      // deterministic key the same week would render a different three
      // each run, purely on row order.
      a.displayName.localeCompare(b.displayName)
    ).slice(0, MAX_SUGGESTIONS_IN_EMAIL);
  }

  const stats = { sent: 0, noFriends: 0, nothingToReport: 0, allMuted: 0, tooSoon: 0, failed: 0 };

  for (const user of recipients) {
    try {
      // This reader's window: from wherever their last digest finished, to
      // now. Null means they have never had one, so fall back to a week.
      const userSince = user.lastDigestSentAt || defaultSince;

      // Send-once guard. Without it, any re-run — a retry, a double
      // dispatch, GitHub's own re-run button, a cron that fires twice —
      // delivers a second copy of the same email to real people, which
      // reads as sloppiness rather than as a bug. --force is for deliberate
      // resends and says so in the log.
      if (!force && user.lastDigestSentAt &&
          until.getTime() - user.lastDigestSentAt.getTime() < MIN_RESEND_MS) {
        const hrs = Math.round((until - user.lastDigestSentAt) / 3600000);
        console.log(`· ${user.username} — sent ${hrs}h ago, skipping (--force overrides)`);
        stats.tooSoon++;
        continue;
      }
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
        // updatedAt, NOT createdAt — the same clock src/routes/feed.js
        // sorts on ("edits always bubble to the top"). A rating from
        // August that someone wrote up this week is this week's news, and
        // filtering on createdAt silently dropped it while the feed the
        // email links to showed it near the top. Real case: a 9/10 XCOM 2
        // rating created 2026-08-31 and written up 2026-12-04.
        //
        // reviewText then classifies it correctly without extra work: an
        // older rating that gained text counts as a written review, and a
        // textless row whose rating changed counts as a rating. A row can
        // count in two different weeks — rated in one, written up in
        // another — which is right, because both were real activity.
        updatedAt: { gte: userSince, lt: until },
        ...(until < SUPPRESS_BEFORE && ALREADY_REPORTED.length
          ? { id: { notIn: ALREADY_REPORTED } }
          : {}),
        visibility: { in: ['PUBLIC', 'FRIENDS_ONLY'] },
        hiddenFromFeed: false,
      };

      // One findMany rather than two groupBys. The per-friend section
      // needs userId, each item's genres and the newest createdAt, and a
      // groupBy keyed on mediaItemId can reach none of them. Volume is the
      // reason this is affordable: a week of site-wide activity is double
      // digits, and the heaviest case on record — a 912-rating Letterboxd
      // import landing in one week — is still one cheap indexed read.
      //
      // Drafts are absent on purpose: the client extension in
      // src/lib/prisma.js injects isDraft:false into findMany, so
      // repeating it here would only suggest it were optional.
      const rows = await prisma.review.findMany({
        where: COUNTABLE,
        select: {
          userId: true, seasonNumber: true, updatedAt: true, reviewText: true,
          mediaItem: { select: { mediaType: true, parentId: true, genres: true } },
        },
      });
      if (!rows.length) {
        stats.nothingToReport++;
        continue;
      }

      // Muting is applied here, once, before anything is counted — so the
      // totals, the per-type breakdown and the friend list can never
      // disagree about what the week contained. Muting is by MediaType, so
      // a kind drops out when the type behind it is muted: turning off
      // BOOK removes books and series together.
      const muted = new Set(user.digestMutedTypes);
      const counts = {};           // kind  -> { reviews, ratings }
      const perFriend = new Map(); // userId -> { counts, genres, lastAt }

      for (const r of rows) {
        if (!r.mediaItem) continue;
        const kind = reviewKind(r.mediaItem.mediaType, r.mediaItem.parentId, r.seasonNumber);
        if (muted.has(MUTE_TYPE[kind])) continue;
        // reviewText is null or real text — no empty or whitespace-only
        // rows exist, verified across all 1200 (see the header).
        const field = r.reviewText !== null ? 'reviews' : 'ratings';

        counts[kind] = counts[kind] || { reviews: 0, ratings: 0 };
        counts[kind][field]++;

        let f = perFriend.get(r.userId);
        if (!f) { f = { counts: {}, genres: new Map(), lastAt: r.updatedAt }; perFriend.set(r.userId, f); }
        f.counts[kind] = f.counts[kind] || { reviews: 0, ratings: 0 };
        f.counts[kind][field]++;
        if (r.updatedAt > f.lastAt) f.lastAt = r.updatedAt;
        for (const g of r.mediaItem.genres) f.genres.set(g, (f.genres.get(g) || 0) + 1);
      }

      const byType = Object.entries(counts)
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

      // Names for the friend section. perFriend is already mute-filtered,
      // so its size is also the "from N friends" figure — the friends who
      // actually posted something this reader can see, not the whole list.
      const friendUsers = await prisma.user.findMany({
        where: { id: { in: [...perFriend.keys()] } },
        select: { id: true, username: true, displayName: true },
      });

      // Most recently rated first, which is also the order the genre links
      // land in: a digest is about what just happened, so the friend who
      // rated an hour ago leads over the one who rated six days ago with a
      // bigger pile.
      const friends = friendUsers.map(u => {
        const f = perFriend.get(u.id);
        return {
          username: u.username,
          displayName: u.displayName || u.username,
          lastAt: f.lastAt,
          byType: Object.entries(f.counts)
            .map(([kind, c]) => ({ kind, ...c, total: c.reviews + c.ratings }))
            .sort((a, b) => b.total - a.total),
          // Ties broken alphabetically so the same week always renders the
          // same way rather than shuffling on Map insertion order.
          genres: [...f.genres.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, MAX_GENRES_PER_FRIEND)
            .map(([name]) => name),
        };
      }).sort((a, b) => b.lastAt - a.lastAt);

      const suggestions = suggestionsFor(user.id);

      const summary = `${totalReviews} review(s) + ${totalRatings} rating(s) — `
        + byType.map(t => `${t.kind}:${t.reviews}w/${t.ratings}r`).join(' ');
      if (dryRun) {
        const sugg = suggestions.length
          ? suggestions.map(x => `${x.username}(m${x.mutualFriends}/w${x.recentReviews}/t${x.totalReviews}/r${x.totalRatings})`).join(' ')
          : 'none';
        console.log(`+ ${user.username} <${user.email}> — ${summary} from ${friends.length} friend(s) | window from ${userSince.toISOString()} | suggest: ${sugg}`);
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
        friendCount: friends.length,
        friends,
        userId: user.id,
        suggestions,
        subjectPrefix,
        // The span this reader is actually being told about, so the
        // email can name it rather than always claiming a week — a
        // reach-back window is far longer than one. See windowPhrase
        // in src/services/email.js.
        since: userSince,
        until,
      });
      // Only now, and only for this reader: the mark means "an email
      // covering up to here was really delivered". Writing it before the
      // send would silently swallow the window on a Resend failure, and
      // writing it for everyone at the end would claim coverage for the
      // recipients that threw.
      await prisma.user.update({
        where: { id: user.id },
        data: { lastDigestSentAt: until },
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
  console.log(`  skipped, sent too recently: ${stats.tooSoon}`);
  console.log(`  failed                    : ${stats.failed}`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
