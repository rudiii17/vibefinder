
/*
  Taster 1.4
  Backend odkrywania muzyki

  Źródła:
  - MusicBrainz: identyfikacja wykonawcy
  - ListenBrainz Radio: powiązani wykonawcy
    i propozycje mniej znanych nagrań

  Bez płatnych API i bez kluczy.
*/

const VERSION = "1.4";

const CACHE_TIME = 6 * 60 * 60 * 1000;
const cache = new Map();

const MB_URL = "https://musicbrainz.org/ws/2";
const LB_URL = "https://api.listenbrainz.org/1";

const USER_AGENT =
  "Taster/1.4 (https://vibefinder-ecru.vercel.app/)";

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function clean(value) {
  return String(value || "")
    .replace(/^[\s"'„“”]+|[\s"'„“”.,!?]+$/g, "")
    .trim();
}

function parseReference(text) {
  const lines = String(text).split("\n");

  for (let line of lines) {
    line = line.trim();

    const match = line.match(
      /([\p{L}\p{N} ._'’$]{2,65}?)\s+[-–—]\s+([\p{L}\p{N} ._'’$]{2,100})/u
    );

    if (!match) continue;

    let artist = clean(match[1]);

    artist = artist.replace(
      /^(?:utwory|piosenki|muzyka|podobne|klimatem|brzmieniem|do|jak|typu|w stylu)\s+/i,
      ""
    );

    return {
      artist,
      track: clean(match[2])
    };
  }

  return null;
}

function parseArtist(text) {
  const reference = parseReference(text);

  if (reference) {
    return reference.artist;
  }

  const patterns = [
    /(?:wykonawca|artysta)\s*:\s*([^\n,;.!?]+)/i,
    /(?:w stylu|typu|podobne do|jak)\s+([^\n,;.!?]+)/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match) {
      return clean(match[1]);
    }
  }

  return null;
}

function getMode(value) {
  const allowed = [
    "deep",
    "underground",
    "mixed",
    "mainstream"
  ];

  return allowed.includes(value)
    ? value
    : "deep";
}

function radioSettings(mode) {
  switch (mode) {
    case "underground":
      return {
        mode: "hard",
        pop_begin: 0,
        pop_end: 35
      };

    case "mainstream":
      return {
        mode: "easy",
        pop_begin: 65,
        pop_end: 100
      };

    case "mixed":
      return {
        mode: "medium",
        pop_begin: 10,
        pop_end: 90
      };

    default:
      return {
        mode: "medium",
        pop_begin: 0,
        pop_end: 55
      };
  }
}

async function fetchJSON(url, timeout = 5500) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(
        "HTTP " + response.status
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function findArtist(name) {
  if (!name) return null;

  const query = `artist:"${name.replace(/"/g, "")}"`;

  const url =
    MB_URL +
    "/artist/?" +
    new URLSearchParams({
      query,
      fmt: "json",
      limit: "8"
    });

  const data = await fetchJSON(url);

  const artists = data.artists || [];

  const exact = artists.find(
    artist =>
      normalize(artist.name) === normalize(name)
  );

  const selected = exact || artists[0];

  if (!selected) return null;

  return {
    id: selected.id,
    name: selected.name,
    score: selected.score || 0
  };
}

function extractRadioEntries(data) {
  if (Array.isArray(data)) {
    return data;
  }

  if (!data || typeof data !== "object") {
    return [];
  }

  const candidates = [
    data.payload,
    data.recordings,
    data.data,
    data.results
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

function processRadio(data, seedArtist) {
  const entries = extractRadioEntries(data);

  const artists = new Map();
  const tracks = new Map();

  for (const item of entries) {
    if (!item || typeof item !== "object") {
      continue;
    }

    const artistName =
      item.similar_artist_name ||
      item.artist_name ||
      item.artist?.name;

    const artistId =
      item.similar_artist_mbid ||
      item.artist_mbid ||
      item.artist?.id;

    const recordingId =
      item.recording_mbid ||
      item.recording?.id;

    const listenCount =
      Number(item.total_listen_count) || 0;

    if (
      artistName &&
      normalize(artistName) !==
        normalize(seedArtist)
    ) {
      const key = normalize(artistName);

      if (!artists.has(key)) {
        artists.set(key, {
          name: artistName,
          mbid: artistId || null,
          source: "listenbrainz"
        });
      }
    }

    if (recordingId && artistName) {
      tracks.set(recordingId, {
        recording_mbid: recordingId,
        artist: artistName,
        artist_mbid: artistId || null,
        listen_count: listenCount,
        source: "listenbrainz"
      });
    }
  }

  return {
    artists: [...artists.values()],
    tracks: [...tracks.values()]
  };
}

async function listenBrainzRadio(artistId, mode) {
  const settings = radioSettings(mode);

  const params = new URLSearchParams({
    mode: settings.mode,
    pop_begin: String(settings.pop_begin),
    pop_end: String(settings.pop_end),
    max_similar_artists: "40",
    max_recordings_per_artist: "8"
  });

  const url =
    LB_URL +
    "/lb-radio/artist/" +
    encodeURIComponent(artistId) +
    "?" +
    params;

  return fetchJSON(url, 6500);
}

function getCached(key) {
  const entry = cache.get(key);

  if (!entry) return null;

  if (Date.now() - entry.time > CACHE_TIME) {
    cache.delete(key);
    return null;
  }

  return entry.data;
}

function setCached(key, data) {
  if (cache.size > 150) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }

  cache.set(key, {
    time: Date.now(),
    data
  });
}

function send(res, status, data) {
  res.status(status);

  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );

  res.setHeader(
    "Cache-Control",
    "public, s-maxage=300, stale-while-revalidate=3600"
  );

  return res.json(data);
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return send(res, 405, {
      status: "error",
      error: "Method not allowed"
    });
  }

  const q = String(req.query.q || "")
    .trim()
    .slice(0, 500);

  const mode = getMode(req.query.mode);

  if (!q) {
    return send(res, 400, {
      status: "error",
      error: "Brak opisu muzyki."
    });
  }

  const cacheKey = normalize(q) + "|" + mode;
  const cached = getCached(cacheKey);

  if (cached) {
    return send(res, 200, {
      ...cached,
      cached: true
    });
  }

  const reference = parseReference(q);
  const artistName = parseArtist(q);

  const result = {
    status: "ok",
    version: VERSION,
    mode,
    reference,
    artist: null,
    artists: [],
    tracks: [],
    warnings: [],
    sources: [],
    spotifyVerified: false
  };

  if (!artistName) {
    result.warnings.push(
      "Nie rozpoznano konkretnego wykonawcy."
    );

    return send(res, 200, result);
  }

  // MusicBrainz: tylko jedno zapytanie.
  // Ograniczamy obciążenie zewnętrznego API.
  try {
    result.artist = await findArtist(artistName);
    result.sources.push("musicbrainz");
  } catch (error) {
    result.warnings.push(
      "MusicBrainz niedostępne: " +
      error.message
    );
  }

  if (!result.artist?.id) {
    result.warnings.push(
      "Nie udało się ustalić identyfikatora wykonawcy."
    );

    return send(res, 200, result);
  }

  try {
    const radio = await listenBrainzRadio(
      result.artist.id,
      mode
    );

    const processed = processRadio(
      radio,
      result.artist.name
    );

    result.artists = processed.artists.slice(0, 40);
    result.tracks = processed.tracks.slice(0, 250);

    result.sources.push("listenbrainz");
  } catch (error) {
    result.warnings.push(
      "ListenBrainz niedostępne: " +
      error.message
    );
  }

  if (
    !result.artists.length &&
    !result.tracks.length
  ) {
    result.warnings.push(
      "Brak rekomendacji z zewnętrznych źródeł."
    );
  }

  setCached(cacheKey, result);

  return send(res, 200, result);
};
