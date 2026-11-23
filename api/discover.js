
const VERSION = '2.0.1';

const LASTFM_TIMEOUT = 10000;
const GEMINI_TIMEOUT = 25000;

const CACHE = new Map();
const CACHE_MS = 15 * 60 * 1000;

const clean = x =>
  String(x ?? '').replace(/\s+/g, ' ').trim();

const norm = x => clean(x)
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/ł/g, 'l')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const arr = x =>
  Array.isArray(x) ? x : x ? [x] : [];

const clamp = (x, lo, hi) =>
  Math.max(lo, Math.min(hi, x));

const artistName = x =>
  clean(
    typeof x === 'string'
      ? x
      : x?.name || x?.['#text'] || x?.artist?.name
  );

function referenceFromQuery(q) {
  const lines = String(q || '')
    .split(/\n+/)
    .map(clean)
    .filter(Boolean);

  const first = lines[0] || '';

  const match = first.match(
    /^(.{2,90}?)\s+[-–—]\s+(.{2,150})$/
  );

  if (!match) {
    return {
      artist: '',
      track: '',
      description: clean(q)
    };
  }

  return {
    artist: clean(match[1]),
    track: clean(match[2]),
    description: clean(lines.slice(1).join(' '))
  };
}

function modeOf(value) {
  const valueNorm = norm(value);

  if (['deep', 'hidden', 'gems'].includes(valueNorm)) {
    return 'deep';
  }

  if (['underground', 'indie'].includes(valueNorm)) {
    return 'underground';
  }

  return 'all';
}

async function jsonFetch(
  url,
  options = {},
  timeout = LASTFM_TIMEOUT
) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    if (!response.ok) {
      const body = await response.text();

      let message = body;

      try {
        const parsed = JSON.parse(body);
        message =
          parsed?.error?.message ||
          parsed?.message ||
          body;
      } catch {}

      throw Error(
        `HTTP ${response.status}: ${String(message).slice(0, 500)}`
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// LAST.FM

async function lastfm(method, args = {}) {
  const url = new URL(
    'https://ws.audioscrobbler.com/2.0/'
  );

  const params = {
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: 'json',
    autocorrect: '1',
    ...args
  };

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }

  const data = await jsonFetch(
    url,
    {},
    LASTFM_TIMEOUT
  );

  if (data.error) {
    throw Error(
      `Last.fm: ${data.message || data.error}`
    );
  }

  return data;
}

async function similarTracks(reference) {
  const data = await lastfm(
    'track.getSimilar',
    {
      artist: reference.artist,
      track: reference.track,
      limit: 100
    }
  );

  return arr(data?.similartracks?.track)
    .map(item => ({
      artist: artistName(item.artist),
      name: clean(item.name),
      title: clean(item.name),
      similarity: clamp(
        Number(item.match) || 0,
        0,
        1
      ),
      source: 'lastfm_track',
      reason: 'Podobny utwór według Last.fm'
    }))
    .filter(item => item.artist && item.name);
}

async function similarArtists(reference) {
  const data = await lastfm(
    'artist.getSimilar',
    {
      artist: reference.artist,
      limit: 50
    }
  );

  return arr(data?.similarartists?.artist)
    .map(item => ({
      name: clean(item.name),
      artist: clean(item.name),
      similarity: Number(item.match) || 0,
      score: Math.round(
        (Number(item.match) || 0) * 100
      ),
      source: 'lastfm_artist'
    }))
    .filter(item => item.name);
}

async function topTracks(artist) {
  const data = await lastfm(
    'artist.getTopTracks',
    {
      artist,
      limit: 15
    }
  );

  return arr(data?.toptracks?.track)
    .map((item, index) => ({
      artist,
      name: clean(item.name),
      title: clean(item.name),
      similarity: 0,
      source: 'lastfm_artist_top',
      reason: 'Utwór powiązanego wykonawcy',
      topPosition: index + 1
    }))
    .filter(item => item.name);
}

function dedupe(tracks, reference) {
  const seen = new Set();

  return tracks.filter(track => {
    const key =
      norm(track.artist) + '|' +
      norm(track.name);

    const referenceKey =
      norm(reference.artist) + '|' +
      norm(reference.track);

    if (
      !norm(track.artist) ||
      !norm(track.name) ||
      seen.has(key) ||
      key === referenceKey
    ) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

// PODSTAWOWY RANKING

function baseRank(track, mode, reference) {
  const direct =
    track.source === 'lastfm_track';

  let value = direct
    ? 120 + track.similarity * 100
    : 22 - Math.min(
        track.topPosition || 15,
        15
      ) * 0.5;

  if (mode === 'deep' && direct) {
    value += 8;
  }

  if (
    mode === 'underground' &&
    norm(track.artist) !== norm(reference.artist)
  ) {
    value += 8;
  }

  return value;
}

// GEMINI AI

function parseGeminiText(data) {
  const responseText = (
    data?.candidates?.[0]?.content?.parts || []
  )
    .map(part => part.text || '')
    .join('');

  return JSON.parse(responseText);
}

async function geminiRank(
  reference,
  mode,
  candidates
) {
  const key = process.env.GEMINI_API_KEY;

  if (!key || !candidates.length) {
    return null;
  }

  const model = clean(
    process.env.GEMINI_MODEL ||
    'gemini-3.8-flash'
  );

  const url =
    'https://generativelanguage.googleapis.com' +
    '/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent';

  const systemInstruction = `
You rank music recommendations.

You do not have access to audio.
Do not claim to have listened to songs.

Base scores on:
- Supplied Last.fm track similarity
- User's description of the desired sound
- Well-grounded musical knowledge

Unknown tracks must not be assigned
invented musical properties.

Favor directly similar tracks over
artist-top-track fallbacks.

Return JSON only, using this shape:
{
  "ratings": [
    {
      "id": 0,
      "fit": 80,
      "reason": "Krótki powód po polsku"
    }
  ]
}

Include all candidate IDs.
`;

  const payload = {
    systemInstruction: {
      parts: [
        { text: systemInstruction }
      ]
    },

    contents: [
      {
        role: 'user',
        parts: [
          {
            text: JSON.stringify({
              reference,
              mode,

              instruction:
                'Oceń prawdopodobne dopasowanie ' +
                'każdego utworu do wskazanej ' +
                'piosenki i opisu użytkownika. ' +
                'Nie wymyślaj cech dźwięku. ' +
                'Gdy nie znasz utworu, ' +
                'opieraj się głównie na Last.fm.',

              candidates: candidates.map(
                (track, id) => ({
                  id,
                  artist: track.artist,
                  track: track.name,
                  source: track.source,

                  lastfmSimilarity:
                    track.source === 'lastfm_track'
                      ? track.similarity
                      : null
                })
              )
            })
          }
        ]
      }
    ],

    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.2,
      maxOutputTokens: 2500
    }
  };

  const data = await jsonFetch(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify(payload)
    },
    GEMINI_TIMEOUT
  );

  const parsed = parseGeminiText(data);

  const list = Array.isArray(parsed)
    ? parsed
    : parsed?.ratings;

  if (!Array.isArray(list)) {
    throw Error(
      'Niepoprawny format odpowiedzi Gemini'
    );
  }

  const ratings = new Map();

  for (const row of list) {
    const id = Number(row.id);
    const fit = Number(row.fit);

    if (
      Number.isInteger(id) &&
      id >= 0 &&
      id < candidates.length &&
      Number.isFinite(fit)
    ) {
      ratings.set(id, {
        fit: clamp(fit, 0, 100),
        reason: clean(row.reason).slice(0, 160)
      });
    }
  }

  return ratings;
}

// ODPOWIEDŹ API

function output(reference, mode) {
  return {
    status: 'ok',
    version: VERSION,
    mode,
    reference,

    artist: reference.artist
      ? { name: reference.artist }
      : null,

    artists: [],
    tracks: [],
    warnings: [],

    sources: ['lastfm'],

    spotifyVerified: false,
    popularityVerified: false,
    audioSimilarityVerified: false,

    aiUsed: false
  };
}

// GŁÓWNY SILNIK TASTER 2.0.1

export default async function handler(req, res) {
  res.setHeader(
    'Cache-Control',
    'public, s-maxage=120, stale-while-revalidate=300'
  );

  if (req.method !== 'GET') {
    return res.status(405).json({
      status: 'error',
      error: 'Method not allowed'
    });
  }

  const query = String(
    req.query.q || ''
  ).trim().slice(0, 500);

  const mode = modeOf(req.query.mode);

  if (!query) {
    return res.status(400).json({
      status: 'error',
      error: 'Brak parametru q'
    });
  }

  const reference = referenceFromQuery(query);
  const result = output(reference, mode);

  if (!reference.artist || !reference.track) {
    result.warnings.push(
      'Podaj utwór w pierwszej linii: ' +
      'Wykonawca - Tytuł'
    );

    return res.status(200).json(result);
  }

  if (!process.env.LASTFM_API_KEY) {
    return res.status(503).json({
      ...result,
      status: 'error',
      error: 'Brak LASTFM_API_KEY'
    });
  }

  const cacheKey =
    mode + '|' + norm(query);

  const cached = CACHE.get(cacheKey);

  if (
    cached &&
    cached.expires > Date.now()
  ) {
    return res.status(200).json(cached.data);
  }

  const [tracksResult, artistsResult] =
    await Promise.allSettled([
      similarTracks(reference),
      similarArtists(reference)
    ]);

  const direct =
    tracksResult.status === 'fulfilled'
      ? tracksResult.value
      : [];

  result.artists =
    artistsResult.status === 'fulfilled'
      ? artistsResult.value
          .filter(
            artist =>
              norm(artist.name) !==
              norm(reference.artist)
          )
          .slice(0, 40)
      : [];

  if (tracksResult.status === 'rejected') {
    result.warnings.push(
      'Last.fm nie zwrócił podobnych utworów.'
    );
  }

  if (artistsResult.status === 'rejected') {
    result.warnings.push(
      'Nie udało się pobrać ' +
      'powiązanych wykonawców.'
    );
  }

  let candidates = [...direct];

  if (
    direct.length < 10 &&
    result.artists.length
  ) {
    const fallback =
      await Promise.allSettled(
        result.artists
          .slice(0, 3)
          .map(artist => topTracks(artist.name))
      );

    for (const item of fallback) {
      if (item.status === 'fulfilled') {
        candidates.push(...item.value);
      }
    }
  }

  candidates = dedupe(
    candidates,
    reference
  );

  const directCount = candidates.filter(
    track => track.source === 'lastfm_track'
  ).length;

  // Gemini analizuje maksymalnie 25 utworów.

  const aiCandidates =
    candidates.slice(0, 25);

  let ratings = null;

  try {
    ratings = await geminiRank(
      reference,
      mode,
      aiCandidates
    );
  } catch (error) {
    console.warn(
      'Gemini:',
      error.message
    );

    result.warnings.push(
      'Gemini niedostępne — ' +
      'zastosowano ranking Last.fm.'
    );
  }

  result.aiUsed = !!ratings?.size;

  if (result.aiUsed) {
    result.sources.push('gemini');
  }

  result.tracks = candidates
    .map((track, index) => {
      const rating = ratings?.get(index);

      const base = baseRank(
        track,
        mode,
        reference
      );

      const rank =
        base +
        (
          rating
            ? (rating.fit - 50) * 0.22
            : 0
        );

      return {
        ...track,

        score: Math.round(
          track.source === 'lastfm_track'
            ? track.similarity * 100
            : Math.max(
                0,
                25 - (track.topPosition || 0)
              )
        ),

        rank:
          Math.round(rank * 100) / 100,

        aiFit: rating?.fit ?? null,

        reason:
          rating?.reason ||
          track.reason
      };
    })
    .sort(
      (a, b) => b.rank - a.rank
    )
    .slice(0, 100);

  if (!directCount) {
    result.warnings.push(
      'Brak bezpośrednich podobieństw ' +
      'utworów. Pozostałe wyniki ' +
      'są mniej pewne.'
    );
  }

  if (!result.tracks.length) {
    result.warnings.push(
      'Nie znaleziono kandydatów.'
    );
  }

  CACHE.set(cacheKey, {
    data: result,
    expires: Date.now() + CACHE_MS
  });

  if (CACHE.size > 100) {
    CACHE.delete(
      CACHE.keys().next().value
    );
  }

  return res.status(200).json(result);
}
