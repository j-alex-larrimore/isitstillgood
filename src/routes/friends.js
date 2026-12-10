// src/routes/friends.js
const router = require('express').Router();
const prisma = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth');
const { verifySuggestionDismissToken } = require('../lib/tokens');
const CLIENT_URL = process.env.CLIENT_URL || 'https://isitstillgood.com';
const { sendFriendRequestEmail, sendFriendAcceptedEmail } = require('../services/email');

// ─── GET /api/friends ─── My accepted friends ────────────────────────────
router.get('/', requireAuth, async (req, res, next) => {
  try {
    const friendships = await prisma.friendship.findMany({
      where: {
        status: 'ACCEPTED',
        OR: [{ initiatorId: req.user.id }, { receiverId: req.user.id }],
      },
      include: {
        // email included so the profile page's "exclude friend from
        // ratings" picker can resolve a chosen friend to their email —
        // excludedFriends stores email, not username, since username is
        // now user-editable (see PATCH /api/users/me/settings) and a
        // stored username would silently go stale on rename. Only ever
        // shown to a mutually-ACCEPTED friend, same trust boundary the
        // email-based friend search (GET /users/search) already uses.
        initiator: { select: { id: true, username: true, displayName: true, avatarUrl: true, email: true } },
        receiver:  { select: { id: true, username: true, displayName: true, avatarUrl: true, email: true } },
      },
    });

    const friends = friendships.map(f =>
      f.initiatorId === req.user.id ? f.receiver : f.initiator
    );

    res.json(friends);
  } catch (err) { next(err); }
});

// ─── GET /api/friends/requests ─── Incoming pending requests ────────────
router.get('/requests', requireAuth, async (req, res, next) => {
  try {
    const requests = await prisma.friendship.findMany({
      where: { receiverId: req.user.id, status: 'PENDING' },
      include: {
        initiator: { select: { id: true, username: true, displayName: true, avatarUrl: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(requests);
  } catch (err) { next(err); }
});

// ─── POST /api/friends/request/:userId ─── Send a friend request ────────
router.post('/request/:userId', requireAuth, async (req, res, next) => {
  if (req.params.userId === req.user.id) {
    return res.status(400).json({ error: 'Cannot add yourself' });
  }
  try {
    const target = await prisma.user.findUnique({
      where: { id: req.params.userId },
      select: { id: true, email: true, username: true, displayName: true, emailOnFriendRequest: true },
    });
    if (!target) return res.status(404).json({ error: 'User not found' });

    // Check for any existing relationship in either direction
    const existing = await prisma.friendship.findFirst({
      where: {
        OR: [
          { initiatorId: req.user.id, receiverId: req.params.userId },
          { initiatorId: req.params.userId, receiverId: req.user.id },
        ],
      },
    });

    if (existing) {
      if (existing.status === 'ACCEPTED') return res.status(409).json({ error: 'Already friends' });
      if (existing.status === 'PENDING')  return res.status(409).json({ error: 'Request already pending' });
      if (existing.status === 'BLOCKED')  return res.status(403).json({ error: 'Unable to send request' });
    }

    // @@unique([initiatorId, receiverId]) is directional, so it stops a
    // duplicate of THIS direction but not two people requesting each other in
    // the same instant — the existing-row check above can't see a row that
    // hasn't committed yet. P2002 covers the same-direction race cleanly; the
    // reciprocal one is healed at accept time, which deletes any other row for
    // the pair (see below), so a pair can never end up mutually "friends and
    // still pending".
    let friendship;
    try {
      friendship = await prisma.friendship.create({
        data: { initiatorId: req.user.id, receiverId: req.params.userId },
      });
    } catch (err) {
      if (err.code === 'P2002') return res.status(409).json({ error: 'Request already pending' });
      throw err;
    }

    // Notify the receiver
    await prisma.notification.create({
      data: {
        userId: req.params.userId,
        type: 'FRIEND_REQUEST',
        payload: { fromUserId: req.user.id, fromUsername: req.user.username, fromDisplayName: req.user.displayName },
      },
    }).catch(console.error);

    // Fire-and-forget, like the notification above — the request is already
    // saved, so a mail failure must not turn this into an error response.
    if (target.emailOnFriendRequest) {
      sendFriendRequestEmail({
        to: target.email,
        displayName: target.displayName,
        // The recipient's own username — the opt-out link in the footer
        // needs it to reach their preferences, not the sender's.
        username: target.username,
        fromDisplayName: req.user.displayName,
        fromUsername: req.user.username,
      }).catch(console.error);
    }

    res.status(201).json(friendship);
  } catch (err) { next(err); }
});

// ─── POST /api/friends/accept/:friendshipId ──────────────────────────────
router.post('/accept/:friendshipId', requireAuth, async (req, res, next) => {
  try {
    const friendship = await prisma.friendship.findUnique({ where: { id: req.params.friendshipId } });
    if (!friendship) return res.status(404).json({ error: 'Request not found' });
    if (friendship.receiverId !== req.user.id) return res.status(403).json({ error: 'Not your request' });
    if (friendship.status !== 'PENDING') return res.status(400).json({ error: 'Request is not pending' });

    const updated = await prisma.friendship.update({
      where: { id: req.params.friendshipId },
      data: { status: 'ACCEPTED' },
    });

    // Drop any other row for this pair — the reciprocal request that a
    // simultaneous "add" race can leave behind (see the P2002 note above).
    // Without this, accepting one would leave the other still PENDING, so the
    // pair would show as friends while one of them still had a live request.
    await prisma.friendship.deleteMany({
      where: {
        id: { not: updated.id },
        OR: [
          { initiatorId: friendship.initiatorId, receiverId: friendship.receiverId },
          { initiatorId: friendship.receiverId,  receiverId: friendship.initiatorId },
        ],
      },
    }).catch(console.error);

    res.json(updated);

    // Accepting used to tell the requester nothing at all — no notification,
    // no email — so the person who made the first move never learned it had
    // worked. Both are fire-and-forget: the friendship is already committed
    // and the response has been sent.
    const initiator = await prisma.user.findUnique({
      where: { id: friendship.initiatorId },
      select: { email: true, username: true, displayName: true, emailOnFriendRequest: true },
    }).catch(() => null);
    if (!initiator) return;

    prisma.notification.create({
      data: {
        userId: friendship.initiatorId,
        type: 'FRIEND_ACCEPTED',
        payload: {
          fromUserId: req.user.id,
          fromUsername: req.user.username,
          fromDisplayName: req.user.displayName,
        },
      },
    }).catch(console.error);

    if (initiator.emailOnFriendRequest) {
      sendFriendAcceptedEmail({
        to: initiator.email,
        displayName: initiator.displayName,
        username: initiator.username,
        friendDisplayName: req.user.displayName,
        friendUsername: req.user.username,
      }).catch(console.error);
    }
  } catch (err) { next(err); }
});

// ─── DELETE /api/friends/decline/:friendshipId ───────────────────────────
router.delete('/decline/:friendshipId', requireAuth, async (req, res, next) => {
  try {
    const friendship = await prisma.friendship.findUnique({ where: { id: req.params.friendshipId } });
    if (!friendship) return res.status(404).json({ error: 'Not found' });
    if (friendship.receiverId !== req.user.id && friendship.initiatorId !== req.user.id) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    await prisma.friendship.delete({ where: { id: req.params.friendshipId } });
    res.json({ message: 'Request declined / friend removed' });
  } catch (err) { next(err); }
});

// ─── POST /api/friends/block/:userId ─────────────────────────────────────
// Blocking replaces whatever relationship existed — an accepted friendship, a
// request in either direction — with a single BLOCKED row owned by the
// blocker. POST /request/:userId then refuses either direction of a new
// request for as long as that row stands (see the BLOCKED branch above).
router.post('/block/:userId', requireAuth, async (req, res, next) => {
  if (req.params.userId === req.user.id) {
    return res.status(400).json({ error: 'Cannot block yourself' });
  }
  try {
    const target = await prisma.user.findUnique({
      where: { id: req.params.userId }, select: { id: true },
    });
    if (!target) return res.status(404).json({ error: 'User not found' });

    // Clearing first makes this idempotent: re-blocking someone already
    // blocked replaces the row rather than colliding with the unique index.
    await prisma.friendship.deleteMany({
      where: {
        OR: [
          { initiatorId: req.user.id, receiverId: req.params.userId },
          { initiatorId: req.params.userId, receiverId: req.user.id },
        ],
      },
    });
    const blocked = await prisma.friendship.create({
      data: { initiatorId: req.user.id, receiverId: req.params.userId, status: 'BLOCKED' },
    });
    res.json(blocked);
  } catch (err) { next(err); }
});

// ─── DELETE /api/friends/block/:userId ─── Unblock ───────────────────────
// Only removes a block THIS user owns. Deleting by the pair rather than by
// friendship id keeps a block the other person placed out of reach, which
// matching on either direction would have exposed.
router.delete('/block/:userId', requireAuth, async (req, res, next) => {
  try {
    const result = await prisma.friendship.deleteMany({
      where: { initiatorId: req.user.id, receiverId: req.params.userId, status: 'BLOCKED' },
    });
    if (!result.count) return res.status(404).json({ error: 'Not blocked' });
    res.json({ message: 'Unblocked' });
  } catch (err) { next(err); }
});

// ─── GET /api/friends/blocked ─── Who I've blocked ───────────────────────
// Only blocks this user placed. Someone who blocked you is deliberately not
// listed — that would turn the block into a notification.
router.get('/blocked', requireAuth, async (req, res, next) => {
  try {
    const rows = await prisma.friendship.findMany({
      where: { initiatorId: req.user.id, status: 'BLOCKED' },
      include: {
        receiver: { select: { id: true, username: true, displayName: true, avatarUrl: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    res.json(rows.map(r => r.receiver));
  } catch (err) { next(err); }
});

// ─── GET /api/friends/requests/sent ─── Outgoing pending requests ────────
// The counterpart to /requests above. Without it the only way to see you'd
// already asked someone was to search for them again one at a time.
router.get('/requests/sent', requireAuth, async (req, res, next) => {
  try {
    const requests = await prisma.friendship.findMany({
      where: { initiatorId: req.user.id, status: 'PENDING' },
      include: {
        receiver: { select: { id: true, username: true, displayName: true, avatarUrl: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(requests);
  } catch (err) { next(err); }
});

// ─── GET /api/friends/status/:userId ─────────────────────────────────────
router.get('/status/:userId', requireAuth, async (req, res, next) => {
  try {
    const friendship = await prisma.friendship.findFirst({
      where: {
        OR: [
          { initiatorId: req.user.id, receiverId: req.params.userId },
          { initiatorId: req.params.userId, receiverId: req.user.id },
        ],
      },
    });
    res.json({
      status: friendship?.status || 'NONE',
      direction: friendship
        ? (friendship.initiatorId === req.user.id ? 'SENT' : 'RECEIVED')
        : null,
      friendshipId: friendship?.id || null,
    });
  } catch (err) { next(err); }
});


// ─── GET /api/friends/suggestions ─── People you might know ──────────────
// Three signals, deliberately layered so the list is never empty for the
// people who most need it.
//
// Taste overlap alone does not work on this data and would have shipped as
// a feature that silently returns []. Measured when this was written: 6 of
// 17 accounts have written a single review, one of them holds 992 of the
// 1,203 reviews, and only 15 of 136 possible user pairs share even one
// rated title. A recommender built on co-rating would therefore produce
// nothing at all for the 11 review-less accounts — who are precisely the
// users with nobody to read.
//
// So mutual friends carry the middle layer, and raw activity the floor. On
// a star-shaped graph (everyone added the owner; nobody added each other)
// the mutual-friend layer is what actually surfaces the spokes to one
// another, and the activity floor guarantees a brand-new account with no
// ratings and no friends still gets a list worth acting on.
//
// Reads only — no schema change, and nothing here writes.

// How many of my own rated items to probe for overlap. The most prolific
// account currently has ~1,000 reviews, so this is a census rather than a
// sample; the cap exists so the IN clause cannot grow without bound as
// somebody's catalogue does. Newest first, so if it ever does bite, it
// keeps current taste rather than a random thousand.
const OVERLAP_PROBE_LIMIT = 1000;

// Ratings this close count as agreement rather than mere co-rating. On the
// 1-10 scale 2 admits 7-vs-9 ("we both liked it") but not 5-vs-9.
const AGREE_WITHIN = 2;

// Weights, ordered so a real taste match always outranks a social
// coincidence, and both always outrank mere activity. The activity term is
// capped at one point total: an industrious stranger must never outrank
// somebody you genuinely overlap with.
const W_AGREE = 3;
const W_SHARED = 1;
const W_MUTUAL = 2;
const ACTIVITY_CAP = 50;

const MAX_SUGGESTIONS = 12;

router.get('/suggestions', requireAuth, async (req, res, next) => {
  try {
    const me = req.user.id;

    // ── Who is off the table ──────────────────────────────────────────
    // Any existing row in either direction, whatever its status: already
    // friends, a request pending either way, a block I placed, or a block
    // placed on me. Suggesting someone who blocked you would leak the
    // block, which GET /blocked goes out of its way not to do.
    const existing = await prisma.friendship.findMany({
      where: { OR: [{ initiatorId: me }, { receiverId: me }] },
      select: { initiatorId: true, receiverId: true, status: true },
    });
    const excluded = new Set([me]);
    const myFriendIds = [];
    for (const f of existing) {
      const other = f.initiatorId === me ? f.receiverId : f.initiatorId;
      excluded.add(other);
      if (f.status === 'ACCEPTED') myFriendIds.push(other);
    }

    // People this user has explicitly told us to stop suggesting. Folded
    // into the same exclusion set as friendships so there is one list of
    // who is off the table rather than two places to forget.
    const dismissed = await prisma.suggestionDismissal.findMany({
      where: { userId: me },
      select: { dismissedId: true },
    });
    for (const d of dismissed) excluded.add(d.dismissedId);

    const candidates = await prisma.user.findMany({
      where: {
        id: { notIn: [...excluded] },
        canceledAt: null,
        // An unverified account is an abandoned signup more often than a
        // person: no confirmed address, so a request to them may never be
        // seen. Same gate the digest applies to recipients.
        isVerified: true,
      },
      select: {
        id: true, username: true, displayName: true, avatarUrl: true,
        avatarEmoji: true, profilePublic: true,
        _count: { select: { reviews: true } },
      },
    });
    if (!candidates.length) return res.json([]);
    const candidateIds = candidates.map(c => c.id);

    // ── Layer 1: taste overlap ────────────────────────────────────────
    // My own ratings (all of them — they are mine to see) against their
    // PUBLIC ones only. A FRIENDS_ONLY review is not visible to a
    // non-friend, so counting it here would disclose that they had rated
    // the thing at all. hiddenFromFeed is excluded on their side for the
    // same reason: they took it off the feed on purpose.
    const mine = await prisma.review.findMany({
      where: { userId: me },
      select: { mediaItemId: true, rating: true },
      orderBy: { updatedAt: 'desc' },
      take: OVERLAP_PROBE_LIMIT,
    });
    const myRating = new Map(mine.map(r => [r.mediaItemId, r.rating]));

    const overlap = new Map(); // userId -> { shared, agree }
    if (myRating.size) {
      const theirs = await prisma.review.findMany({
        where: {
          userId: { in: candidateIds },
          mediaItemId: { in: [...myRating.keys()] },
          visibility: 'PUBLIC',
          hiddenFromFeed: false,
        },
        select: { userId: true, mediaItemId: true, rating: true },
      });
      for (const r of theirs) {
        let o = overlap.get(r.userId);
        if (!o) { o = { shared: 0, agree: 0 }; overlap.set(r.userId, o); }
        o.shared++;
        if (Math.abs(myRating.get(r.mediaItemId) - r.rating) <= AGREE_WITHIN) o.agree++;
      }
    }

    // ── Layer 2: mutual friends ───────────────────────────────────────
    // Count only. The names are deliberately withheld: no endpoint exposes
    // anyone else's friend list, and a suggestion card is not the place to
    // start.
    const mutual = new Map();
    if (myFriendIds.length) {
      const theirFriendships = await prisma.friendship.findMany({
        where: {
          status: 'ACCEPTED',
          OR: [
            { initiatorId: { in: myFriendIds }, receiverId: { in: candidateIds } },
            { initiatorId: { in: candidateIds }, receiverId: { in: myFriendIds } },
          ],
        },
        select: { initiatorId: true, receiverId: true },
      });
      const candidateSet = new Set(candidateIds);
      for (const f of theirFriendships) {
        const c = candidateSet.has(f.initiatorId) ? f.initiatorId : f.receiverId;
        mutual.set(c, (mutual.get(c) || 0) + 1);
      }
    }

    // ── Score and explain ─────────────────────────────────────────────
    const scored = candidates.map(u => {
      const o = overlap.get(u.id) || { shared: 0, agree: 0 };
      const m = mutual.get(u.id) || 0;
      const reviews = u._count?.reviews || 0;

      const score = o.agree * W_AGREE
                  + o.shared * W_SHARED
                  + m * W_MUTUAL
                  + Math.min(reviews, ACTIVITY_CAP) / ACTIVITY_CAP;

      // Every reason that is actually true, strongest first, so the card
      // never claims a taste match it cannot back with a number — and
      // never discards one either. An earlier version picked a single
      // reason off a ladder with mutual friends above co-rating, which on
      // this graph was exactly backwards: everybody has precisely one
      // mutual friend (the owner), so that line carries no information
      // while a shared title carries all of it.
      const parts = [];
      if (o.shared >= 3 && o.agree >= 2) {
        parts.push(`You agree on ${o.agree} of ${o.shared} titles you've both rated`);
      } else if (o.shared >= 1) {
        parts.push(`You've both rated ${o.shared} of the same title${o.shared === 1 ? '' : 's'}`);
      }
      if (m >= 1) parts.push(`${m} mutual friend${m === 1 ? '' : 's'}`);
      // Activity is a floor, not an addition: it speaks only when there is
      // nothing truer to say.
      if (!parts.length) {
        if (reviews >= 10)     parts.push(`${reviews} reviews — one of the most active here`);
        else if (reviews > 0)  parts.push(`${reviews} review${reviews === 1 ? '' : 's'} so far`);
        else                   parts.push('New here — no reviews yet');
      }
      const reason = parts.join(' · ');

      return {
        id: u.id, username: u.username, displayName: u.displayName,
        avatarUrl: u.avatarUrl, avatarEmoji: u.avatarEmoji,
        profilePublic: u.profilePublic,
        reviewCount: reviews,
        score,
        sharedTitles: o.shared, agreedTitles: o.agree, mutualFriends: m,
        reason,
      };
    });

    // Score, then review count, then name — so the order is stable between
    // calls instead of wandering with whatever Postgres returned first.
    scored.sort((a, b) =>
      b.score - a.score ||
      b.reviewCount - a.reviewCount ||
      a.displayName.localeCompare(b.displayName));

    res.json(scored.slice(0, MAX_SUGGESTIONS));
  } catch (err) { next(err); }
});

// ─── GET /api/friends/suggestions/dismiss ─── "don't suggest them again" ─
// The link in the weekly digest. Deliberately unauthenticated: the signed
// token IS the credential, because the alternative — bounce through a login
// — is more friction than the action is worth, and an unsubscribe-style
// link is the established shape for acting on an email without a session.
// See signSuggestionDismissToken for why that token cannot open a session.
//
// Known limitation, accepted knowingly: this mutates on GET, so a mail
// client or security scanner that prefetches links can dismiss a suggestion
// nobody clicked. The honest fix is a confirmation page, which costs the
// one-click property the feature exists for. The trade is defensible only
// because the blast radius is one hidden suggestion and it is reversible —
// hence the undo below, and the toast friends.html raises on arrival.
router.get('/suggestions/dismiss', async (req, res) => {
  const back = q => res.redirect(`${CLIENT_URL}/friends.html?${q}`);
  if (!req.query.token) return back('dismiss=invalid');

  let ids;
  try { ids = verifySuggestionDismissToken(req.query.token); }
  catch { return back('dismiss=invalid'); }

  try {
    const target = await prisma.user.findUnique({
      where: { id: ids.dismissedId },
      select: { username: true, displayName: true },
    });
    if (!target) return back('dismiss=invalid');

    // Idempotent: clicking the same link twice, or dismissing someone who
    // appeared in two different weeks' emails, must not collide with the
    // unique index.
    await prisma.suggestionDismissal.upsert({
      where: { userId_dismissedId: { userId: ids.userId, dismissedId: ids.dismissedId } },
      create: { userId: ids.userId, dismissedId: ids.dismissedId },
      update: {},
    });
    return back(`dismissed=${encodeURIComponent(target.displayName)}&undo=${encodeURIComponent(ids.dismissedId)}`);
  } catch { return back('dismiss=error'); }
});

// ─── POST /api/friends/suggestions/dismiss/:userId ─── same, from the site ─
router.post('/suggestions/dismiss/:userId', requireAuth, async (req, res, next) => {
  if (req.params.userId === req.user.id) {
    return res.status(400).json({ error: 'Cannot dismiss yourself' });
  }
  try {
    const target = await prisma.user.findUnique({
      where: { id: req.params.userId }, select: { id: true },
    });
    if (!target) return res.status(404).json({ error: 'User not found' });
    await prisma.suggestionDismissal.upsert({
      where: { userId_dismissedId: { userId: req.user.id, dismissedId: target.id } },
      create: { userId: req.user.id, dismissedId: target.id },
      update: {},
    });
    res.json({ message: 'Dismissed' });
  } catch (err) { next(err); }
});

// ─── DELETE /api/friends/suggestions/dismiss/:userId ─── undo a dismissal ──
// What makes the GET above acceptable. Also the only way back from a
// mis-click, since a dismissal is otherwise permanent by design.
router.delete('/suggestions/dismiss/:userId', requireAuth, async (req, res, next) => {
  try {
    const result = await prisma.suggestionDismissal.deleteMany({
      where: { userId: req.user.id, dismissedId: req.params.userId },
    });
    if (!result.count) return res.status(404).json({ error: 'Not dismissed' });
    res.json({ message: 'Suggestion restored' });
  } catch (err) { next(err); }
});

module.exports = router;
