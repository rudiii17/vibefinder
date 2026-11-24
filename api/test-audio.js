
const VERSION = "audio-test-1.0";

const BASE = "https://api.reccobeats.com/v1";

const FEATURES = [
  "acousticness",
  "danceability",
  "energy",
  "instrumentalness",
  "liveness",
  "loudness",
  "speechiness",
  "tempo",
  "valence"
];

function extractSpotifyId(value) {
  const text = String(value || "").trim();

  const match = text.match(
    /(?:open\.spotify\.com\/track\/|spotify:track:)([a-zA-Z0-9]{22})/
  );

  if (match) return match[1];

  if (/^[a-zA-Z0-9]{22}$/.test(text)) {
    return text;
  }

  return null;
}

async function getJSON(url, timeout = 10000) {
  const started = Date.now();
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json"
      }
    });

    const raw = await response.text();

    let data;

    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    return {
      ok: response.ok && data !== null,
      httpStatus: response.status,
      durationMs: Date.now() - started,
      retryAfter:
        response.headers.get("retry-after"),
      data,
      rawPreview: data === null
        ? raw.slice(0, 500)
        : null
    };

  } catch (error) {
    return {
      ok: false,
      httpStatus: null,
      durationMs: Date.now() - started,
      error: error.message,
      data: null
    };

  } finally {
    clearTimeout(timer);
  }
}

function findFeatures(data) {
  const objects = [
    data,
    data?.audioFeatures,
    data?.audio_features,
    data?.data,
    ...(Array.isArray(data) ? data : []),
    ...(Array.isArray(data?.content)
      ? data.content
      : [])
  ];

  for (const object of objects) {
    if (!object || typeof object !== "object") {
      continue;
    }

    const features = {};

    for (const key of FEATURES) {
      if (
        typeof object[key] === "number" &&
        Number.isFinite(object[key])
      ) {
        features[key] = object[key];
      }
    }

    if (Object.keys(features).length) {
      return features;
    }
  }

  return {};
}

export default async function handler(req, res) {
  const started = Date.now();

  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Only GET is supported"
    });
  }

  const spotifyId = extractSpotifyId(
    req.query.url || req.query.id
  );

  if (!spotifyId) {
    return res.status(400).json({
      status: "error",
      version: VERSION,
      error: "Missing or invalid Spotify track ID",
      example:
        "/api/test-audio?id=SPOTIFY_TRACK_ID"
    });
  }

  try {
    const lookup = await getJSON(
      BASE + "/track?" +
      new URLSearchParams({
        ids: spotifyId
      })
    );

    if (!lookup.ok) {
      return res.status(200).json({
        status: "lookup_failed",
        version: VERSION,
        spotifyId,
        lookup,
        durationMs: Date.now() - started
      });
    }

    const catalog = Array.isArray(lookup.data)
      ? lookup.data
      : Array.isArray(lookup.data?.content)
        ? lookup.data.content
        : [];

    const track = catalog.find(t =>
      extractSpotifyId(t.href) === spotifyId ||
      t.spotifyId === spotifyId ||
      t.spotify_id === spotifyId
    ) || (catalog.length === 1
      ? catalog[0]
      : null);

    if (!track || !track.id) {
      return res.status(200).json({
        status: "track_not_found",
        version: VERSION,
        spotifyId,
        catalogFound: false,
        audioFeaturesFound: false,
        lookup,
        durationMs: Date.now() - started
      });
    }

    const reccoId = String(track.id);

    const audio = await getJSON(
      BASE +
      "/track/" +
      encodeURIComponent(reccoId) +
      "/audio-features"
    );

    const features = audio.ok
      ? findFeatures(audio.data)
      : {};

    const featureCount =
      Object.keys(features).length;

    const complete =
      featureCount === FEATURES.length;

    return res.status(200).json({
      status: complete
        ? "ok"
        : featureCount > 0
          ? "partial_features"
          : "features_not_found",

      version: VERSION,

      spotifyId,
      reccoId,

      catalogFound: true,
      audioFeaturesFound: featureCount > 0,
      completeAudioFeatures: complete,

      track: {
        name:
          track.trackTitle ||
          track.name ||
          track.title ||
          null,

        artists: track.artists || [],

        popularity:
          track.popularity ?? null,

        durationMs:
          track.durationMs ?? null,

        href: track.href || null
      },

      features,

      diagnostics: {
        featureCount,
        expectedFeatures: FEATURES.length,

        missingFeatures: FEATURES.filter(
          key => !(key in features)
        ),

        lookupHttpStatus:
          lookup.httpStatus,

        audioHttpStatus:
          audio.httpStatus,

        lookupDurationMs:
          lookup.durationMs,

        audioDurationMs:
          audio.durationMs,

        spotifyApiCalls: 0,
        groqCalls: 0,

        durationMs:
          Date.now() - started
      },

      rawTrack: track,
      rawAudio: audio

    });

  } catch (error) {
    return res.status(500).json({
      status: "error",
      version: VERSION,
      error: error.message,
      durationMs: Date.now() - started
    });
  }
}
