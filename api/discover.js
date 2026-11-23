
const LASTFM = 'https://ws.audioscrobbler.com/2.0/';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const norm = x => String(x || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const key = x => norm(x.artist) + '|' + norm(x.name);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function json(url, options = {}, ms = 16000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);

  try {
    const r = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await r.json().catch(() => ({}));

    if (!r.ok) {
      const e = new Error(
        data.error?.message ||
        data.message ||
        `HTTP ${r.status}`
      );
      e.status = r.status;
      throw e;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function lastfm(method, params) {
  const p = new URLSearchParams({
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: 'json',
    ...params
  });

  return json(LASTFM + '?' + p, {}, 13000);
}

function parse(q) {
  const lines = String(q || '').slice(0, 600).split(/\n/);
  const m = lines.shift().trim()
    .match(/^(.+?)\s+[-–—]\s+(.+)$/);

  if (!m) return null;

  return {
    artist: m[1].trim(),
    title: m[2].trim(),
    description: lines.join(' ').trim()
  };
}

function extract(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {}

  const a = cleaned.indexOf('{');
  const b = cleaned.lastIndexOf('}');

  if (a >= 0 && b > a) {
    return JSON.parse(cleaned.slice(a, b + 1));
  }

  throw Error('Niepoprawny JSON Gemini');
}

async function askGemini(prompt, maxTokens = 4096) {
  if (!process.env.GEMINI_API_KEY) {
    throw Error('Brak GEMINI_API_KEY');
  }

  const models = [
    model,
    ...String(process.env.GEMINI_FALLBACK_MODEL || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
  ].filter((x, i, a) => a.indexOf(x) === i);

  let last;

  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await json(
          GEMINI + encodeURIComponent(m) + ':generateContent',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': process.env.GEMINI_API_KEY
            },
            body: JSON.stringify({
              contents: [{
                parts: [{ text: prompt }]
              }],
              generationConfig: {
                responseMimeType: 'application/json',
                temperature: .35,
                maxOutputTokens: maxTokens
              }
            })
          },
          16000
        );

        const text = data.candidates?.[0]?.content?.parts
          ?.map(p => p.text || '').join('');

        if (!text) {
          throw Error('Gemini nie zwróciło treści');
        }

        return extract(text);
      } catch (e) {
        last = e;

        if (
          ![429, 500, 503].includes(e.status) ||
          attempt === 1
        ) break;

        await sleep(800);
      }
    }
  }

  throw last || Error('Gemini niedostępne');
}

function toTrack(x, source, score = 0) {
  const artist = String(
    x.artist?.name || x.artist || ''
  ).trim();

  const name = String(
    x.name || x.title || ''
  ).trim();

  if (
    !artist ||
    !name ||
    artist.length > 100 ||
    name.length > 160
  ) return null;

  return {
    artist,
    name,
    source,
    score: Number(score) || 0
  };
}

async function getLastfm(ref, warnings) {
  if (!process.env.LASTFM_API_KEY) {
    warnings.push('Brak LASTFM_API_KEY');
    return [];
  }

  const calls = [
    lastfm('track.getSimilar', {
      artist: ref.artist,
      track: ref.title,
      limit: '100',
      autocorrect: '1'
    }),
    lastfm('artist.getSimilar', {
      artist: ref.artist,
      limit: '25',
      autocorrect: '1'
    })
  ];

  const [tracks, artists] = await Promise.allSettled(calls);
  const result = [];

  if (tracks.status === 'fulfilled') {
    for (const x of tracks.value.similartracks?.track || []) {
      const t = toTrack(
        x,
        'lastfm',
        Math.round((Number(x.match) || 0) * 100)
      );

      if (t) result.push(t);
    }
  } else {
    warnings.push('Last.fm: ' + tracks.reason.message);
  }

  if (artists.status === 'fulfilled') {
    const names = (
      artists.value.similarartists?.artist || []
    ).slice(0, 6);

    const top = await Promise.allSettled(
      names.map(a => lastfm('artist.getTopTracks', {
        artist: a.name,
        limit: '8',
        autocorrect: '1'
      }))
    );

    for (const response of top) {
      if (response.status !== 'fulfilled') continue;

      for (
        const x of response.value.toptracks?.track || []
      ) {
        const t = toTrack(
          x,
          'lastfm',
          Math.min(
            70,
            25 + Math.log10(
              1 + Number(x.playcount || 0)
            ) * 6
          )
        );

        if (t) result.push(t);
      }
    }
  }

  return result;
}

async function getGemini(ref, mode, warnings) {
  const prompt = `Jesteś ekspertem od odkrywania muzyki.
ZNAJDŹ SAMODZIELNIE 30-45 PRAWDZIWYCH, istniejących utworów.
NIE otrzymujesz listy Last.fm.

Utwór odniesienia: ${ref.artist} - ${ref.title}.
Opis brzmienia od użytkownika:
${ref.description || '(brak dodatkowego opisu)'}.

Tryb: ${mode}.
deep = mniej oczywiste utwory;
underground = mniej znani wykonawcy;
mixed = szeroki wybór.

Priorytet: brzmienie, atmosfera, produkcja,
wokal, energia i instrumenty;
NIE tylko gatunek lub znajomość wykonawców.

Unikaj oczywistych hitów i nadmiaru jednego artysty.
Nie wymyślaj utworów.

Zwróć WYŁĄCZNIE JSON:
{"tracks":[{"artist":"...","name":"..."}]}.`;

  try {
    const data = await askGemini(prompt, 6000);

    return (
      Array.isArray(data.tracks) ? data.tracks : []
    )
      .map(x => toTrack(x, 'gemini'))
      .filter(Boolean)
      .slice(0, 50);
  } catch (e) {
    warnings.push(
      'Gemini wyszukiwanie: ' + e.message
    );
    return [];
  }
}

async function verifyGemini(tracks) {
  tracks = tracks.slice(0, 16);

  // Sprawdzamy kandydatów AI bez Spotify API.
  const output = [];
  let index = 0;

  async function worker() {
    while (index < tracks.length) {
      const t = tracks[index++];

      try {
        const p = new URLSearchParams({
          term: t.artist + ' ' + t.name,
          media: 'music',
          entity: 'song',
          limit: '20',
          country: 'US'
        });

        const data = await json(
          'https://itunes.apple.com/search?' + p,
          {},
          4500
        );

        const match = (data.results || []).find(
          x =>
            norm(x.artistName) === norm(t.artist) &&
            norm(x.trackName) === norm(t.name)
        );

        if (match) {
          output.push({
            ...t,
            album: {
              name: match.collectionName || '',
              artist: match.artistName,
              artwork: match.artworkUrl100 || '',
              url: match.collectionViewUrl || ''
            },
            appleTrackId: match.trackId
          });
        }
      } catch {
        // Brak potwierdzenia = nie publikujemy.
      }
    }
  }

  await Promise.all(
    Array.from({ length: 4 }, worker)
  );

  return output;
}

async function evaluate(ref, tracks, warnings) {
  const sample = tracks.slice(0, 85);

  const prompt = `Oceń dopasowanie klimatu utworów
do wzorca, NIE popularność ani sam gatunek.

Wzorzec: ${ref.artist} - ${ref.title}.
Opis: ${ref.description || 'brak'}.

Oceniaj konserwatywnie, różnicuj wyniki.
90+ tylko przy wyjątkowo silnym podobieństwie.
Nie zakładaj, że znasz brzmienie każdego utworu.

Utwory:
${JSON.stringify(
  sample.map((t, i) => ({
    id: i,
    artist: t.artist,
    name: t.name
  }))
)}

Odpowiedz JSON:
{"ratings":[{"id":0,"fit":85}]}

Uwzględnij wszystkie znane pozycje.
fit od 0 do 100.
Nieznane pomiń.`;

  try {
    const data = await askGemini(prompt, 6500);

    const ratings = new Map(
      (data.ratings || [])
        .filter(
          x =>
            Number.isInteger(x.id) &&
            x.id >= 0 &&
            x.id < sample.length &&
            Number.isFinite(Number(x.fit))
        )
        .map(x => [
          x.id,
          Math.max(
            0,
            Math.min(
              100,
              Math.round(Number(x.fit))
            )
          )
        ])
    );

    sample.forEach((t, i) => {
      if (ratings.has(i)) {
        t.aiFit = ratings.get(i);
      }
    });

    return ratings.size > 0;
  } catch (e) {
    warnings.push(
      'Gemini ocenianie: ' + e.message
    );
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const ref = parse(req.query.q);

  if (!ref) {
    return res.status(400).json({
      error: 'Pierwsza linia: Wykonawca - Tytuł'
    });
  }

  const mode = [
    'deep',
    'underground',
    'mixed'
  ].includes(req.query.mode)
    ? req.query.mode
    : 'deep';

  const warnings = [];

  try {
    const [
      lastfmTracks,
      geminiTracks
    ] = await Promise.all([
      getLastfm(ref, warnings),
      getGemini(ref, mode, warnings)
    ]);

    const confirmed = await verifyGemini(
      geminiTracks
    );

    const map = new Map();

    for (
      const t of [...lastfmTracks, ...confirmed]
    ) {
      const k = key(t);

      if (
        k === norm(ref.artist) + '|' +
        norm(ref.title)
      ) continue;

      if (!map.has(k)) {
        map.set(k, {
          ...t,
          sources: [t.source]
        });
      } else {
        const old = map.get(k);

        old.score = Math.max(
          old.score,
          t.score
        );

        if (!old.sources.includes(t.source)) {
          old.sources.push(t.source);
        }

        if (t.album && !old.album) {
          old.album = t.album;
        }
      }
    }

    const tracks = [...map.values()]
      .slice(0, 120);

    // Gemini i Last.fm tworzą wspólną pulę.
    tracks.sort(
      (a, b) =>
        Number(b.sources.includes('gemini')) -
        Number(a.sources.includes('gemini')) ||
        b.score - a.score
    );

    const aiUsed = tracks.length
      ? await evaluate(ref, tracks, warnings)
      : false;

    tracks.forEach(t => {
      const bonus = t.sources.length > 1
        ? 5
        : 0;

      t.rank = t.aiFit != null
        ? t.aiFit + bonus
        : t.score * .55 + bonus;

      if (
        mode !== 'mixed' &&
        norm(t.artist) === norm(ref.artist)
      ) {
        t.rank -= 10;
      }
    });

    tracks.sort(
      (a, b) => b.rank - a.rank
    );

    return res.status(200).json({
      status: 'ok',
      version: '2.9.0',
      reference: ref,
      mode,
      aiUsed,
      geminiFound: geminiTracks.length,
      geminiVerified: confirmed.length,
      lastfmFound: lastfmTracks.length,
      tracks,
      warnings
    });
  } catch (e) {
    return res.status(500).json({
      status: 'error',
      error: e.message,
      warnings
    });
  }
}
