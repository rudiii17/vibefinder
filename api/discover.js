
'use strict';

const VERSION = '2.3.0';
const LASTFM_URL = 'https://ws.audioscrobbler.com/2.0/';
const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/';

const clean = value => String(value ?? '').trim();

const normalize = value => clean(value)
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/ł/g, 'l')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const asArray = value =>
  Array.isArray(value) ? value : value ? [value] : [];

function parseQuery(input) {
  const text = clean(input).slice(0, 500);
  const lines = text.split(/\n+/).map(clean).filter(Boolean);

  const first = lines[0] || '';
  const match = first.match(
    /^(.{2,100}?)\s+[-–—]\s+(.{2,150})$/u
  );

  if (match) {
    return {
      artist: clean(match[1]),
      track: clean(match[2]),
      description: lines.slice(1).join(' ').slice(0, 300)
    };
  }

  return {
    artist: '',
    track: '',
    description: text
  };
}

function artistName(value) {
  if (typeof value === 'string') return clean(value);
  return clean(value?.name || value?.['#text']);
}

function trackName(value) {
  return clean(value?.name || value?.title);
}

async function fetchJSON(url, options = {}, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      cache: 'no-store'
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const error = new Error(
        data?.error?.message ||
        data?.message ||
        'HTTP ' + response.status
      );
      error.status = response.status;
      throw error;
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

  const url = LASTFM_URL + '?' + new URLSearchParams({
    method,
    api_key: key,
    format: 'json',
    autocorrect: '1',
    ...params
  });

  const data = await fetchJSON(url, {}, 8000);

  if (data?.error) {
    throw Error('Last.fm: ' + (data.message || data.error));
  }

  return data;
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
        reason: 'Podobny utwór według Last.fm'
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
      artist: artistName(item),
      similarity: Number(item.match) || 0
    }))
    .filter(item => item.artist);
}

async function topTracks(artist) {
  const data = await lastfm('artist.getTopTracks', {
    artist,
    limit: '20'
  });

  return asArray(data?.toptracks?.track)
    .map((item, index) => {
      const name = trackName(item);

      return {
        artist,
        name,
        title: name,
        similarity: 0,
        source: 'lastfm_artist_top',
        score: Math.max(1, 20 - index),
        topPosition: index + 1,
        reason: 'Utwór powiązanego wykonawcy'
      };
    })
    .filter(item => item.name);
}

function uniqueTracks(items, reference) {
  const seen = new Set();
  const result = [];

  const referenceKey =
    normalize(reference.artist) + '|' +
    normalize(reference.track);

  for (const item of items) {
    const key =
      normalize(item.artist) + '|' +
      normalize(item.name);

    if (!key || key === '|' || key === referenceKey) continue;
    if (seen.has(key)) continue;

    seen.add(key);
    result.push(item);
  }

  return result;
}

function baseRank(track, mode, reference) {
  const sameArtist =
    normalize(track.artist) === normalize(reference.artist);

  let rank;

  if (track.source === 'lastfm_track') {
    rank = 100 + track.similarity * 100;
  } else {
    // Zwykłe hity podobnych wykonawców są mniej pewne.
    rank = 12 + (track.score || 0) * 0.3;
  }

  if (mode === 'underground' && !sameArtist) {
    rank += 8;
  }

  if (mode === 'deep' && track.source === 'lastfm_track') {
    rank += 5;
  }

  return rank;
}

function safeJSON(text) {
  const raw = clean(text)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// GEMINI OCENIA TYLKO UTWORY ZNALEZIONE PRZEZ LAST.FM.
// NIE TWORZY NOWYCH TYTUŁÓW.
async function rankWithGemini(reference, tracks) {
  const key = process.env.GEMINI_API_KEY;

  if (!key || !reference.description || !tracks.length) {
    return { used: false, tracks };
  }

  const model = process.env.GEMINI_MODEL ||
    'gemini-2.5-flash-lite';

  // Ograniczamy liczbę kandydatów, aby zmniejszyć
  // czas odpowiedzi i zużycie limitu API.
  const candidates = tracks.slice(0, 60);

  const list = candidates.map((track, index) => ({
    id: index,
    artist: track.artist,
    title: track.name,
    source: track.source,
    lastfmSimilarity: track.similarity
  }));

  const prompt = [
    'Jesteś systemem oceny dopasowania muzyki.',
    'Użytkownik szuka utworów podobnych do:',
    reference.artist + ' - ' + reference.track,
    '',
    'Dodatkowy opis klimatu użytkownika:',
    reference.description,
    '',
    'Oceń poniższe istniejące utwory pod kątem',
    'dopasowania do opisu i utworu referencyjnego.',
    '',
    'Ważne zasady:',
    '- Nie twórz nowych utworów.',
    '- Nie zakładaj, że słyszałeś nagrania.',
    '- Nie twierdź, że analizujesz pliki audio.',
    '- Jeśli nie znasz utworu, oceniaj ostrożnie.',
    '- Popularność wykonawcy nie oznacza podobnego klimatu.',
    '- Nie promuj automatycznie największych hitów.',
    '- Nocny, melancholijny, spokojny i energetyczny',
    '  klimat traktuj jako różne cechy.',
    '- Zwróć wyłącznie JSON.',
    '',
    'Format odpowiedzi:',
    '{"scores":[{"id":0,"fit":75}]}',
    '',
    'fit: liczba całkowita 0-100.',
    'Uwzględnij możliwie wszystkich kandydatów.',
    '',
    'Kandydaci:',
    JSON.stringify(list)
  ].join('\n');

  const url = GEMINI_URL +
    encodeURIComponent(model) +
    ':generateContent';

  const data = await fetchJSON(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key
    },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [{ text: prompt }]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 4096
      }
    })
  }, 10000);

  const output = (data?.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || '')
    .join('');

  const parsed = safeJSON(output);

  if (!Array.isArray(parsed?.scores)) {
    throw Error('Gemini zwrócił nieprawidłowy ranking.');
  }

  const scores = new Map();

  for (const item of parsed.scores) {
    const id = Number(item.id);
    const fit = Number(item.fit);

    if (
      Number.isInteger(id) &&
      id >= 0 &&
      id < candidates.length &&
      Number.isFinite(fit) &&
      fit >= 0 &&
      fit <= 100
    ) {
      scores.set(id, fit);
    }
  }

  if (!scores.size) {
    throw Error('Gemini nie ocenił żadnego utworu.');
  }

  const updated = tracks.map((track, index) => {
    if (!scores.has(index)) return track;

    const fit = scores.get(index);

    return {
      ...track,
      aiFit: fit,
      // AI ma istotny wpływ na kolejność, ale
      // nie usuwa sygnału podobieństwa Last.fm.
      rank: track.rank + (fit - 50) * 1.5
    };
  });

  return {
    used: true,
    tracks: updated
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({
      status: 'error',
      error: 'Dozwolona metoda: GET'
    });
  }

  const q = clean(req.query?.q).slice(0, 500);
  const mode = ['deep', 'underground', 'mixed'].includes(
    req.query?.mode
  ) ? req.query.mode : 'deep';

  const reference = parseQuery(q);

  if (!reference.artist || !reference.track) {
    return res.status(400).json({
      status: 'error',
      error: 'Podaj utwór w formacie Wykonawca - Tytuł.'
    });
  }

  if (!process.env.LASTFM_API_KEY) {
    return res.status(500).json({
      status: 'error',
      error: 'Nie skonfigurowano LASTFM_API_KEY.'
    });
  }

  const warnings = [];
  let tracks = [];
  let artists = [];

  const results = await Promise.allSettled([
    similarTracks(reference),
    similarArtists(reference)
  ]);

  if (results[0].status === 'fulfilled') {
    tracks = results[0].value;
  } else {
    warnings.push(
      'Last.fm — utwory: ' + results[0].reason.message
    );
  }

  if (results[1].status === 'fulfilled') {
    artists = results[1].value;
  } else {
    warnings.push(
      'Last.fm — wykonawcy: ' + results[1].reason.message
    );
  }

  // Fallback tylko przy małej liczbie propozycji.
  // Nie traktujemy top utworów jako silnego
  // dowodu podobieństwa klimatu.
  if (tracks.length < 15 && artists.length) {
    const selected = artists.slice(0, 3);

    const extra = await Promise.allSettled(
      selected.map(item => topTracks(item.artist))
    );

    for (const result of extra) {
      if (result.status === 'fulfilled') {
        tracks.push(...result.value);
      }
    }

    if (tracks.length) {
      warnings.push(
        'Część propozycji pochodzi od powiązanych wykonawców i jest mniej pewna.'
      );
    }
  }

  tracks = uniqueTracks(tracks, reference)
    .map(track => ({
      ...track,
      rank: baseRank(track, mode, reference),
      aiFit: null
    }))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 100);

  let aiUsed = false;

  if (reference.description && tracks.length) {
    if (process.env.GEMINI_API_KEY) {
      try {
        const ranked = await rankWithGemini(reference, tracks);
        tracks = ranked.tracks;
        aiUsed = ranked.used;
      } catch (error) {
        // 503, timeout i problemy JSON nie blokują wyników.
        console.warn('Gemini:', error.message);

        warnings.push(
          'Gemini niedostępne — zastosowano ranking Last.fm.'
        );
      }
    } else {
      warnings.push(
        'Brak GEMINI_API_KEY — opis klimatu nie został oceniony przez AI.'
      );
    }
  }

  tracks.sort((a, b) => b.rank - a.rank);

  return res.status(200).json({
    status: 'ok',
    version: VERSION,
    mode,
    reference,
    artists,
    tracks,
    warnings,
    sources: aiUsed ? ['lastfm', 'gemini'] : ['lastfm'],
    spotifyVerified: false,
    popularityVerified: false,
    audioSimilarityVerified: false,
    aiUsed
  });
};
