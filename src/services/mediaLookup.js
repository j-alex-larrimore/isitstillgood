// src/services/mediaLookup.js — external metadata search/detail lookups.
// Shared by src/routes/admin.js (the admin UI's search-as-you-type forms)
// and scripts/bulk-import.js (the CLI importer) so both resolve titles
// against TMDB/Google Books/Open Library/IGDB identically.
const { getIgdbToken } = require('./externalRatings');
const { looksLikeBookGenreSubject } = require('../lib/mediaHelpers');

// ─── Retry wrapper ─────────────────────────────────────────────────────────
// These APIs (Google Books especially) intermittently return transient 5xx
// errors under normal use. Retry a couple of times with backoff before
// giving up, but don't retry 4xx — those won't fix themselves.
async function fetchWithRetry(url, options, retries = 3, delayMs = 800) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok || res.status < 500 || attempt === retries) return res;
    } catch (err) {
      if (attempt === retries) throw err;
    }
    await new Promise(r => setTimeout(r, delayMs * (attempt + 1)));
  }
}

// ─── Open Library genre filter ────────────────────────────────────────────────
// Open Library subjects are very noisy — they include things like
// "Protected DAISY", "In library", "Large type books", "Internet Archive Wishlist"
// alongside real genres. This filter strips non-genre entries and returns
// only clean, short, recognisable genre-like terms.
function filterOpenLibraryGenres(subjects) {
  const blocklist = [
    'in library', 'protected daisy', 'accessible book', 'internet archive',
    'large type', 'open library', 'overdrive', 'nglc', 'reading level',
    'homeschool', 'libraries', 'lending library', 'new york times',
    'bestseller', 'award', 'prize', 'banned', 'challenged', 'banned books',
    'daisy',
    'wishlist', 'favourites', 'favorites', 'to read', 'owned',
    'currently reading', 'read', 'unread',
  ];

  const filtered = subjects.filter(s => {
    if (!s || typeof s !== 'string') return false;
    const lower = s.toLowerCase();
    if (blocklist.some(b => lower.includes(b))) return false;
    if (s.length > 30) return false;
    if (/^\d/.test(s)) return false;
    if (s.includes('(') || s.includes(')')) return false;
    return true;
  });

  // Open Library's subject order is arbitrary insertion order, not
  // relevance-ranked — a real genre signal like "Juvenile fiction" can sit
  // well past position 5 behind blocklist-surviving noise ("Amistad",
  // "Homeless persons", foreign-language duplicates like "Fluch"). Sort
  // recognized-genre subjects first so the slice cap below doesn't starve
  // out genuine signal before normalizeBookGenres ever sees it.
  filtered.sort((a, b) => Number(looksLikeBookGenreSubject(b)) - Number(looksLikeBookGenreSubject(a)));

  return filtered.slice(0, 8);
}

// ─── Clean book description ──────────────────────────────────────────────────
function cleanBookDescription(raw) {
  if (!raw) return null;

  let text = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–')
    .replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”')
    .trim();

  const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);

  const marketingPatterns = [
    /bestseller/i,
    /new york times/i,
    /wall street journal/i,
    /named.*best/i,
    /one of.*favorite/i,
    /from the.*(?:bestselling )?author of/i,
    /^["“]/,
    /^—/,
    /•.*•/,
  ];

  let descStart = 0;
  for (let i = 0; i < paragraphs.length; i++) {
    if (!marketingPatterns.some(p => p.test(paragraphs[i]))) { descStart = i; break; }
    descStart = i + 1;
  }

  const cleaned = paragraphs.slice(descStart).join('\n\n') || text;
  return cleaned.slice(0, 3000).trim();
}

// ─── TMDB — movies and TV shows ───────────────────────────────────────────────
async function searchTmdb(q, type = 'movie', year, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const endpoint = type === 'tv' ? 'tv' : 'movie';
  const yearParam = year ? `&${type === 'tv' ? 'first_air_date_year' : 'year'}=${year}` : '';
  const res = await fetchWithRetry(
    `https://api.themoviedb.org/3/search/${endpoint}?query=${encodeURIComponent(q)}&include_adult=false${yearParam}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error('TMDB search failed');
  const data = await res.json();
  return (data.results || []).slice(0, 15).map(item => ({
    tmdbId:      String(item.id),
    title:       item.title || item.name,
    releaseYear: (item.release_date || item.first_air_date || '').split('-')[0],
    overview:    item.overview,
    posterUrl:   item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
    rating:      item.vote_average,
  }));
}

async function getTmdbDetail(id, type = 'movie', token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const endpoint = type === 'tv' ? 'tv' : 'movie';
  const res = await fetchWithRetry(
    `https://api.themoviedb.org/3/${endpoint}/${id}?append_to_response=credits`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error('TMDB detail fetch failed');
  const data = await res.json();

  const directors = (data.credits?.crew || []).filter(p => p.job === 'Director').map(p => p.name);
  const cast = (data.credits?.cast || []).slice(0, 20).map(p => p.name);
  const creators = (data.created_by || []).map(p => p.name);

  return {
    tmdbId:      String(data.id),
    title:       data.title || data.name,
    releaseYear: (data.release_date || data.first_air_date || '').split('-')[0],
    description: data.overview,
    imageUrl:    data.poster_path ? `https://image.tmdb.org/t/p/w500${data.poster_path}` : null,
    genres:      (data.genres || []).map(g => g.name),
    directors:   directors.length ? directors : creators,
    cast,
    seasons:     data.number_of_seasons || null,
    tmdbRating:  data.vote_average || null,
    runtime:     data.runtime || null, // movies only — used by sync-new-releases.js to filter out specials/shorts
    networks:            (data.networks || []).map(n => n.name), // TV only — the show's originating platform, not just where it's licensed to stream
    productionCompanies: (data.production_companies || []).map(c => c.name), // movies only
  };
}

// Real (non-special) season numbers currently on TMDB for a show — used by
// scripts/sync-new-seasons.js to detect seasons that exist on TMDB but not
// yet as a MediaItem row. Season 0 (specials) is excluded; this site doesn't
// model specials as their own reviewable season.
async function getTvSeasonNumbers(id, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/tv/${id}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error('TMDB TV detail fetch failed');
  const data = await res.json();
  return {
    seasonNumbers: (data.seasons || []).filter(s => s.season_number > 0).map(s => s.season_number),
    totalSeasons: data.number_of_seasons || 0,
  };
}

// A single season's cast — used by every script that creates TV season rows
// (scripts/import-tv-show-with-seasons.js, import-missing-tv.js,
// sync-new-tv.js, sync-new-seasons.js). Season "cast" on this site means
// guest stars only (main-cast members are filtered out by the caller before
// storing) — see the excludedCast field comment in prisma/schema.prisma.
async function getTvSeasonCast(id, seasonNumber, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/tv/${id}/season/${seasonNumber}?append_to_response=credits`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return {
    releaseYear: (data.air_date || '').split('-')[0] || null,
    cast: (data.credits?.cast || []).slice(0, 20).map(c => c.name),
    // The season's own poster and synopsis arrive in this same response and
    // used to be dropped on the floor, which is why 20,542 of 25,410 season
    // rows (80.8%) had no image and showed the placeholder on their page.
    // Every caller that creates a season row now stores these; a season
    // with no poster of its own falls back to the parent show's, which is
    // what scripts/backfill-tv-seasons.js has always done.
    imageUrl: data.poster_path ? `https://image.tmdb.org/t/p/w500${data.poster_path}` : null,
    description: data.overview || null,
  };
}

// TMDB per-show keyword data — used by the setting-genre heuristic
// (Schools/Police/Legal/Courtroom/Medical) in apply-setting-genres-tv.js,
// import-missing-tv.js, and sync-new-tv.js/sync-new-seasons.js.
async function getTvKeywords(id, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/tv/${id}/keywords`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.results || []).map(k => k.name.toLowerCase());
}

// Movie keywords — same idea as getTvKeywords, but TMDB's movie endpoint
// uses a `keywords` field in the response, not `results` (a real,
// confirmed difference between the /tv and /movie keyword endpoints, not a
// typo — don't "fix" this to match the TV version).
async function getMovieKeywords(id, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/movie/${id}/keywords`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.keywords || []).map(k => k.name.toLowerCase());
}

// Per-title watch-provider availability (subscription/rent/buy, by region) —
// used by scripts/sync-streaming-providers.js. Data is sourced from
// JustWatch via TMDB's partnership; TMDB's terms require attributing
// JustWatch as the source wherever this is displayed (see item.html) or
// they can revoke API access — do not drop that attribution.
// Returns null ONLY when the fetch itself failed (unknown state — caller
// should leave any existing data alone). A successful fetch always returns
// a real object, even an all-empty one when TMDB has no results.<region>
// entry at all — that's a genuine, known answer ("not available here"),
// not a fetch failure, and callers should write it so the frontend can
// tell "checked, unavailable" apart from "never checked" (see item.html).
async function getWatchProviders(id, mediaKind = 'movie', region = 'US', token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/${mediaKind}/${id}/watch/providers`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const data = await res.json();
  const regionData = data.results?.[region] || {};
  const mapProviders = list => (list || []).map(p => ({ id: p.provider_id, name: p.provider_name, logoPath: p.logo_path }));
  return {
    link: regionData.link || null,
    flatrate: mapProviders(regionData.flatrate),
    rent: mapProviders(regionData.rent),
    buy: mapProviders(regionData.buy),
  };
}

// Every requested country from the SAME response.
//
// TMDB returns data.results keyed by country — the whole world arrives in one
// call, and getWatchProviders above throws all but one away. That was fine
// while every visitor was American; it is why the catalogue held US-only
// availability. Fetching four countries therefore costs exactly what fetching
// one did: no extra calls, no extra quota, no slower sweep.
async function getWatchProvidersByRegion(id, mediaKind = 'movie', regions = ['US'], token = process.env.TMDB_READ_ACCESS_TOKEN) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const res = await fetchWithRetry(`https://api.themoviedb.org/3/${mediaKind}/${id}/watch/providers`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const data = await res.json();
  const mapProviders = list => (list || []).map(p => ({ id: p.provider_id, name: p.provider_name, logoPath: p.logo_path }));

  // Every requested country gets an entry, empty or not.
  //
  // Skipping the ones TMDB has nothing for seemed tidier and was wrong: an
  // item with no US availability then had no US key, and the page fell
  // through to "we have never checked" and rendered nothing — losing the
  // "not available to stream, rent or buy in the US" answer, which is a real
  // answer and often the one someone is looking for. Whether the item was
  // checked at all is what streamingUpdatedAt records; it is not this
  // function's job to encode it by omission.
  const out = {};
  for (const region of regions) {
    const r = data.results?.[region] || {};
    out[region] = {
      link: r.link || null,
      flatrate: mapProviders(r.flatrate),
      rent: mapProviders(r.rent),
      buy: mapProviders(r.buy),
    };
  }
  return out;
}

// ─── Google Books ──────────────────────────────────────────────────────────────
async function searchGoogleBooks(q, author, year, apiKey = process.env.GOOGLE_BOOKS_API_KEY, langRestrict = null) {
  if (!apiKey) throw new Error('GOOGLE_BOOKS_API_KEY not configured');
  let query = `intitle:${q}`;
  if (author) query += `+inauthor:${author}`;

  // year is deliberately not applied as a query filter here — same
  // reasoning as searchOpenLibrary below: book publication years are
  // unreliable for filtering, only for ranking. (This used to append
  // `&publishedDate:${year}` as a bare top-level param, which Google's API
  // silently ignored since it's missing `=` and isn't valid query syntax
  // anyway — dead code, not an active bug, but confusing to leave in.)
  // pickBestMatch() handles year-based ranking among returned candidates.
  let url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=20&printType=books&key=${apiKey}`;
  if (langRestrict) url += `&langRestrict=${encodeURIComponent(langRestrict)}`;

  const res = await fetchWithRetry(url);
  // Fail soft (empty results) rather than throwing — a Google Books outage
  // or exhausted daily quota (confirmed live: 429 rateLimitExceeded) should
  // fall through to the Open Library fallback in bulk-import.js's
  // lookupBook(), not kill the whole row before that fallback ever runs.
  if (!res.ok) return [];
  const data = await res.json();

  const results = (data.items || []).slice(0, 15).map(item => {
    const info = item.volumeInfo || {};
    return {
      googleBooksId: item.id,
      title:         info.title || '',
      authors:       info.authors || [],
      releaseYear:   info.publishedDate ? parseInt(info.publishedDate) : null,
      description:   cleanBookDescription(info.description),
      imageUrl:      info.imageLinks?.thumbnail?.replace('http://', 'https://').replace('zoom=1', 'zoom=3') || null,
      genres:        (info.categories || []).slice(0, 5),
      pageCount:     info.pageCount || null,
      isbn:          (info.industryIdentifiers || []).find(i => i.type === 'ISBN_13')?.identifier || null,
    };
  });

  return results.filter(r => r.title);
}

// ISBN lookup — used by sync-new-books.js instead of the fuzzy title/author
// search above, since the NYT Bestsellers API gives an exact ISBN-13 per
// book. An exact ISBN match sidesteps the wrong-edition/study-guide
// mismatches that scoreBookCandidate/normalizeTitleForMatch in
// bulk-import.js exist to work around — there's no ambiguity to resolve.
async function searchGoogleBooksByIsbn(isbn, apiKey = process.env.GOOGLE_BOOKS_API_KEY) {
  if (!apiKey) throw new Error('GOOGLE_BOOKS_API_KEY not configured');
  if (!isbn) return null;
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`isbn:${isbn}`)}&key=${apiKey}`;
  const res = await fetchWithRetry(url);
  // Fail soft (null) rather than throwing — sync-new-books.js already
  // treats a null return as "no match, skip" rather than a hard failure;
  // an outage/quota error should be categorized the same way, not crash the row.
  if (!res.ok) return null;
  const data = await res.json();
  const item = (data.items || [])[0];
  if (!item) return null;
  const info = item.volumeInfo || {};
  return {
    googleBooksId: item.id,
    title:         info.title || '',
    authors:       info.authors || [],
    releaseYear:   info.publishedDate ? parseInt(info.publishedDate) : null,
    description:   cleanBookDescription(info.description),
    imageUrl:      info.imageLinks?.thumbnail?.replace('http://', 'https://').replace('zoom=1', 'zoom=3') || null,
    genres:        (info.categories || []).slice(0, 5),
    pageCount:     info.pageCount || null,
    isbn,
  };
}

// ─── NYT Books API ─────────────────────────────────────────────────────────
// Current-week bestseller lists — used by sync-new-books.js for ongoing new
// release sync (unlike Google Books, this is a real, purpose-built "what's
// current" endpoint — see that script's header comment for why Google
// Books' own date/recency filtering was abandoned as unreliable).
// Requires a free key from developer.nytimes.com (Books API product).
async function getNytBestsellerList(listName, apiKey = process.env.NYT_API_KEY) {
  if (!apiKey) throw new Error('NYT_API_KEY not configured');
  const url = `https://api.nytimes.com/svc/books/v3/lists/current/${listName}.json?api-key=${apiKey}`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`NYT bestseller list fetch failed for "${listName}" (${res.status})`);
  const data = await res.json();
  const books = data.results?.books || [];
  return books.map(b => ({
    title:      b.title,
    author:     b.author,
    isbn13:     b.primary_isbn13 || null,
    publisher:  b.publisher || null,
    rank:       b.rank,
  }));
}

async function getGoogleBooksDetail(id, apiKey = process.env.GOOGLE_BOOKS_API_KEY) {
  if (!apiKey) throw new Error('GOOGLE_BOOKS_API_KEY not configured');
  const res = await fetchWithRetry(`https://www.googleapis.com/books/v1/volumes/${id}?key=${apiKey}`);
  if (!res.ok) throw new Error('Google Books fetch failed');
  const item = await res.json();
  const info = item.volumeInfo || {};

  const genres = (info.categories || [])
    .flatMap(c => c.split('/').map(s => s.trim()))
    .filter(g => g && g.length < 30)
    .slice(0, 5);

  return {
    googleBooksId: item.id,
    title:         info.title,
    authors:       info.authors || [],
    releaseYear:   info.publishedDate ? parseInt(info.publishedDate) : null,
    description:   cleanBookDescription(info.description),
    imageUrl:      info.imageLinks?.thumbnail?.replace('http://', 'https://').replace('zoom=1', 'zoom=3') || null,
    genres,
    isbn:          (info.industryIdentifiers || []).find(i => i.type === 'ISBN_13')?.identifier || null,
  };
}

// ─── Open Library — book fallback when Google Books has no key/results ────────
async function searchOpenLibrary(q, year, author) {
  let searchUrl = `https://openlibrary.org/search.json?title=${encodeURIComponent(q)}&limit=20&fields=key,title,author_name,first_publish_year,cover_i,subject`;
  if (author) searchUrl += `&author=${encodeURIComponent(author)}`;
  // Deliberately NOT filtering by first_publish_year at the API level —
  // confirmed live that this returns zero results for well-catalogued
  // classics (Macbeth: 432 hits with no year filter, 0 hits with
  // &first_publish_year=1606, even though hundreds of editions exist).
  // Open Library's indexed "first publish year" frequently doesn't match
  // the historically correct year for older/public-domain works. year is
  // still used downstream by pickBestMatch() to rank candidates, just not
  // to pre-filter them away from the API.
  const res = await fetchWithRetry(searchUrl);
  if (!res.ok) throw new Error('Open Library search failed');
  const data = await res.json();

  return (data.docs || []).slice(0, 15).map(item => ({
    openLibraryId: item.key?.replace('/works/', ''),
    title:         item.title,
    authors:       item.author_name || [],
    releaseYear:   item.first_publish_year || null,
    imageUrl:      item.cover_i ? `https://covers.openlibrary.org/b/id/${item.cover_i}-L.jpg` : null,
    genres:        filterOpenLibraryGenres(item.subject || []),
  }));
}

async function getOpenLibraryDetail(id, year) {
  const [workRes, editionsRes] = await Promise.all([
    fetchWithRetry(`https://openlibrary.org/works/${id}.json`),
    fetchWithRetry(`https://openlibrary.org/works/${id}/editions.json?limit=10`),
  ]);
  if (!workRes.ok) throw new Error('Open Library fetch failed');
  const data     = await workRes.json();
  const editions = editionsRes.ok ? await editionsRes.json() : null;

  const authorIds = (data.authors || []).map(a => a.author?.key).filter(Boolean);
  const authorNames = await Promise.all(
    authorIds.slice(0, 3).map(async key => {
      try {
        const r = await fetch(`https://openlibrary.org${key}.json`);
        const d = await r.json();
        return d.name || null;
      } catch { return null; }
    })
  );

  const description = typeof data.description === 'string'
    ? data.description
    : data.description?.value || '';

  let coverId = data.covers?.[0] || null;
  if (!coverId && editions?.entries?.length) {
    for (const edition of editions.entries) {
      if (edition.covers?.[0]) { coverId = edition.covers[0]; break; }
    }
  }

  let releaseYear = year ? parseInt(year) : null;
  if (!releaseYear && data.first_publish_date) {
    const match = String(data.first_publish_date).match(/\d{4}/);
    if (match) releaseYear = parseInt(match[0]);
  }
  if (!releaseYear && editions?.entries?.length) {
    const years = editions.entries
      .map(e => {
        const m = String(e.publish_date || '').match(/\d{4}/);
        return m ? parseInt(m[0]) : null;
      })
      .filter(y => y && y > 1000 && y < 2100);
    if (years.length) releaseYear = Math.min(...years);
  }

  return {
    openLibraryId: id,
    title:         data.title,
    // Unlike the Google Books path, Open Library descriptions were never run
    // through cleanBookDescription() — they went straight from the raw API
    // field (often containing literal HTML like <p>/<a href> tags, since
    // Open Library descriptions are user-contributed wiki-style text) into
    // the DB. Fixed here; existing rows need a separate backfill.
    description:   cleanBookDescription(description),
    authors:       authorNames.filter(Boolean),
    releaseYear,
    imageUrl:      coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : null,
    genres:        filterOpenLibraryGenres(data.subjects || []),
  };
}

// ─── IGDB — video games ─────────────────────────────────────────────────────
async function searchIgdb(q, year, clientId = process.env.IGDB_CLIENT_ID, clientSecret = process.env.IGDB_CLIENT_SECRET) {
  if (!clientId || !clientSecret) throw new Error('IGDB_CLIENT_ID and IGDB_CLIENT_SECRET not configured');
  const token = await getIgdbToken();
  if (!token) throw new Error('IGDB auth failed');

  const res = await fetchWithRetry('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: {
      'Client-ID':     clientId,
      Authorization:   `Bearer ${token}`,
      'Content-Type':  'text/plain',
    },
    body: `search "${q}"; fields name,cover.url,first_release_date,genres.name,involved_companies.company.name,summary,rating; limit 15;`,
  });
  if (!res.ok) throw new Error('IGDB search failed');
  let games = await res.json();

  if (year) {
    const filterYear = parseInt(year);
    games = games.filter(g => {
      if (!g.first_release_date) return false;
      return new Date(g.first_release_date * 1000).getFullYear() === filterYear;
    });
  }

  return games.map(game => ({
    igdbId:      String(game.id),
    title:       game.name,
    releaseYear: game.first_release_date ? new Date(game.first_release_date * 1000).getFullYear() : null,
    description: game.summary || null,
    imageUrl:    game.cover?.url ? 'https:' + game.cover.url.replace('t_thumb', 't_cover_big') : null,
    genres:      (game.genres || []).map(g => g.name),
    developers:  (game.involved_companies || []).map(c => c.company?.name).filter(Boolean),
    rating:      game.rating ? Math.round(game.rating) : null,
  }));
}

function mapIgdbGame(game) {
  return {
    igdbId:      String(game.id),
    title:       game.name,
    releaseYear: game.first_release_date ? new Date(game.first_release_date * 1000).getFullYear() : null,
    description: game.summary || null,
    imageUrl:    game.cover?.url ? 'https:' + game.cover.url.replace('t_thumb', 't_cover_big') : null,
    genres:      (game.genres || []).map(g => g.name),
    developers:  (game.involved_companies || []).map(c => c.company?.name).filter(Boolean),
    rating:      game.rating ? Math.round(game.rating) : null,
  };
}

// Discover games by release-date window + popularity filter, without a
// title to search for — used by the historical backfill and
// scripts/sync-new-games.js. IGDB gives full game details in one call
// (unlike TMDB's separate discover+detail split), so results are ready to
// insert directly.
//
// IMPORTANT: the filter field is `game_type` (main game = 0) in IGDB v4 —
// NOT `category`, which is the v3 field name and silently returns zero
// results if used (confirmed empirically; don't trust remembered IGDB
// field names without testing, same lesson as the TMDB network-ID saga).
//
// ratingCountFloor filters on accumulated post-release ratings — useless
// for not-yet-released games, which is what hypesFloor is for instead
// (IGDB's pre-release anticipation metric). Pass whichever fits the query.
async function discoverNewGames({ sinceDate, untilDate, ratingCountFloor, hypesFloor, token }) {
  const clientId = process.env.IGDB_CLIENT_ID;
  if (!token) token = await getIgdbToken();
  if (!token) throw new Error('IGDB auth failed (check IGDB_CLIENT_ID/IGDB_CLIENT_SECRET)');
  const since = Math.floor(new Date(sinceDate).getTime() / 1000);
  const until = Math.floor(new Date(untilDate).getTime() / 1000);

  // >= not >, so a floor of 5 means "five is enough". The exclusive form had
  // a real cost: Worshippers of Cthulhu sat at exactly hypes 5 against a
  // floor of 5 and was skipped, which is why it had to be added by hand.
  const filters = [`first_release_date >= ${since}`, `first_release_date <= ${until}`, 'game_type = 0'];
  if (ratingCountFloor != null) filters.push(`rating_count >= ${ratingCountFloor}`);
  if (hypesFloor != null) filters.push(`hypes >= ${hypesFloor}`);

  const results = [];
  let offset = 0;
  const pageSize = 500; // IGDB's max per request
  while (true) {
    const body = `fields name,cover.url,first_release_date,genres.name,involved_companies.company.name,summary,rating,rating_count,hypes; where ${filters.join(' & ')}; sort rating_count desc; limit ${pageSize}; offset ${offset};`;
    const res = await fetchWithRetry('https://api.igdb.com/v4/games', {
      method: 'POST',
      headers: { 'Client-ID': clientId, Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body,
    });
    if (!res.ok) throw new Error('IGDB discover failed');
    const games = await res.json();
    results.push(...games.map(mapIgdbGame));
    if (games.length < pageSize) break;
    offset += pageSize;
    if (offset > 20000) break; // sanity cap
  }
  return results;
}

// ─── TMDB discovery — used by scripts/sync-new-releases.js ────────────────
// Unlike searchTmdb (title lookup for a known movie), this finds NEW movies
// matching filters (release window + major studio/streamer) without a title
// to search for. Resolves human-readable provider/company names to TMDB's
// numeric IDs at call time rather than hardcoding IDs, since those aren't
// documented anywhere stable enough to trust from memory.
async function resolveWatchProviderIds(names, region = 'US', mediaKind = 'movie', token = process.env.TMDB_READ_ACCESS_TOKEN) {
  const res = await fetchWithRetry(
    `https://api.themoviedb.org/3/watch/providers/${mediaKind}?watch_region=${region}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error('TMDB watch-provider list fetch failed');
  const data = await res.json();
  const lowerNames = names.map(n => n.toLowerCase());
  return (data.results || [])
    .filter(p => lowerNames.includes(p.provider_name.toLowerCase()))
    .map(p => p.provider_id);
}

// Resolves TV genre names (e.g. "News", "Talk") to TMDB's numeric genre IDs
// at call time — same reasoning as the provider/company resolvers above,
// don't trust hardcoded genre IDs from memory.
async function resolveTvGenreIds(names, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  const res = await fetchWithRetry('https://api.themoviedb.org/3/genre/tv/list', { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error('TMDB TV genre list fetch failed');
  const data = await res.json();
  const lowerNames = names.map(n => n.toLowerCase());
  return (data.genres || []).filter(g => lowerNames.includes(g.name.toLowerCase())).map(g => g.id);
}

async function resolveCompanyIds(names, token = process.env.TMDB_READ_ACCESS_TOKEN) {
  const ids = [];
  for (const name of names) {
    const res = await fetchWithRetry(
      `https://api.themoviedb.org/3/search/company?query=${encodeURIComponent(name)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) continue;
    const data = await res.json();
    // exact (case-insensitive) name match only — avoid pulling in unrelated
    // companies that merely contain the search term
    const exact = (data.results || []).find(c => c.name.toLowerCase() === name.toLowerCase());
    if (exact) ids.push(exact.id);
  }
  return ids;
}

// Discover movies released in [sinceDate, untilDate] (YYYY-MM-DD) from the
// given studios (with_companies, OR'd) or now available on the given
// streaming services (with_watch_providers, OR'd). Two separate discover
// calls combined, since a brand-new theatrical release often has no watch
// provider listed yet, and a streaming original has no notable "studio".
async function discoverNewMovies({ sinceDate, untilDate, studioNames = [], providerNames = [], region = 'US', token = process.env.TMDB_READ_ACCESS_TOKEN }) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const results = new Map(); // tmdbId -> result, dedupes across both queries

  async function runDiscover(extraParams) {
    let page = 1, totalPages = 1;
    do {
      const url = `https://api.themoviedb.org/3/discover/movie?primary_release_date.gte=${sinceDate}&primary_release_date.lte=${untilDate}&region=${region}&page=${page}&${extraParams}`;
      const res = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error('TMDB discover failed');
      const data = await res.json();
      totalPages = data.total_pages || 1;
      for (const item of data.results || []) {
        results.set(String(item.id), {
          tmdbId: String(item.id),
          title: item.title,
          releaseYear: (item.release_date || '').split('-')[0],
        });
      }
      page++;
    } while (page <= totalPages && page <= 25); // sane upper bound
  }

  if (studioNames.length) {
    const companyIds = await resolveCompanyIds(studioNames, token);
    if (companyIds.length) await runDiscover(`with_companies=${companyIds.join('|')}`);
  }
  if (providerNames.length) {
    const providerIds = await resolveWatchProviderIds(providerNames, region, 'movie', token);
    if (providerIds.length) await runDiscover(`with_watch_providers=${providerIds.join('|')}&watch_region=${region}`);
  }

  return [...results.values()];
}

// Discover TV shows first aired in [sinceDate, untilDate] from the given
// networks (with_networks — IDs must be pre-resolved, TMDB has no reliable
// name-to-ID search for networks, unlike movie companies) or streaming
// services (with_watch_providers). Excludes News/Talk genres by default.
async function discoverNewTvShows({ sinceDate, untilDate, networkIds = [], providerNames = [], region = 'US', excludeGenreNames = ['News', 'Talk', 'Reality'], token = process.env.TMDB_READ_ACCESS_TOKEN }) {
  if (!token) throw new Error('TMDB_READ_ACCESS_TOKEN not configured');
  const results = new Map();
  const excludeIds = excludeGenreNames.length ? await resolveTvGenreIds(excludeGenreNames, token) : [];
  const withoutGenres = excludeIds.length ? `&without_genres=${excludeIds.join(',')}` : '';

  async function runDiscover(extraParams) {
    let page = 1, totalPages = 1;
    do {
      const url = `https://api.themoviedb.org/3/discover/tv?first_air_date.gte=${sinceDate}&first_air_date.lte=${untilDate}&page=${page}${withoutGenres}&${extraParams}`;
      const res = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error('TMDB TV discover failed');
      const data = await res.json();
      totalPages = data.total_pages || 1;
      for (const item of data.results || []) {
        results.set(String(item.id), {
          tmdbId: String(item.id),
          title: item.name,
          releaseYear: (item.first_air_date || '').split('-')[0],
        });
      }
      page++;
    } while (page <= totalPages && page <= 25);
  }

  if (networkIds.length) await runDiscover(`with_networks=${networkIds.join('|')}`);
  if (providerNames.length) {
    const providerIds = await resolveWatchProviderIds(providerNames, region, 'tv', token);
    if (providerIds.length) await runDiscover(`with_watch_providers=${providerIds.join('|')}&watch_region=${region}`);
  }

  return [...results.values()];
}

module.exports = {
  filterOpenLibraryGenres,
  cleanBookDescription,
  searchTmdb,
  getTmdbDetail,
  searchGoogleBooks,
  searchGoogleBooksByIsbn,
  getGoogleBooksDetail,
  getNytBestsellerList,
  searchOpenLibrary,
  getOpenLibraryDetail,
  searchIgdb,
  discoverNewGames,
  discoverNewMovies,
  discoverNewTvShows,
  resolveTvGenreIds,
  getTvSeasonNumbers,
  getTvSeasonCast,
  getTvKeywords,
  getMovieKeywords,
  getWatchProviders,
  getWatchProvidersByRegion,
};
