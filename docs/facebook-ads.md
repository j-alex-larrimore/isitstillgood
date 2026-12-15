# Facebook / Meta ads

The creative set, the destinations, and how to actually run it. Companion
to `ad-destinations.md`, which covers the Reddit run.

Creatives live outside the repo, in `Documents/isitstillgood-ads/`. This
file is the record of what should be in Ads Manager — changes happen
there, not here.

## Why Facebook, and why this message

The Oct 2026 Reddit run bought 1,599 ad sessions and produced one signup.
The usual reading is bad creative. The data says otherwise: 681 of 745
people who landed on the VS page interacted with it, 91%, and the 41 who
rated fired 743 rating events — about eighteen each. Engagement was never
the problem.

Two things were.

**The platform fought the pitch.** Reddit is built on reading people you
do not know. "See what your friends rated" has no purchase there. On
Facebook the entire mental model is already what your friends are up to,
so the ad does not have to teach the concept.

**The answer to "why make an account" was wrong.** On Reddit it was *to
save your card* — which any quiz site offers, and which nobody took:
every card view in the campaign came from a logged-out visitor
(`vs-card-view` and `vs-card-guest` are identical), ten of them opened the
signup panel, none finished. The friends framing changes the answer to
*because the people you know are in there*, which is the one reason only
this product can give.

Secondary but large: **86% of Reddit spend went to Australia and Canada,
14% to the US** (ad20 alone: AU 485, CA 254, US 25), while organic traffic
is 51% US. For a product whose premise is a shared social graph, scattering
signups across three countries guarantees every one of them arrives alone.
See "Targeting" below — this is the single biggest lever.

## Before spending anything

Three blockers. The first two are hard stops.

### 1. The Meta pixel has no ID

`analytics.js:25` reads `META_PIXEL_ID = ''`. The full implementation is
already there — init, PageView, `meta()` forwarding through `trackEvent`,
consent-gated on `mayTrack` — it simply never initialises. Create a pixel
in Events Manager and put the ID in that constant.

Without it there is no measurement on Meta's side, no retargeting pool,
and no optimisation. Step-by-step: "Part 1" under "Running it" below.

Note that there is a fourth prerequisite which is not a code blocker but is
an absolute one: **the site needs a Facebook Page**. Ads are published in a
Page's name and a personal profile cannot run them. See "Part 0".

### 2. Mid-funnel signal — built 2026-12-15

Previously a hard blocker: `step()` forwarded intent events to `reddit()`
only, so Meta would have seen `PageView` and then nothing until a signup,
about one session in 800 — far under the ~50 conversions a week an ad set
needs to leave the learning phase. Fixed:

- `analytics.js` gained `metaCustom()`, which uses `fbq('trackCustom', …)`.
  Not `fbq('track', …)` — that is for Meta's own standard event names, and
  an invented name passed there lands in Events Manager as an unrecognised
  standard event that a custom conversion cannot cleanly point at.
- `step()` now forwards to both pixels. Every event in `STEP_EVENTS`
  reaches Meta as a custom event under the same name Reddit gets.
- A new event, **`FeedEngaged`**, is the only one this campaign's landing
  page can produce — the others all live on `vs.html` or a card, and
  Facebook traffic goes to the feed. It fires when a real feed card has
  filled enough of the screen for two seconds **and** the visitor has
  actually scrolled, or when a review link is clicked.

  Both conditions are deliberate. Measured during the build: the second
  feed card was below the fold at first paint on a 768px viewport but
  fully visible once the layout settled, so dwell alone degraded to "left
  the tab open", which an idle background tab satisfies. The scroll
  requirement is what makes it mean a person.

  **"Enough of the screen" is not "the whole card", and that distinction
  was a live bug.** The first version required 99% of the card to be
  visible, which was fine against the short stub reviews it was built
  with. Against real data it is not: measured on the live site, feed cards
  are 697px tall in a 768px desktop viewport, and **1083px and 1089px on a
  375x812 phone** — taller than the screen, so a 99% ratio is unreachable
  and the event could never have fired for mobile visitors at all.
  Verified directly on the live page: the old rule was never satisfied
  there, the corrected one fires in about 3 seconds. Since Facebook
  traffic is overwhelmingly mobile, this would have produced a silent
  zero. The rule is now "90% of a short card, or half the viewport for a
  tall one".

  The general lesson is the one `CLAUDE.md` already states under
  "Checking a frontend change": test at phone width with real data. Stub
  content is short and tidy and will not show you this.

  It does not fire while signed in. The pixel fires for every visitor, and
  on a site where one account writes 83% of the reviews the owner's own
  browsing would otherwise be much of the signal.

**Objective guidance.** Still start on **Traffic**: the pixel is cold, has
no history, and `FeedEngaged` has never run in production, so nobody knows
its real rate yet. Once a week or two of data shows it clearing roughly 50
a week, create a custom conversion on `FeedEngaged` in Events Manager and
move to an objective that optimises toward it. That is the upgrade path;
do not start there.

`CompleteRegistration`, `Lead` and `SubmitApplication` already reached Meta
before this change and still do. They remain far too rare to optimise on.

**Cache.** Every page loads `analytics.js?v=…`, bumped to `20261215a`.
Changing `analytics.js` without bumping that string leaves returning
visitors on the cached copy — caught live during this build, where the
browser served a stale 30,039-byte file and the Meta forward silently did
nothing. Bump it in all twelve HTML files whenever `analytics.js` changes.

### 3. The landing page must match the ad

Done as of 2026-12-15. `index.html`'s logged-out hero now leads on friend
activity with the feed directly beneath it, and the sample cards moved
below the feed. If a campaign's message changes, this has to change with
it — a first screen that breaks the ad's promise is what the Reddit run
did in reverse.

**It is not uploaded automatically.** The frontend is hand-uploaded to
DreamHost and is not version-controlled.

## Destinations and tagging

Always `www.` — the bare domain 301s. Params survive the hop but it does
not need to happen.

Meta appends `fbclid` itself; `analytics.js` reads it into `VisitLog` as
`clickId` with `clickNetwork: 'meta'` (see `src/routes/visits.js`), so the
UTM tags below are what separate campaigns, and `fbclid` is what ties a row
to a billed click.

One campaign value per campaign, one `utm_content` per creative. The whole
reason the Reddit post-mortem was guesswork is that all 860 early visits
came in as `utm_campaign=launch`.

    https://www.isitstillgood.com/?utm_source=facebook&utm_medium=cpc&utm_campaign=fb-friends-feed&utm_content=fb01

The destination is `/`, not `vs.html`. The feed is the pitch.

## The creative set

Primary text and headlines are inside Facebook Feed limits — 125
characters of primary text before truncation, 27 for the headline.
Verified at time of writing; Meta treats these as recommendations rather
than hard caps, so re-check against Meta's own Ads Guide before building.

### fb01 — no downvotes

> **Primary:** Your friends' actual opinions on films, TV, books and games.
> No downvotes. No comment wars. Just what they liked.
> **Headline:** No downvotes. Just taste.
> **Description:** Add the people whose taste you trust.

The strongest of the set. It is differentiated, it is *true* — the absence
of downvotes and public comment threads is a deliberate product stance, not
a gap — and on a platform people are tired of arguing on, it is an offer
rather than a feature.

### fb02 — the feed, plainly

> **Primary:** See what the people you trust are watching and reading —
> films, TV, books and games in one feed.
> **Headline:** Your friends' ratings

The control. Says exactly what the product is, so it tells you whether the
message works before any angle is layered on it.

### fb03 — the group chat

> **Primary:** Your group chat already does this, badly. One feed for what
> your friends watch, read and play.
> **Headline:** Better than the group chat

Names the incumbent honestly. The behaviour already exists; the pitch is
that it has no home.

### fb04 — what to watch tonight

> **Primary:** Stop scrolling for something to watch. See what people you
> actually know rated — and what they skipped.
> **Headline:** What to watch tonight

Leads with the moment of need rather than the product. Likely the widest
reach; also the furthest from the friends premise, so watch whether its
traffic behaves worse on arrival.

### fb05 — not an algorithm

> **Primary:** Not critics. Not strangers. Not an algorithm. Just the
> ratings of people whose taste you already trust.
> **Headline:** Not critics. Your people.

### Images

Facebook Feed wants **4:5**. The existing `1080x1350` creatives (ad11,
ad16, ad17) are already that ratio and can be reused as templates; the
`1080x1920` ones (ad08, ad20) are 9:16, for Stories and Reels.

The creative worth making first is **a screenshot of the real feed** —
actual review cards, real titles, real scores. Facebook users parse a feed
image instantly because it looks like the thing they are already looking
at. Do not mock it up; export the real page, which also keeps it honest.

Do **not** lead with a taste card or a head-to-head card here. Those are
the Reddit creatives and they sell the other premise.

## Targeting

**Location is the decision that matters.** Run it tight — a single metro,
or a radius around where your existing users actually are — not national
US. National is what produced the AU/CA scatter and guaranteed every signup
landed in an empty room. A new arrival needs to plausibly know somebody
already there.

Everything else is secondary:

- Interests: Letterboxd, Goodreads, IMDb, BoardGameGeek, Criterion
  Collection, specific long-running shows.
- Age 25–45 is where both the "keeping up with friends" habit and the
  media-cataloguing habit overlap.
- **Do not use Advantage+ audience expansion at the start.** With no pixel
  history it will widen to whatever is cheapest, which is how the last run
  ended up in three countries.
- Lookalikes are not available yet in any useful form — they want roughly
  100 source conversions and there are 8 accounts.

## Running it, step by step

Written for a first run, by somebody who has not used Ads Manager before.
Meta renames and moves its controls constantly — the labels below were
current in December 2026, and where one has moved the reasoning around it
still holds. Steps marked **(!)** are either irreversible or quietly
expensive.

### Part 0 — the accounts

Not about advertising at all, and the part every tutorial skips.

1. **You need a Facebook Page for the site.** This is not optional and there
   is no way around it: ads are published in a Page's name, and a personal
   profile cannot run them. If isitstillgood.com has no Page yet, that is
   genuinely step one — it needs only a name, an image and the URL.
2. **Create a business portfolio** at `business.facebook.com`. It is the
   container that owns the Page, the ad account and the dataset.
3. **Add the Page to the portfolio, then create the ad account inside it.**
   Order matters; an ad account created outside the portfolio is awkward to
   move in afterwards.
4. **(!) Currency and time zone are permanent.** They cannot be changed once
   the ad account exists — fixing them means abandoning the account and
   starting again. Set USD and your real local time zone. Note the offset
   while you are there: Meta cuts reporting days on the ad account's time
   zone and `VisitLog` runs in UTC, so the two will never align exactly.
   That is expected, not a bug to chase.
5. **Add a payment method.**
6. **(!) Set an account spending limit.** This is the only hard ceiling in
   the system. A daily budget is an average, not a cap — Meta may spend up
   to about 25% over on any single day and balance it across the week — so
   the account spending limit is what actually stops delivery. Set it to
   the total you are willing to lose.

### Part 1 — the dataset (what used to be called the pixel)

1. Events Manager → **Connect data** → **Web** → **Create new dataset** →
   name it (`isitstillgood.com`) → **Create**.
2. **(!) Meta will now offer to install the base code and ask you to paste a
   snippet into `<head>`. Skip it.** `analytics.js` already loads
   `fbevents.js` and calls `fbq('init', …)` and `fbq('track', 'PageView')`
   itself (lines 218–227). Pasting Meta's snippet as well means two pixels
   firing PageView on every single view, which doubles every number you
   will then try to read. Choose the manual or "I'll do this later" path.
3. **Datasets → Settings → Dataset ID.** That number is the old Pixel ID.
4. Put it in `analytics.js:25` — `var META_PIXEL_ID = '1234…';`
5. **Bump the cache-bust string** in all twelve HTML files
   (`analytics.js?v=20261215a` → a new value) and upload everything.
   Skipping this leaves returning visitors on the pixel-less copy.

### Verify before building a single ad

Events Manager → your dataset → **Test Events**, paste
`https://www.isitstillgood.com/` into the test-browser field and open it.

- **`PageView` should appear within a few seconds.** From the US it fires
  with no interaction: `analytics.js` only shows the consent banner in
  countries that require one and starts immediately everywhere else (line
  629). From the EU or UK you have to accept the banner first.
- Then **scroll the feed and leave a card on screen for two seconds**.
  **`FeedEngaged`** should appear. Do this signed out — it is deliberately
  suppressed while signed in.
- Nothing at all? Three causes, in order of likelihood: the cache-bust
  string was not bumped, the ID has a typo or a stray quote, or consent was
  declined.

Meta's **Pixel Helper** browser extension is a useful second opinion if
Test Events is ambiguous.

Do not skip this part. Events only exist from the moment they start firing;
there is no backfill, so a week of spend against a broken pixel is a week
that cannot be recovered.

### Part 2 — the campaign

Ads Manager → the green **Create** button.

1. **Objective: Traffic.** Not Leads, not Sales — see blocker 2 above.
2. Name it `fb-friends-feed`, the same value as `utm_campaign`, so Meta's
   reporting and `VisitLog` can be laid side by side.
3. **Special ad categories: none.** You still have to answer the question.
   The categories are credit, employment, housing, and social issues or
   elections; declaring one you do not need strips out most targeting.
4. **A/B test: off. Advantage campaign budget: off.** With one ad set the
   latter changes nothing, and you want the budget somewhere you can see it.

### Part 3 — the ad set

This is the part that decides whether the campaign works.

1. **Conversion location: Website.**
2. **(!) Performance goal: "Maximise number of landing page views."** Not
   link clicks. A link click bills when a thumb leaves the ad; a landing
   page view bills when the page actually renders. The Reddit run bought
   1,611 clicks at 1.00 pages per session — this setting is what stops you
   buying that again.
3. **Dataset:** select the one from Part 1.
4. **Budget: daily, and small.** Pick a number you can afford for two weeks
   rather than one. The account spending limit from Part 0 is the real cap.
5. **Location: tight.** A single metro, or a radius around where your
   existing users actually are — not national US. Also change the dropdown
   from the default "People living in or recently in this location" to
   **"People living in this location"**, which excludes travellers.
6. **(!) Turn off Advantage+ audience.** It is on by default. With no pixel
   history it widens to whatever is cheapest, which is precisely how 86% of
   the last run ended up in Australia and Canada. The control is usually a
   link reading "Switch to original audience options" or similar; Meta
   renames and buries it regularly, so expect to hunt for it.
7. Age 25–45, plus the interests listed under Targeting.
8. **Placements: Manual.** Facebook Feed and Instagram Feed. **Turn off
   Audience Network** — third-party apps, where accidental taps come from.
   Automatic placements are cheaper per click and worse per visitor.

### Part 4 — the ads

One ad per creative, each with its own `utm_content`.

1. Pick the Page. Format: **Single image**.
2. Upload the 4:5 (1080×1350) image.
3. Paste the primary text, headline and description from the creative set.
4. **Website URL:** the whole tagged URL, with the creative's own
   `utm_content=fb01`. There is a separate "URL parameters" field — ignore
   it and put everything in the URL, so what you see is what ships.
5. Call to action: **Learn more**.
6. Check the mobile preview. That is where effectively all of it is seen.
7. **Publish.** Review usually takes an hour or two but can take a day.
   Check back for approval; rejections are normally the image or the text,
   and Meta says which.

**Start with fb01 and fb02 only** — two ads in one ad set. Five ads split a
small budget five ways and none of them gathers enough data to mean
anything.

### Part 5 — once it is live

**(!) Do not touch it for the first three or four days.** Editing an ad
set's budget, audience or creative restarts Meta's learning phase and
discards what it has learned. The urge to adjust something on day one is
the most expensive instinct in this entire process.

Day 1, confirm only that money is moving and traffic is arriving:

    node scripts/visit-report.js --days 1

If Meta reports clicks and `VisitLog` has no `source=facebook` rows at all,
stop and fix that before spending more — it means the tagged URL is wrong
or the upload did not include `analytics.js`.

Days 4–7: read it properly, per "Reading the results" below.

### Part 6 — the upgrade, later

Once `FeedEngaged` is clearing roughly 50 a week, go to Events Manager →
**Custom conversions**, create one from the `FeedEngaged` custom event, and
switch the ad set to optimise for it.

Two things to know first:

- **The event must already have been received**, or it will not appear in
  the dropdown at all. Another reason to verify in Test Events now rather
  than later.
- **A custom conversion counts only events from the moment it is created.**
  It does not backfill, so creating it early costs nothing and creating it
  late throws away the history.

Record what actually went live — ad names, budgets, dates — in this file.

## Reading the results

Meta's numbers describe Meta. Your own `VisitLog` describes who arrived.
Check both and expect them to disagree — the gap between billed clicks and
landed sessions is itself the finding.

    node scripts/visit-report.js --days 7

For the per-creative split, group `VisitLog` by `campaign` and `content`
where `source = 'facebook'`. Note that `step:` rows carry **no** campaign —
`postVisit` is called with `withCampaign=false` for in-page steps — so
funnel events can only be tied back to a creative through `sessionId`, and
`sessionId` is both consent-gated and unstable (it has been observed
fragmenting four ways across five page views in eighteen seconds). Treat
funnel counts as a floor, not a measurement.

What to look for, in order:

- **Landed sessions vs. billed clicks.** A large shortfall means paying for
  clicks that never arrive.
- **Country split.** If anything outside the target radius appears, fix
  targeting before reading anything else.
- **Pages per session.** Every Reddit creative scored 1.00 — across 1,599
  sessions, five ever viewed a second page. Anything above 1.1 here is the
  first evidence the message is landing.
- **Join-opens.** Rare enough to be directional only.

- **`step:feed-engaged` rows.** The best of these, and new as of
  2026-12-15: it means somebody scrolled and actually read a stranger's
  rating. Count them against sessions. It is the closest first-party
  measure of whether the feed — the thing the ad sells — held anyone.

Feed engagement and pages per session are the honest early signals.
Signups will be too few to judge a creative by for some time, and waiting
for them is how the last campaign ran three weeks without a usable read.
