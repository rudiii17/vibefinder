
const VERSION = "1.5.0";

const CACHE = new Map();
const CACHE_TIME = 30 * 60 * 1000;
const TIMEOUT = 6500;

function clean(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(value) {
  return clean(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseQuery(input) {
  const text = clean(input).slice(0, 500);

  const lines = text
    .split(/\n+/)
    .map(clean)
    .filter(Boolean);

  const first = lines[0] || "";

  // Obsługa: "Travis Scott - Drugs You Should Try It"
  const match = first.match(
    /^(.{2,100}?)\s+[-–—]\s+(.{2,150})$/
  );

  if (match) {
    return {
      artist: clean(match[1]),
      track: clean(match[2]),
      description: clean(lines.slice(1).join(" "))
    };
  }

  // Obsługa: "Utwory podobne do ARTYSTA - TYTUŁ"
  const embedded = text.match(
    /(?:do|jak|typu|podobne do)\s+([^,\n]+?)\s+[-–—]\s+([^,\n]+)/i
  );

  if (embedded) {
    return {
      artist: clean(embedded[1]),
      track: clean(embedded[2]),
      description: text
    };
  }

  return {
    artist: "",
    track: "",
    description: text
  };
}

function getMode(value) {
  const mode = normalize(value);

  if (
    mode === "deep" ||
    mode === "hidden" ||
    mode === "gems"
  ) return "deep";

  if (
    mode === "underground" ||
    mode === "indie"
  ) return "underground";

  return "all";
}

function cacheGet(key) {
  const entry = CACHE.get(key);

  if (!entry) return null;

  if (Date.now() > entry.expires) {
    CACHE.delete(key);
    return null;
  }

  return entry.data;
}

function cacheSet(key, data) {
  if (CACHE.size > 150) {
    const oldest = CACHE.keys().next().value;
    CACHE.delete(oldest);
  }

  CACHE.set(key, {
    data,
    expires: Date.now() + CACHE_TIME
  });
}

async function lastfm(method, params = {}) {
  const key = process.env.LASTFM_API_KEY;

  if (!key) {
    throw new Error("Brak LASTFM_API_KEY w Vercel");
  }

  const url = new URL(
    "https://ws.audioscrobbler.com/2.0/"
  );

  url.searchParams.set("method", method);
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");
  url.searchParams.set("autocorrect", "1");

  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(name, String(value));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    TIMEOUT
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(
        `Last.fm HTTP ${response.status}`
      );
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(
        `Last.fm: ${data.message || data.error}`
      );
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function artistName(value) {
  if (typeof value === "string") {
    return clean(value);
  }

  return clean(
    value?.name ||
    value?.["#text"] ||
    value?.artist?.name
  );
}

function trackName(value) {
  return clean(
    value?.name ||
    value?.title
  );
}

function uniqueTracks(tracks, reference) {
  const seen = new Set();

  return tracks.filter(track => {
    const artist = normalize(track.artist);
    const title = normalize(track.name);

    if (!artist || !title) return false;

    const id = `${artist}|${title}`;

    if (seen.has(id)) return false;

    if (
      artist === normalize(reference.artist) &&
      title === normalize(reference.track)
    ) return false;

    seen.add(id);
    return true;
  });
}

function uniqueArtists(artists, reference) {
  const seen = new Set();

  return artists.filter(artist => {
    const name = normalize(artist.name);

    if (!name) return false;
    if (name === normalize(reference.artist)) {
      return false;
    }

    if (seen.has(name)) return false;

    seen.add(name);
    return true;
  });
}

async function similarTracks(reference) {
  if (!reference.artist || !reference.track) {
    return [];
  }

  const data = await lastfm("track.getSimilar", {
    artist: reference.artist,
    track: reference.track,
    limit: 100
  });

  return asArray(data?.similartracks?.track)
    .map(item => {
      const artist = artistName(item.artist);
      const name = trackName(item);
      const match = Number(item.match) || 0;

      return {
        artist,
        name,
        title: name,
        score: Math.round(match * 100),
        similarity: match,
        source: "lastfm_track",
        reason: "Podobny utwór według Last.fm",
        url: clean(item.url)
      };
    })
    .filter(item => item.artist && item.name);
}

async function similarArtists(reference) {
  if (!reference.artist) return [];

  const data = await lastfm("artist.getSimilar", {
    artist: reference.artist,
    limit: 60
  });

  return asArray(data?.similarartists?.artist)
    .map(item => ({
      name: clean(item.name),
      artist: clean(item.name),
      score: Math.round(
        (Number(item.match) || 0) * 100
      ),
      similarity: Number(item.match) || 0,
      source: "lastfm_artist"
    }))
    .filter(item => item.name);
}

async function topTracks(artist) {
  const data = await lastfm("artist.getTopTracks", {
    artist,
    limit: 35
  });

  return asArray(data?.toptracks?.track)
    .map((item, index) => ({
      artist,
      name: trackName(item),
      title: trackName(item),
      score: Math.max(5, 40 - index),
      source: "lastfm_artist_top",
      reason: "Utwór podobnego wykonawcy"
    }))
    .filter(item => item.name);
}

function orderTracks(tracks, mode, reference) {
  const referenceArtist = normalize(reference.artist);

  return [...tracks]
    .map(track => {
      let rank = Number(track.score) || 0;

      if (track.source === "lastfm_track") {
        rank += 100;
      }

      if (track.source === "lastfm_artist_top") {
        rank -= 30;
      }

      if (
        normalize(track.artist) === referenceArtist
      ) {
        rank -= mode === "all" ? 10 : 35;
      }

      return {
        ...track,
        rank
      };
    })
    .sort((a, b) => b.rank - a.rank);
}

function responseData(reference, mode) {
  return {
    status: "ok",
    version: VERSION,
    mode,
    reference,
    artist: reference.artist
      ? { name: reference.artist }
      : null,
    artists: [],
    tracks: [],
    warnings: [],
    sources: ["lastfm"],
    spotifyVerified: false
  };
}

export default async function handler(req, res) {
  res.setHeader(
    "Cache-Control",
    "public, s-maxage=300, stale-while-revalidate=600"
  );

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  const query = clean(req.query.q);
  const mode = getMode(req.query.mode);

  if (!query) {
    return res.status(400).json({
      status: "error",
      error: "Brak parametru q"
    });
  }

  const cacheKey = `${mode}|${normalize(query)}`;
  const cached = cacheGet(cacheKey);

  if (cached) {
    return res.status(200).json(cached);
  }

  const reference = parseQuery(query);
  const result = responseData(reference, mode);

  if (!process.env.LASTFM_API_KEY) {
    return res.status(503).json({
      ...result,
      status: "error",
      error: "Brak konfiguracji LASTFM_API_KEY"
    });
  }

  if (!reference.artist || !reference.track) {
    result.warnings.push(
      "Nie rozpoznano konkretnego utworu. " +
      "Podaj np. 'Travis Scott - Drugs You Should Try It'."
    );

    return res.status(200).json(result);
  }

  const [tracksResult, artistsResult] =
    await Promise.allSettled([
      similarTracks(reference),
      similarArtists(reference)
    ]);

  if (tracksResult.status === "fulfilled") {
    result.tracks = tracksResult.value;
  } else {
    result.warnings.push(
      "Nie udało się pobrać podobnych utworów z Last.fm."
    );
  }

  if (artistsResult.status === "fulfilled") {
    result.artists = artistsResult.value;
  } else {
    result.warnings.push(
      "Nie udało się pobrać podobnych wykonawców."
    );
  }

  // Dodatkowe utwory innych wykonawców tylko wtedy,
  // gdy Last.fm zwróciło zbyt mało konkretnych piosenek.
  if (result.tracks.length < 15 && result.artists.length) {
    const candidates = result.artists.slice(0, 3);

    const extraResults = await Promise.allSettled(
      candidates.map(artist => topTracks(artist.name))
    );

    for (const extra of extraResults) {
      if (extra.status === "fulfilled") {
        result.tracks.push(...extra.value);
      }
    }
  }

  result.artists = uniqueArtists(
    result.artists,
    reference
  ).slice(0, 40);

  result.tracks = orderTracks(
    uniqueTracks(result.tracks, reference),
    mode,
    reference
  ).slice(0, 100);

  if (!result.tracks.length) {
    result.warnings.push(
      "Brak rekomendacji utworów dla tego zapytania."
    );
  }

  // Last.fm nie udostępnia liczby miesięcznych
  // słuchaczy Spotify ani pełnej analizy audio.
  result.popularityVerified = false;
  result.audioSimilarityVerified = false;

  cacheSet(cacheKey, result);

  return res.status(200).json(result);
}
