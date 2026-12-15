// src/services/email.js
//
// Handles all outgoing email for IsItStillGood.com using Resend.
// Resend docs: https://resend.com/docs
//
// To activate: add RESEND_API_KEY to your Railway environment variables.
// Get your key at: https://resend.com/api-keys
// All emails send from hello@isitstillgood.com

// ─── Configuration ───────────────────────────────────────────────────────────
const FROM_ADDRESS = 'noreply@isitstillgood.com';
const SITE_URL = process.env.CLIENT_URL || 'https://isitstillgood.com';
// Verification links must hit the API directly (GET /api/auth/verify-email
// does the DB work itself, then redirects to SITE_URL) — not an env var
// Railway has configured, so this mirrors the frontend's own hardcoded API
// base (see the `const API` in browse.html/index.html) rather than adding
// a new required var for a URL that's already fixed in practice.
const API_URL = process.env.API_URL || 'https://api.isitstillgood.com/api';

// ─── Campaign tagging ─────────────────────────────────────────────────────
// analytics.js reads utm_* off the landing URL and posts them to
// /api/visits, and that beacon is the ONLY place an email click can be seen:
// VisitLog records a sessionId but no user id, by design. Until this existed
// the digest's links carried nothing, so "did anyone click yesterday's
// email?" had no answer in the data — a visit from the digest and a visit
// from someone typing the address in were the same row.
//
// Deliberately NOT applied to the suggestion dismiss link. That one points at
// the API, which does the work and then redirects to friends.html, so the
// parameters would be stripped before any page could report them — and it
// already writes a SuggestionDismissal row, which is a harder record than a
// beacon anyway.
//
// Note this does not touch the existing ref=digest parameter on browse links:
// that one is read by browse.html (isShareLink) to change how the page
// behaves, so it is UI state, not analytics, and removing it would change the
// page a reader lands on.
function campaignUrl(url, { source, campaign, content }) {
  const u = new URL(url);
  u.searchParams.set('utm_source', source);
  u.searchParams.set('utm_medium', 'email');
  u.searchParams.set('utm_campaign', campaign);
  if (content) u.searchParams.set('utm_content', content);
  return u.toString();
}

// Only the digest uses this, to mint the per-suggestion "not interested"
// links. Required lazily-safe: lib/tokens pulls in lib/prisma, which is a
// shared singleton this process already has.
const { signSuggestionDismissToken } = require('../lib/tokens');

// ─── Send via Resend API ──────────────────────────────────────────────────────
// We call the Resend REST API directly with fetch() rather than their SDK
// to keep the dependency simple and avoid version conflicts.
async function sendEmail({ to, subject, html }) {
  // No API key configured: log the email instead of failing, so the invite
  // and verification flows still work in development. Deliberately quiet on
  // the happy path — this runs once per recipient, and the weekly digest
  // loops it, so anything logged here is logged N times per run.
  if (!process.env.RESEND_API_KEY) {
    console.log('📧 [Email — no RESEND_API_KEY set, logging instead]');
    console.log(`  To:      ${to}`);
    console.log(`  Subject: ${subject}`);
    console.log(`  Body:    ${html.replace(/<[^>]+>/g, '').slice(0, 200)}...`);
    return { id: 'dev-mode', simulated: true };
  }

  // Call the Resend /emails endpoint
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      // Resend requires Bearer auth with your API key
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      to,
      subject,
      html,
    }),
  });

  const data = await response.json();

  // Resend returns a non-2xx status on failure — throw so callers can catch it
  if (!response.ok) {
    throw new Error(`Resend API error: ${data.message || response.statusText}`);
  }

  return data; // { id: 'email_id_from_resend' }
}

// ─── Invite Email ─────────────────────────────────────────────────────────────
// Sends a personalised invitation email to a new user.
//
// Parameters:
//   to           — recipient email address
//   inviterName  — display name of the person sending the invite (e.g. "Marco V.")
//   customMessage — optional personal message the inviter wrote
//   inviteToken  — unique token embedded in the join link
//
// The join link looks like: https://isitstillgood.com/join.html?token=abc123
// When the recipient clicks it and creates an account, we auto-friend them.
async function sendInviteEmail({ to, inviterName, customMessage, inviteToken }) {
  const joinUrl = `${SITE_URL}/join.html?token=${inviteToken}`;

  // Default message shown if the inviter didn't write a custom one
  const defaultMessage = `I've been using Is It (Still) Good to track and share reviews of movies, books, TV shows, and video games with friends. I thought you'd enjoy it — come join!`;

  const messageToShow = customMessage?.trim() || defaultMessage;

  // Build the HTML email. We keep it simple and text-heavy so it lands in inbox
  // rather than promotions/spam. Minimal images, clear CTA button.
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>You're invited to Is It (Still) Good</title>
</head>
<body style="margin:0;padding:0;background:#F5EFE0;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F5EFE0;padding:40px 12px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFCF5;border:1px solid #D9CEBC;border-radius:12px;overflow:hidden;">
          
          <!-- Header -->
          <tr>
            <td style="background:#1C1710;padding:22px;border-bottom:3px solid #C8832A;">
              <p style="margin:0;font-family:Georgia,serif;font-size:22px;font-weight:bold;color:#F5EFE0;">
                Is It <em style="color:#E8A84A;">(Still)</em> Good
              </p>
              <p style="margin:4px 0 0;font-family:monospace;font-size:11px;letter-spacing:0.1em;color:rgba(245,239,224,0.5);text-transform:uppercase;">
                Is it worth your time?
              </p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:26px 22px;">
              <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
                <strong>${escapeHtml(inviterName)}</strong> invited you to join
              </p>

              <!-- Personal message in a blockquote style -->
              <blockquote style="margin:0 0 24px;padding:14px 18px;background:#F5EFE0;border-left:3px solid #C8832A;border-radius:0 8px 8px 0;font-style:italic;color:#3D3526;font-size:15px;line-height:1.6;">
                "${escapeHtml(messageToShow)}"
              </blockquote>

              <p style="margin:0 0 24px;font-size:14px;color:#7A6E5A;line-height:1.6;">
                Is It (Still) Good is a social review site for movies, books, TV shows, and video games. 
                Rate what you've watched, read, and played — and see what your friends think too.
              </p>

              <!-- CTA Button -->
              <table cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
                <tr>
                  <td style="background:#C8832A;border-radius:8px;padding:0;">
                    <a href="${joinUrl}" 
                       style="display:inline-block;padding:14px 28px;color:#1C1710;font-family:Georgia,serif;font-weight:bold;font-size:16px;text-decoration:none;">
                      Accept Invite &amp; Join →
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Fallback link in case button doesn't render -->
              <p style="margin:0 0 8px;font-size:12px;color:#7A6E5A;">
                Or copy this link into your browser:
              </p>
              <p style="margin:0;font-size:11px;color:#C8832A;word-break:break-all;font-family:monospace;">
                ${joinUrl}
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:16px 22px;border-top:1px solid #D9CEBC;background:#FAF7F2;">
              <p style="margin:0;font-size:11px;color:#7A6E5A;font-family:monospace;letter-spacing:0.05em;">
                This invite was sent by ${escapeHtml(inviterName)} via IsItStillGood.com. 
                This link expires in 7 days.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return sendEmail({ to, subject: `${inviterName} invited you to Is It (Still) Good`, html });
}

// ─── Helper: escape HTML entities in user-provided strings ───────────────────
// Prevents XSS if someone puts <script> tags in their display name or message
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── Opt-out link ─────────────────────────────────────────────────────────
// Every notification email has to carry a way out of it, and a line of text
// saying "you can turn these off in your profile settings" is not one — it
// names the destination without going there, and the preferences sit behind
// a button inside a modal that nothing links to.
//
// So this deep-links the modal itself: profile.html reads ?prefs=1 on load
// and opens it. username is required rather than defaulted because
// profile.html redirects to the landing page without it (see CLAUDE.md),
// which would send someone trying to unsubscribe to the front door.
//
// Note this lands on a logged-in page, so an unsubscribe still costs a
// sign-in. That's the honest limit of this approach: a true one-click
// unsubscribe needs a signed token that authenticates the link itself, and
// is worth doing before any of this goes to a list of real size.
function prefsUrl(username) {
  return `${SITE_URL}/profile.html?username=${encodeURIComponent(username)}&prefs=1`;
}

// Footer for the opt-out-able notification emails. Kept separate from the
// plain `footerNote` string the transactional emails pass, because those
// (verification, email-change) must NOT offer an opt-out — you cannot
// unsubscribe from being told your address is being changed.
// Kept on one line: the footer is interpolated straight into a <p>, so a
// newline before the anchor renders as a space and leaves the full stop
// floating away from the link text ("preferences ." in the rendered mail).
function optOutFooter(username, what = 'these emails', tag = u => u) {
  return `You're getting this because ${what} are on for your account. <a href="${tag(prefsUrl(username), 'prefs')}" style="color:#C8832A;text-decoration:underline;">Change your email preferences</a>.`;
}

// ─── Shared transactional-email shell ─────────────────────────────────────
// Same visual language as the invite email above — pulled out here since the
// verification/email-change notices below need the same header/footer/CTA
// chrome three separate times.
// ctaUrlDisplay exists only for the copy-this-link fallback: a tagged URL is
// ~115 characters of utm_ in 11px monospace, which reads as marketing spam in
// the one place the raw link is shown to a person. The button carries the
// tagging; the line underneath stays short. A reader who copies that line by
// hand arrives untagged, which is the right trade — it is a fallback, and an
// unattributed visit is better than an email that looks like a mailshot.
function buildEmailHtml({ title, bodyHtml, ctaLabel, ctaUrl, ctaUrlDisplay, footerNote }) {
  const ctaHtml = ctaUrl ? `
              <table cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
                <tr>
                  <td style="background:#C8832A;border-radius:8px;padding:0;">
                    <a href="${ctaUrl}"
                       style="display:inline-block;padding:14px 28px;color:#1C1710;font-family:Georgia,serif;font-weight:bold;font-size:16px;text-decoration:none;">
                      ${escapeHtml(ctaLabel)} →
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 8px;font-size:12px;color:#7A6E5A;">
                Or copy this link into your browser:
              </p>
              <p style="margin:0;font-size:11px;color:#C8832A;word-break:break-all;font-family:monospace;">
                ${ctaUrlDisplay || ctaUrl}
              </p>` : '';

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#F5EFE0;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F5EFE0;padding:40px 12px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFCF5;border:1px solid #D9CEBC;border-radius:12px;overflow:hidden;">

          <!-- Header -->
          <tr>
            <td style="background:#1C1710;padding:22px;border-bottom:3px solid #C8832A;">
              <p style="margin:0;font-family:Georgia,serif;font-size:22px;font-weight:bold;color:#F5EFE0;">
                Is It <em style="color:#E8A84A;">(Still)</em> Good
              </p>
              <p style="margin:4px 0 0;font-family:monospace;font-size:11px;letter-spacing:0.1em;color:rgba(245,239,224,0.5);text-transform:uppercase;">
                Is it worth your time?
              </p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:26px 22px;">
              ${bodyHtml}
              ${ctaHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:16px 22px;border-top:1px solid #D9CEBC;background:#FAF7F2;">
              <p style="margin:0;font-size:11px;color:#7A6E5A;font-family:monospace;letter-spacing:0.05em;">
                ${footerNote || 'IsItStillGood.com'}
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ─── Registration verification email ──────────────────────────────────────
// Sent right after POST /api/auth/register, before the account can log in.
// Clicking flips isVerified — see GET /api/auth/verify-email.
async function sendVerificationEmail({ to, displayName, token }) {
  const verifyUrl = `${API_URL}/auth/verify-email?token=${token}`;
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Welcome, <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#3D3526;line-height:1.6;">
      Confirm your email address to activate your account and start rating what you've watched, read, and played.
    </p>`;
  const html = buildEmailHtml({
    title: 'Confirm your email — Is It (Still) Good',
    bodyHtml,
    ctaLabel: 'Confirm Email',
    ctaUrl: verifyUrl,
    footerNote: "This link expires in 24 hours. If you didn't create this account, you can ignore this email.",
  });
  return sendEmail({ to, subject: 'Confirm your email to activate your account', html });
}

// ─── Email-change confirmation — sent to the NEW address ──────────────────
// Clicking swaps User.email to the new address — see GET /api/auth/verify-email.
async function sendEmailChangeConfirmation({ to, displayName, token }) {
  const verifyUrl = `${API_URL}/auth/verify-email?token=${token}`;
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#3D3526;line-height:1.6;">
      Someone requested to change the email address on an Is It (Still) Good account to this one. Confirm below to make the switch.
    </p>`;
  const html = buildEmailHtml({
    title: 'Confirm your new email — Is It (Still) Good',
    bodyHtml,
    ctaLabel: 'Confirm New Email',
    ctaUrl: verifyUrl,
    footerNote: "This link expires in 24 hours. If you didn't request this, ignore this email — your address on file stays unchanged.",
  });
  return sendEmail({ to, subject: 'Confirm your new email address', html });
}

// ─── Email-change heads-up — sent to the OLD address, no action needed ────
// Pure notice, no token/link — lets the real owner notice and react if a
// stolen session tried to move the account to an address they don't control.
async function sendEmailChangeNotice({ to, displayName, newEmail }) {
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 16px;font-size:14px;color:#3D3526;line-height:1.6;">
      A request was made to change the email address on your Is It (Still) Good account to
      <strong>${escapeHtml(newEmail)}</strong>. Nothing has changed yet — the switch only takes
      effect once that address confirms it.
    </p>
    <p style="margin:0;font-size:14px;color:#3D3526;line-height:1.6;">
      If this wasn't you, change your password right away.
    </p>`;
  const html = buildEmailHtml({
    title: 'Email change requested — Is It (Still) Good',
    bodyHtml,
    footerNote: "This is a notice only — no action is needed if you made this request.",
  });
  return sendEmail({ to, subject: 'Email change requested on your account', html });
}

// ─── New message notification ─────────────────────────────────────────────
// Sent from POST /api/messages when the recipient has emailOnMessage:true
// (the default — see the schema comment on User.emailOnMessage). Fire-and-
// forget, same as the in-app notification it's sent alongside; a failure
// here should never block the message itself from sending.
async function sendNewMessageEmail({ to, displayName, username, fromDisplayName, fromUsername, preview }) {
  const messagesUrl = `${SITE_URL}/messages.html?with=${encodeURIComponent(fromUsername)}`;
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 16px;font-size:14px;color:#3D3526;line-height:1.6;">
      <strong>${escapeHtml(fromDisplayName)}</strong> sent you a message on Is It (Still) Good:
    </p>
    <p style="margin:0 0 24px;padding:12px 16px;background:#F5EFE0;border-left:3px solid #C8832A;font-size:14px;color:#3D3526;line-height:1.6;font-style:italic;">
      "${escapeHtml(preview)}${preview.length >= 80 ? '…' : ''}"
    </p>`;
  const html = buildEmailHtml({
    title: `${fromDisplayName} sent you a message — Is It (Still) Good`,
    bodyHtml,
    ctaLabel: 'Reply',
    ctaUrl: messagesUrl,
    footerNote: optOutFooter(username, 'message emails'),
  });
  return sendEmail({ to, subject: `${fromDisplayName} sent you a message`, html });
}

// ─── Friend request notifications ─────────────────────────────────────────
// Both sent from src/routes/friends.js when the recipient has
// emailOnFriendRequest:true (the default — see the schema comment on
// User.emailOnFriendRequest), and both fire-and-forget like the message
// email above: a delivery failure must never fail the request itself.
//
// The two halves point at different places on purpose. A pending request is
// acted on from the Friends page, so that's where the incoming one sends
// you; once you're actually friends, the interesting thing is the profile
// that just opened up, so the acceptance links straight to it.
async function sendFriendRequestEmail({ to, displayName, username, fromDisplayName, fromUsername }) {
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#3D3526;line-height:1.6;">
      <strong>${escapeHtml(fromDisplayName)}</strong> (@${escapeHtml(fromUsername)})
      wants to be friends on Is It (Still) Good. Once you accept, their reviews
      start showing up in your feed — and yours in theirs.
    </p>`;
  const html = buildEmailHtml({
    title: `${fromDisplayName} sent you a friend request — Is It (Still) Good`,
    bodyHtml,
    ctaLabel: 'View request',
    ctaUrl: `${SITE_URL}/friends.html`,
    footerNote: optOutFooter(username, 'friend request emails'),
  });
  return sendEmail({ to, subject: `${fromDisplayName} sent you a friend request`, html });
}

async function sendFriendAcceptedEmail({ to, displayName, username, friendDisplayName, friendUsername }) {
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#3D3526;line-height:1.6;">
      <strong>${escapeHtml(friendDisplayName)}</strong> accepted your friend
      request. You'll start seeing their reviews in your feed.
    </p>`;
  const html = buildEmailHtml({
    title: `${friendDisplayName} accepted your friend request — Is It (Still) Good`,
    bodyHtml,
    ctaLabel: `View ${friendDisplayName}'s profile`,
    ctaUrl: `${SITE_URL}/profile.html?username=${encodeURIComponent(friendUsername)}`,
    footerNote: optOutFooter(username, 'friend request emails'),
  });
  return sendEmail({ to, subject: `${friendDisplayName} accepted your friend request`, html });
}

// ─── Weekly friend-activity digest ────────────────────────────────────────
// Sent by scripts/send-weekly-digest.js (weekly cron) to users with
// emailWeeklyDigest:true. The headline number is the point: how much more of
// your friends' opinions you can now read, as a reason to open the feed.
//
// Written reviews and bare ratings are reported as two separate numbers, and
// never blended into one "activity" figure. They are different things — a
// week of 3 written reviews and a week of 3 stars are not the same week —
// and keeping them apart is also what lets an import be counted honestly:
// 912 imported ratings say "912 more of this person's opinions are readable
// now", which is genuinely useful, while a blended total would read as 912
// reviews written in a week, which is false.
//
// byType is already filtered and sorted by the script —
// [{ kind, reviews, ratings, total }], with each user's digestMutedTypes
// removed, so a muted type is absent rather than zero. `kind` is one of six
// values (films, TV shows, TV seasons, books, book series, games), not one
// of the four MediaType values; muting still happens on the four. The
// totals are sums of those same entries, so the breakdown always adds up to
// the headline.
//
// The script never calls this with both totals 0 — see its comment on why a
// "nothing happened" email is worse than no email.
// How to name the stretch an email is reporting on. The digest used to say
// "last week" unconditionally, which is only true when the cron was punctual
// and the previous one was too. The window actually runs from the reader's
// own lastDigestSentAt to the moment of sending (see send-weekly-digest.js),
// so it stretches by however late each run fires — and after a deliberate
// reach-back it can be much longer: the 2026-12-19 send covers from Dec 4,
// 15 days, to recover activity the midnight-anchored window missed.
//
// Calling that "last week" overstates the site's pace to the exact people
// being persuaded it is active, and makes the following normal week look
// like a collapse that never happened. So past a week-ish window, name the
// date instead and let the number speak for the span it really covers.
//
// Nine days, not seven: this repo's scheduler has been measured 8–22h late,
// so an ordinary week's window is routinely 7–8 days and naming a date for
// those would be pedantic. Anything past nine is no longer a week by any
// reading.
const WEEKISH_MS = 9 * 24 * 60 * 60 * 1000;

// Two forms because the phrase both opens a sentence and trails one: the
// body leads with it ("Last week your friends added…") while the subject
// ends on it ("…added 3 reviews last week"). UTC on purpose — the window
// boundaries are UTC, and formatting in the server's local zone would print
// a date a day off from the one the window actually starts on.
function windowPhrase(since, until) {
  if (!since || !until || (until - since) <= WEEKISH_MS) {
    return { leading: 'Last week', trailing: 'last week' };
  }
  const date = since.toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', timeZone: 'UTC',
  });
  return { leading: `Since ${date}`, trailing: `since ${date}` };
}

async function sendWeeklyDigestEmail({ to, displayName, username, userId, totalReviews, totalRatings, byType, friendCount, friends = [], suggestions = [], subjectPrefix = '', since = null, until = null }) {
  // Six kinds, not four media types: a whole TV show and one season of it
  // are different news, and so are a book and a whole series. See
  // reviewKind in scripts/send-weekly-digest.js, and the Review.seasonNumber
  // table in CLAUDE.md, for how the two levels are told apart.
  //
  // Capitalised: these head their own lines in the breakdown list, where a
  // lowercase "films" reads as a dropped word rather than a label.
  const TYPE_WORDS = {
    MOVIE:       ['Film', 'Films'],
    TV_SHOW:     ['TV show', 'TV shows'],
    TV_SEASON:   ['TV season', 'TV seasons'],
    BOOK:        ['Book', 'Books'],
    BOOK_SERIES: ['Book series', 'Book series'],
    VIDEO_GAME:  ['Game', 'Games'],
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // Mid-sentence forms ("3 games", "2 TV seasons"), spelled out rather
  // than lowercased from TYPE_WORDS — toLowerCase() turned "TV seasons"
  // into "tv seasons", and any later acronym label would break the same
  // way. These run inside a clause, so only the acronyms stay capitalised.
  const TYPE_WORDS_INLINE = {
    MOVIE:       ['film', 'films'],
    TV_SHOW:     ['TV show', 'TV shows'],
    TV_SEASON:   ['TV season', 'TV seasons'],
    BOOK:        ['book', 'books'],
    BOOK_SERIES: ['book series', 'book series'],
    VIDEO_GAME:  ['game', 'games'],
  };

  // Only ever names the kinds that actually happened, so a ratings-only
  // week (every import, and most weeks) never says "and 0 reviews".
  const parts = [];
  if (totalReviews) parts.push(`<strong>${plural(totalReviews, 'written review', 'written reviews')}</strong>`);
  if (totalRatings) parts.push(`<strong>${plural(totalRatings, 'rating', 'ratings')}</strong>`);
  const headline = parts.join(' and ');

  // Per type: "· Films — 840 ratings, 2 written". Shown whenever more than
  // one media type is involved, since that is when the single headline
  // number stops telling you what the week was made of.
  const breakdown = byType.length > 1
    ? `<p style="margin:0 0 24px;font-size:14px;color:#3D3526;line-height:1.8;">
         ${byType.map(t => {
           // Always the plural form: this is a category heading with its
           // own count beside it, so "Games — 1 rating" reads correctly
           // where "Game — 1 rating" reads like a mistake.
           const [, label] = TYPE_WORDS[t.kind] || ['item', 'items'];
           const bits = [];
           if (t.ratings) bits.push(plural(t.ratings, 'rating', 'ratings'));
           if (t.reviews) bits.push(`${t.reviews} written`);
           return `· ${label} — ${bits.join(', ')}`;
         }).join('<br>')}
       </p>`
    : '';

  // A digest link carries the sharer-style full filter state, so it needs
  // ref=digest — browse.html reads reviewedBy and sort only under a ref
  // (see its isShareLink). Without it the link lands on an unfiltered
  // browse, which is the bug the person-chip params already hit once.
  //
  // sort=ratedRecent is on the LINK, never the page default: arriving from
  // the email shows that friend's newest ratings first, while a plain
  // visit to Browse still opens on Highest Rated.
  //
  // Which Browse tab each kind opens. TV_SEASON and BOOK_SERIES are not
  // MediaTypes, so they ride their parent type plus `individual` — what
  // Browse uses to switch between one row per series and one row per
  // season/book (showIndividually in browse.html). `individual` is read
  // under a ref too, so these links need ref=digest for that as well.
  const KIND_TO_BROWSE = {
    MOVIE:       { type: 'MOVIE' },
    TV_SHOW:     { type: 'TV_SHOW' },
    TV_SEASON:   { type: 'TV_SHOW', individual: 'true' },
    BOOK:        { type: 'BOOK',    individual: 'true' },
    BOOK_SERIES: { type: 'BOOK' },
    VIDEO_GAME:  { type: 'VIDEO_GAME' },
  };
  // One campaign per send, dated, so a visit on Tuesday is attributed to
  // Saturday's email instead of piling into one undated bucket. Taken from
  // the send instant: a run straddling UTC midnight would split one send
  // across two labels, which is cosmetic — utm_source still groups it.
  const campaign = `weekly-digest-${new Date().toISOString().slice(0, 10)}`;
  const tag = (url, content) => campaignUrl(url, { source: 'digest', campaign, content });

  function browseUrl(forUsername, { genre, kind, content } = {}) {
    const qp = new URLSearchParams({
      ref: 'digest',
      reviewedBy: forUsername,
      sort: 'ratedRecent',
    });
    if (genre) qp.set('genre', genre);
    for (const [k, v] of Object.entries(KIND_TO_BROWSE[kind] || {})) qp.set(k, v);
    return tag(`${SITE_URL}/browse.html?${qp}`, content);
  }

  // Who did what, most recently rated first (ordered by the caller). The
  // counts here use the singular/plural form rather than the breakdown's
  // always-plural headings, because they run inline as a sentence:
  // "3 films, 1 book" — not a column of labels.
  const friendsHtml = friends.length
    ? `<p style="margin:0 0 8px;font-family:'DM Mono',monospace;font-size:11px;
                letter-spacing:.08em;text-transform:uppercase;color:#8A7B63;">Who's been rating</p>
       ${friends.map(f => {
          // Each count is its own link to that friend's reviews in that one
          // media type, and is styled to look like one: bold alone read as
          // emphasis, so the thing most worth clicking was the thing that
          // least looked clickable.
          const bits = f.byType.map(t => {
            const [one, many] = TYPE_WORDS_INLINE[t.kind] || ['item', 'items'];
            return `<a href="${escapeHtml(browseUrl(f.username, { kind: t.kind, content: 'activity-type' }))}"
                       style="color:#C8832A;text-decoration:underline;font-weight:bold;">${plural(t.total, one, many)}</a>`;
          }).join('<span style="color:#1C1710;">, </span>');
          // Each genre opens Browse already filtered to that friend AND
          // that genre. Genres are free text on the item, so they are
          // escaped for the attribute and encoded for the query separately.
          const genreLinks = (f.genres || []).map(g =>
            `<a href="${escapeHtml(browseUrl(f.username, { genre: g, content: 'activity-genre' }))}"
                style="color:#8A7B63;text-decoration:none;border-bottom:1px dotted #D9CEBC;">${escapeHtml(g)}</a>`
          ).join('<span style="color:#C4B79E;"> · </span>');
          // Name and counts share one strong line: what a friend watched or
          // read is the news. An earlier pass had the genres louder than the
          // media type — bright, underlined, on their own line — while
          // "3 games" sat grey beside the name. Genres are a way in, not the
          // headline, so they sit smaller and quieter underneath.
          return `<p style="margin:0 0 4px;font-size:15px;color:#1C1710;line-height:1.5;">
                    <a href="${escapeHtml(browseUrl(f.username, { content: 'activity-all' }))}"
                       style="color:#1C1710;text-decoration:none;font-weight:bold;">${escapeHtml(f.displayName)}</a>
                    <span style="color:#1C1710;"> — </span>${bits}
                  </p>
                  ${genreLinks ? `<p style="margin:0 0 16px;font-size:12px;line-height:1.7;color:#A3957C;">${genreLinks}</p>` : '<div style="height:16px;"></div>'}`;
       }).join('')}`
    : '';

  // ── People you might know ────────────────────────────────────────────
  // Gated on a shared friend by scripts/send-weekly-digest.js, so every
  // name here has one and the line can say so without checking again.
  //
  // Each row carries its own dismiss link. The token encodes (reader,
  // suggested) and nothing else, so it works from the inbox without a
  // session and cannot be replayed as one — see signSuggestionDismissToken.
  // 'Not interested' is set small and grey on purpose: it has to be
  // findable without competing with the name it sits under.
  const suggestionsHtml = suggestions.length
    ? `<div style="height:8px;"></div>
       <p style="margin:0 0 10px;font-family:Georgia,serif;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#8A7B63;">People you might know</p>
       ${suggestions.map(sg => {
          // Mutual friends first (it is the gate, so it is always true),
          // then this week's writing if there is any, then the size of
          // their catalogue. Ratings rather than written reviews on that
          // last one: it counts everything they have scored, which is the
          // honest measure of how much a stranger would get from following
          // them. Annie writes up 23 titles but has rated 64.
          const why = [`${plural(sg.mutualFriends, 'mutual friend', 'mutual friends')}`];
          if (sg.recentReviews) why.push(`${plural(sg.recentReviews, 'review', 'reviews')} recently`);
          if (sg.totalRatings)  why.push(`${plural(sg.totalRatings, 'rating', 'ratings')}`);
          // Signing needs JWT_SECRET. If it is absent the dismiss link is the
          // only thing that should be lost, not the whole digest: this threw
          // for every recipient once (Sent 0, failed 11) because the workflow
          // env had no JWT_SECRET, and a suggestion row with no opt-out is
          // still worth sending. The workflow now guards the secret up front,
          // so reaching the catch means something unexpected.
          let dismiss = null;
          if (userId) {
            try {
              dismiss = `${API_URL}/friends/suggestions/dismiss?token=${encodeURIComponent(signSuggestionDismissToken(userId, sg.id))}`;
            } catch (err) {
              console.warn(`  ! dismiss link omitted for ${sg.username}: ${err.message}`);
            }
          }
          return `<p style="margin:0 0 4px;font-size:15px;color:#1C1710;line-height:1.5;">
                    <a href="${escapeHtml(tag(`${SITE_URL}/profile.html?username=${encodeURIComponent(sg.username)}`, 'suggestion-name'))}"
                       style="color:#1C1710;text-decoration:none;font-weight:bold;">${escapeHtml(sg.displayName)}</a>
                    <span style="color:#8A7B63;"> — ${escapeHtml(why.join(' \u00b7 '))}</span>
                  </p>
                  <p style="margin:0 0 14px;font-size:11px;line-height:1.6;color:#A3957C;">
                    <a href="${escapeHtml(tag(`${SITE_URL}/profile.html?username=${encodeURIComponent(sg.username)}`, 'suggestion-add'))}" style="color:#C8832A;text-decoration:underline;">Add friend</a>
                    ${dismiss ? `<span style="color:#C4B79E;"> \u00b7 </span><a href="${escapeHtml(dismiss)}" style="color:#A3957C;text-decoration:underline;">Not interested</a>` : ''}
                  </p>`;
       }).join('')}`
    : '';

  // Derived per reader, not per run: lastDigestSentAt is a per-reader
  // high-water mark, so two people can genuinely be owed different spans.
  const period = windowPhrase(since, until);

  // "friends" is the whole premise of the digest, so say how many are
  // behind the number — the same total reads very differently depending on
  // whether it came from 2 people or 30.
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:18px;color:#1C1710;">
      Hi <strong>${escapeHtml(displayName)}</strong> —
    </p>
    <p style="margin:0 0 16px;font-size:14px;color:#3D3526;line-height:1.6;">
      ${period.leading} your friends added ${headline}${friendCount
        ? ` from ${plural(friendCount, 'friend', 'friends')}`
        : ''}.
    </p>
    ${breakdown}
    ${friendsHtml}
    ${suggestionsHtml}`;

  const html = buildEmailHtml({
    title: `Your friends ${period.trailing} — Is It (Still) Good`,
    bodyHtml,
    ctaLabel: 'Open your feed',
    // The site root, not a /feed.html — there isn't one. index.html IS the
    // home feed and already opens in 'friends' mode (see its feedMode
    // default), so the root lands a logged-in reader exactly where the
    // ratings and reviews this email is counting are.
    ctaUrl: tag(`${SITE_URL}/`, 'cta'),
    ctaUrlDisplay: `${SITE_URL}/`,
    footerNote: optOutFooter(username, 'weekly summary emails', tag),
  });

  // Subject mirrors the body's wording, minus the markup — the same
  // "only name what happened" rule, so it never promises reviews that are
  // actually ratings.
  const subjParts = [];
  if (totalReviews) subjParts.push(plural(totalReviews, 'review', 'reviews'));
  if (totalRatings) subjParts.push(plural(totalRatings, 'rating', 'ratings'));
  return sendEmail({
    to,
    // subjectPrefix exists for a resend that must not be mistaken for the
    // email it corrects. Two digests five hours apart whose subjects differ
    // only by a number read as a duplicate and get ignored.
    subject: `${subjectPrefix}Your friends added ${subjParts.join(' and ')} ${period.trailing}`,
    html,
  });
}

module.exports = {
  sendEmail, sendInviteEmail,
  sendVerificationEmail, sendEmailChangeConfirmation, sendEmailChangeNotice,
  sendNewMessageEmail,
  sendFriendRequestEmail, sendFriendAcceptedEmail,
  sendWeeklyDigestEmail,
  prefsUrl,
};
