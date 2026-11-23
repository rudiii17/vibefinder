
'use strict';

const VERSION = '2.4.0';
const LASTFM_URL = 'https://ws.audioscrobbler.com/2.0/';
const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/';

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const clean = value =>
  String(value ?? '').replace(/\s+/g, ' ').trim();

const normalize = value =>
  clean(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const asArray = value =>
  Array.isArray(value) ? value : value ? [value] : [];

function parseQuery(input) {
  const text = String(input || '').slice(0, 500);
  const lines = text.split(/\n+/).map(clean).filter(Boolean);

  const first = lines[0] || '';
  const match = first.match(
    /^(.{2,100}?)\s+[-–—]\s+(.{2,150})$/
  );

  if (match) {
    return {
      artist: clean(match[1]),
      track: clean(match[2]),
      description: clean(lines.slice(1).join(' '))
    };
  }

  return {
    artist: '',
    track: '',
    description: text
  };
}

async function fetchJSON(url, options = {}, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const text = await response.text();

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw Error('Usługa zwróciła nieprawidłową odpowiedź.');
    }

    if (!response.ok) {
      throw Error(
        data.error?.message ||
        data.message ||
        'HTTP ' + response.status
      );
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function lastfm(method, params = {}) {
  const key = process.env.LASTFM_API_KEY;

  if (!key) {
    throw Error('Brak LASTFM_API_KEY w Vercel.');
  }

  const query = new URLSearchParams({
    method,
    api_key: key,
    format: 'json',
    autocorrect: '1',
    ...params
  });

  const data = await fetchJSON(
    LASTFM_URL + '?' + query.toString()
  );

  if (data.error) {
    throw Error(data.message || 'Błąd Last.fm');
  }

  return data;
}

function artistName(value) {
  if (typeof value === 'string') return clean(value);
  return clean(value?.name || value?.['#text']);
}

function trackName(value) {
  return clean(value?.name || value?.title);
}

async function similarTracks(reference) {
  const data = await lastfm('track.getSimilar', {
    artist: reference.artist,
    track: reference.track,
    limit: '100'
  });

  return asArray(data?.similartracks?.track)
    .map(item => {
      const artist = artistName(item.artist);
      const name = trackName(item);
      const similarity = Number(item.match) || 0;

      return {
        artist,
        name,
        title: name,
        similarity,
        source: 'lastfm_track',
        score: Math.round(similarity * 100),
        reason: 'Podobny utwór według Last.fm',
        aiFit: null
      };
    })
    .filter(item => item.artist && item.name);
}

async function similarArtists(reference) {
  const data = await lastfm('artist.getSimilar', {
    artist: reference.artist,
    limit: '30'
  });

  return asArray(data?.similarartists?.artist)
    .map(item => ({
      name: clean(item.name),
      similarity: Number(item.match) || 0
    }))
    .filter(item => item.name);
}

async function topTracks(artist) {
  const data = await lastfm('artist.getTopTracks', {
    artist,
    limit: '12'
  });

  return asArray(data?.toptracks?.track)
    .slice(0, 12)
    .map((item, index) => ({
      artist,
      name: trackName(item),
      title: trackName(item),
      similarity: null,
      source: 'lastfm_artist_top',
      score: Math.max(1, 12 - index),
      reason: 'Utwór powiązanego wykonawcy',
      aiFit: null
    }))
    .filter(item => item.name);
}

function uniqueTracks(tracks, reference) {
  const seen = new Set();

  const referenceKey =
    normalize(reference.artist) + '|' +
    normalize(reference.track);

  return tracks.filter(item => {
    const key =
      normalize(item.artist) + '|' +
      normalize(item.name);

    if (!item.artist || !item.name) return false;
    if (key === referenceKey || seen.has(key)) return false;

    seen.add(key);
    return true;
  });
}

function baseRank(item, mode, reference) {
  let rank = Number(item.score) || 0;

  if (item.source === 'lastfm_track') {
    rank += 105;
  } else {
    rank -= 35;
  }

  const sameArtist =
    normalize(item.artist) === normalize(reference.artist);

  if (mode === 'underground' && !sameArtist) {
    rank += 8;
  }

  if (mode !== 'all' && sameArtist) {
    rank -= 8;
  }

  return rank;
}

function parseGeminiJSON(text) {
  const raw = String(text || '').trim();

  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');

    if (start < 0 || end <= start) {
      throw Error('Gemini nie zwróciło poprawnego JSON.');
    }

    return JSON.parse(raw.slice(start, end + 1));
  }
}

async function evaluateWithGemini(reference, tracks) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    throw Error('Brak GEMINI_API_KEY.');
  }

  const candidates = tracks.slice(0, 45).map((item, index) => ({
    id: index,
    artist: item.artist,
    title: item.name
  }));

  const prompt = `
Jesteś pomocnikiem wyszukiwarki muzycznej Taster.

Utwór referencyjny:
${reference.artist} - ${reference.track}

Opis klimatu użytkownika:
${reference.description}

Oceń, które z podanych utworów mogą pasować do
opisanego klimatu muzycznego.

Zasady:
- Nie twierdź, że odsłuchałeś nagrania.
- Nie wymyślaj informacji o utworach.
- Jeśli nie znasz utworu, przyznaj mu neutralną ocenę.
- Oceniaj klimat, tempo, nastrój i styl tylko wtedy,
  gdy masz podstawy, aby je rozpoznać.
- Nie promuj utworu wyłącznie za popularność.
- Zwróć wyłącznie JSON.

Format odpowiedzi:
{
  "ratings": [
    {"id": 0, "fit": 50}
  ]
}

"fit" to liczba całkowita od 0 do 100.
Uwzględnij wszystkie identyfikatory.

Kandydaci:
${JSON.stringify(candidates)}
`;

  const url =
    GEMINI_URL +
    encodeURIComponent(GEMINI_MODEL) +
    ':generateContent';

  const data = await fetchJSON(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{ text: prompt }]
        }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json'
        }
      })
    },
    18000
  );

  const responseText = (
    data.candidates?.[0]?.content?.parts || []
  )
    .map(part => part.text || '')
    .join('');

  const parsed = parseGeminiJSON(responseText);

  if (!Array.isArray(parsed.ratings)) {
    throw Error('Gemini nie zwróciło ocen.');
  }

  const ratings = new Map();

  for (const rating of parsed.ratings) {
    const id = Number(rating.id);
    const fit = Number(rating.fit);

    if (
      Number.isInteger(id) &&
      id >= 0 &&
      id < candidates.length &&
      Number.isFinite(fit)
    ) {
      ratings.set(id, Math.max(0, Math.min(100, fit)));
    }
  }

  if (!ratings.size) {
    throw Error('Gemini nie oceniło żadnego utworu.');
  }

  return ratings;
}

function rankTracks(tracks, reference, mode) {
  return tracks
    .map(item => ({
      ...item,
      rank: baseRank(item, mode, reference)
    }))
    .sort((a, b) => b.rank - a.rank);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    return res.status(405).json({
      status: 'error',
      error: 'Dozwolona metoda: GET'
    });
  }

  const query = Array.isArray(req.query.q)
    ? req.query.q[0]
    : req.query.q;

  const modeValue = Array.isArray(req.query.mode)
    ? req.query.mode[0]
    : req.query.mode;

  const mode = ['deep', 'underground', 'mixed', 'all']
    .includes(modeValue)
    ? modeValue
    : 'deep';

  const reference = parseQuery(query);

  if (!reference.artist || !reference.track) {
    return res.status(400).json({
      status: 'error',
      error: 'Podaj utwór: Wykonawca - Tytuł.'
    });
  }

  const warnings = [];

  try {
    const [tracksResult, artistsResult] =
      await Promise.allSettled([
        similarTracks(reference),
        similarArtists(reference)
      ]);

    let tracks = [];
    let artists = [];

    if (tracksResult.status === 'fulfilled') {
      tracks = tracksResult.value;
    } else {
      warnings.push(
        'Last.fm tracks: ' + tracksResult.reason.message
      );
    }

    if (artistsResult.status === 'fulfilled') {
      artists = artistsResult.value;
    } else {
      warnings.push(
        'Last.fm artists: ' + artistsResult.reason.message
      );
    }

    // Rezerwowe propozycje tylko przy małej liczbie
    // bezpośrednio podobnych utworów.
    if (tracks.length < 10 && artists.length) {
      const extra = await Promise.allSettled(
        artists.slice(0, 2).map(item => topTracks(item.name))
      );

      for (const result of extra) {
        if (result.status === 'fulfilled') {
          tracks.push(...result.value);
        }
      }
    }

    tracks = rankTracks(
      uniqueTracks(tracks, reference),
      reference,
      mode
    );

    let aiUsed = false;

    if (reference.description && tracks.length) {
      try {
        const ratings = await evaluateWithGemini(
          reference,
          tracks
        );

        tracks = tracks.map((item, index) => {
          const fit = ratings.get(index);

          if (fit === undefined) return item;

          return {
            ...item,
            aiFit: fit,
            rank: item.rank + (fit - 50) * 1.2
          };
        });

        tracks.sort((a, b) => b.rank - a.rank);
        aiUsed = true;
      } catch (error) {
        warnings.push('Gemini: ' + error.message);
      }
    }

    return res.status(200).json({
      status: 'ok',
      version: VERSION,
      mode,
      reference,
      artists,
      tracks: tracks.slice(0, 100),
      warnings,
      sources: ['lastfm', ...(aiUsed ? ['gemini'] : [])],
      spotifyVerified: false,
      popularityVerified: false,
      audioSimilarityVerified: false,
      aiUsed
    });
  } catch (error) {
    return res.status(500).json({
      status: 'error',
      error: error.message
    });
  }
}
