
const VERSION = "tags-test-1.0";
const BASE = "https://ws.audioscrobbler.com/2.0/";

async function lastfm(method, params = {}) {
  const query = new URLSearchParams({
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: "json",
    ...params
  });

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    const response = await fetch(
      BASE + "?" + query,
      { signal: controller.signal }
    );

    const data = await response.json();

    if (!response.ok || data.error) {
      throw new Error(
        data.message || `HTTP ${response.status}`
      );
    }

    return data;

  } finally {
    clearTimeout(timer);
  }
}

function normalize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function parseTags(data) {
  const raw =
    data?.toptags?.tag ||
    data?.track?.toptags?.tag ||
    data?.artist?.tags?.tag ||
    [];

  return (Array.isArray(raw) ? raw : [raw])
    .filter(t => t?.name)
    .slice(0, 20)
    .map(t => ({
      name: t.name,
      count: t.count == null
        ? null
        : Number(t.count)
    }));
}

async function safe(method, params, errors) {
  try {
    return await lastfm(method, params);
  } catch (error) {
    errors.push({
      method,
      message: error.message
    });

    return null;
  }
}

export default async function handler(req, res) {
  const started = Date.now();

  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "GET required"
    });
  }

  if (!process.env.LASTFM_API_KEY) {
    return res.status(500).json({
      status: "error",
      error: "Missing LASTFM_API_KEY"
    });
  }

  const artist = String(
    req.query.artist || ""
  ).trim().slice(0, 200);

  const track = String(
    req.query.track || ""
  ).trim().slice(0, 200);

  if (!artist || !track) {
    return res.status(400).json({
      status: "error",
      error: "Artist and track required"
    });
  }

  const errors = [];

  const [
    trackInfo,
    trackTagData,
    artistTagData,
    similarTrackData,
    similarArtistData
  ] = await Promise.all([

    safe("track.getInfo", {
      artist,
      track,
      autocorrect: "1"
    }, errors),

    safe("track.getTopTags", {
      artist,
      track,
      autocorrect: "1"
    }, errors),

    safe("artist.getTopTags", {
      artist,
      autocorrect: "1"
    }, errors),

    safe("track.getSimilar", {
      artist,
      track,
      limit: "10",
      autocorrect: "1"
    }, errors),

    safe("artist.getSimilar", {
      artist,
      limit: "5",
      autocorrect: "1"
    }, errors)

  ]);

  const referenceTags = parseTags(trackTagData);
  const artistTags = parseTags(artistTagData);

  const directTracks =
    similarTrackData?.similartracks?.track || [];

  const relatedArtists =
    similarArtistData?.similarartists?.artist || [];

  const candidates = [];

  for (const item of directTracks.slice(0, 10)) {
    candidates.push({
      artist: item.artist?.name,
      track: item.name,
      source: "similar_track",
      similarity: Number(item.match || 0)
    });
  }

  const artistResults = await Promise.all(
    relatedArtists.slice(0, 5).map(async item => {
      const data = await safe(
        "artist.getTopTracks",
        {
          artist: item.name,
          limit: "2"
        },
        errors
      );

      return (data?.toptracks?.track || [])
        .slice(0, 2)
        .map(t => ({
          artist: t.artist?.name || item.name,
          track: t.name,
          source: "similar_artist",
          similarity: Number(item.match || 0)
        }));
    })
  );

  candidates.push(...artistResults.flat());

  const seen = new Set();

  const unique = candidates.filter(item => {
    if (!item.artist || !item.track) {
      return false;
    }

    const key = normalize(
      item.artist + "|" + item.track
    );

    if (seen.has(key)) return false;

    seen.add(key);

    return true;
  });

  const referenceSet = new Set(
    referenceTags.map(t => normalize(t.name))
  );

  const enriched = [];

  for (let i = 0; i < unique.length; i += 5) {
    const batch = unique.slice(i, i + 5);

    const results = await Promise.all(
      batch.map(async item => {

        const data = await safe(
          "track.getTopTags",
          {
            artist: item.artist,
            track: item.track,
            autocorrect: "1"
          },
          errors
        );

        const tags = parseTags(data);

        const matchingTags = tags
          .filter(t =>
            referenceSet.has(normalize(t.name))
          )
          .map(t => t.name);

        return {
          ...item,
          tags,
          tagCount: tags.length,
          matchingTags,
          matchCount: matchingTags.length
        };
      })
    );

    enriched.push(...results);
  }

  const withTags = enriched.filter(
    t => t.tagCount > 0
  );

  const withMatchingTags = enriched.filter(
    t => t.matchCount > 0
  );

  return res.status(200).json({
    status: errors.length ? "partial" : "ok",

    version: VERSION,

    reference: {
      requestedArtist: artist,
      requestedTrack: track,

      resolvedArtist:
        trackInfo?.track?.artist?.name || null,

      resolvedTrack:
        trackInfo?.track?.name || null,

      found: Boolean(trackInfo?.track?.name),

      listeners:
        Number(trackInfo?.track?.listeners || 0),

      trackTags: referenceTags,
      artistTags
    },

    candidates: enriched,

    diagnostics: {
      referenceTagCount: referenceTags.length,
      artistTagCount: artistTags.length,

      directSimilarTracks: directTracks.length,
      similarArtists: relatedArtists.length,

      candidates: enriched.length,
      candidatesWithTags: withTags.length,

      candidatesWithoutTags:
        enriched.length - withTags.length,

      candidatesWithMatchingTags:
        withMatchingTags.length,

      tagCoverage: enriched.length
        ? Math.round(
            withTags.length /
            enriched.length * 100
          )
        : 0,

      groqCalls: 0,
      reccoBeatsCalls: 0,

      errors,

      durationMs: Date.now() - started
    }
  });
}
