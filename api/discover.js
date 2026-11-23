
/*
 * Taster 1.4.1
 * Backend rekomendacji
 *
 * MusicBrainz + ListenBrainz Radio
 * Darmowe API, bez kluczy.
 */

const VERSION = "1.4.1";

const MB = "https://musicbrainz.org/ws/2";
const LB = "https://api.listenbrainz.org/1";

const USER_AGENT =
  "Taster/1.4.1 (https://vibefinder-ecru.vercel.app/)";

const CACHE_MS = 60 * 60 * 1000;
const cache = new Map();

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
  for (const original of String(text).split("\n")) {
    const line = original.trim();

    const match = line.match(
      /^(.{2,70}?)\s+[-–—]\s+(.{2,110})$/u
    );

    if (!match) continue;

    let artist = clean(match[1]);

    artist = artist.replace(
      /^(?:(?:utwory|piosenki|muzyka)\s+(?:podobne|podobna)?\s*(?:do|jak)?\s*|(?:podobne|podobnych)\s+(?:do|jak)\s*|(?:w stylu|typu|jak|do)\s+)/iu,
      ""
    );

    return {
      artist: clean(artist),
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
    /(?:wykonawca|artysta)\s*:\s*([^\n,;.!?]+)/iu,
    /(?:w stylu|typu|podobne do|jak)\s+([^\n,;.!?]+)/iu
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
        pop_begin: 60,
        pop_end: 100
      };

    case "mixed":
      return {
        mode: "medium",
        pop_begin: 0,
        pop_end: 100
      };

    default:
      return {
        mode: "medium",
        pop_begin: 0,
        pop_end: 55
      };
  }
}

async function fetchJSON(url, timeout = 8000) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT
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
  const query =
    'artist:"' + name.replace(/"/g, "") + '"';

  const url =
    MB +
    "/artist/?" +
    new URLSearchParams({
      query,
      fmt: "json",
      limit: "10"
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
    score: Number(selected.score) || 0
  };
}

async function getRadio(artistId, settings) {
  const params = new URLSearchParams({
    mode: settings.mode,
    max_similar_artists: "50",
    max_recordings_per_artist: "10",
    pop_begin: String(settings.pop_begin),
    pop_end: String(settings.pop_end)
  });

  const url =
    LB +
    "/lb-radio/artist/" +
    encodeURIComponent(artistId) +
    "?" +
    params.toString();

  return fetchJSON(url, 9000);
}

/*
 * Prawidłowy format ListenBrainz Radio:
 *
 * {
 *   "artist-mbid": [
 *     {
 *       recording_mbid: "...",
 *       similar_artist_mbid: "...",
 *       similar_artist_name: "...",
 *       total_listen_count: 123
 *     }
 *   ]
 * }
 */

function processRadio(data, seedArtist) {
  const artists = new Map();
  const tracks = new Map();

  const stats = {
    artistGroups: 0,
    rawRecordings: 0,
    validRecordings: 0
  };

  if (!data || typeof data !== "object") {
    return {
      artists: [],
      tracks: [],
      stats
    };
  }

  // ListenBrainz zwraca obiekt grupujący
  // nagrania według identyfikatora wykonawcy.
  const groups = Object.entries(data);

  for (const [groupId, recordings] of groups) {
    if (!Array.isArray(recordings)) {
      continue;
    }

    stats.artistGroups++;

    for (const recording of recordings) {
      stats.rawRecordings++;

      if (
        !recording ||
        typeof recording !== "object"
      ) {
        continue;
      }

      const artistName =
        recording.similar_artist_name ||
        recording.artist_name ||
        null;

      const artistId =
        recording.similar_artist_mbid ||
        groupId;

      const recordingId =
        recording.recording_mbid ||
        null;

      const listenCount =
        Number(recording.total_listen_count) || 0;

      if (!artistName || !recordingId) {
        continue;
      }

      stats.validRecordings++;

      const artistKey = normalize(artistName);

      if (
        artistKey &&
        artistKey !== normalize(seedArtist)
      ) {
        if (!artists.has(artistKey)) {
          artists.set(artistKey, {
            name: artistName,
            mbid: artistId,
            listen_count: 0,
            recording_count: 0,
            source: "listenbrainz"
          });
        }

        const artist = artists.get(artistKey);

        artist.recording_count++;
        artist.listen_count += listenCount;
      }

      if (!tracks.has(recordingId)) {
        tracks.set(recordingId, {
          recording_mbid: recordingId,
          artist: artistName,
          artist_mbid: artistId,
          listen_count: listenCount,
          source: "listenbrainz"
        });
      }
    }
  }

  const artistList = [...artists.values()]
    .sort(
      (a, b) =>
        b.recording_count - a.recording_count
    );

  const trackList = [...tracks.values()]
    .sort(
      (a, b) =>
        a.listen_count - b.listen_count
    );

  return {
    artists: artistList,
    tracks: trackList,
    stats
  };
}

function send(res, status, data) {
  res.status(status);

  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );

  res.setHeader(
    "Cache-Control",
    "public, s-maxage=120"
  );

  return res.json(data);
}

function getCached(key) {
  const entry = cache.get(key);

  if (!entry) return null;

  if (Date.now() - entry.time > CACHE_MS) {
    cache.delete(key);
    return null;
  }

  return entry.value;
}

function setCached(key, value) {
  if (cache.size >= 100) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }

  cache.set(key, {
    time: Date.now(),
    value
  });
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

  const key = normalize(q) + "|" + mode;

  const cached = getCached(key);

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
    spotifyVerified: false,
    diagnostics: {
      artistGroups: 0,
      rawRecordings: 0,
      validRecordings: 0,
      fallbackUsed: false
    }
  };

  if (!artistName) {
    result.warnings.push(
      "Nie rozpoznano wykonawcy."
    );

    return send(res, 200, result);
  }

  // Krok 1: MusicBrainz

  try {
    result.artist = await findArtist(artistName);

    result.sources.push("musicbrainz");
  } catch (error) {
    result.warnings.push(
      "MusicBrainz: " + error.message
    );
  }

  if (!result.artist?.id) {
    result.warnings.push(
      "Nie znaleziono identyfikatora wykonawcy."
    );

    return send(res, 200, result);
  }

  // Krok 2: ListenBrainz Radio

  try {
    const settings = radioSettings(mode);

    let data = await getRadio(
      result.artist.id,
      settings
    );

    let processed = processRadio(
      data,
      result.artist.name
    );

    result.sources.push("listenbrainz");

    // Jeżeli wąski zakres nie daje wyników,
    // próbujemy ponownie z szerszym zakresem.

    if (!processed.tracks.length) {
      result.diagnostics.fallbackUsed = true;

      data = await getRadio(
        result.artist.id,
        {
          mode: "easy",
          pop_begin: 0,
          pop_end: 100
        }
      );

      processed = processRadio(
        data,
        result.artist.name
      );
    }

    result.artists =
      processed.artists.slice(0, 50);

    result.tracks =
      processed.tracks.slice(0, 300);

    result.diagnostics = {
      ...result.diagnostics,
      ...processed.stats
    };

  } catch (error) {
    result.warnings.push(
      "ListenBrainz: " + error.message
    );
  }

  if (!result.tracks.length) {
    result.warnings.push(
      "ListenBrainz nie zwrócił nagrań. " +
      "Sprawdź diagnostics."
    );
  }

  // Nie zapisujemy pustych wyników
  // w pamięci podręcznej.

  if (result.tracks.length) {
    setCached(key, result);
  }

  return send(res, 200, result);
};
