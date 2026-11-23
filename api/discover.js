
const APP = "Taster";
const VERSION = "1.1";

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
    .replace(/^[\s"'„“”]+/, "")
    .replace(/[\s"'„“”.,!?]+$/, "")
    .trim();
}

function understand(description) {
  const lines = description
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);

  for (const original of lines) {
    const line = original
      .replace(
        /^(?:(?:znajdź|szukaj|poleć|daj|pokaż)\s+(?:mi\s+)?(?:utwory|piosenki|muzykę|coś)?\s*(?:podobne|podobnych|podobną)?\s*(?:do|jak|typu|w stylu)?\s*|(?:utwory|piosenki|muzyka)\s+(?:podobne do|typu|jak)\s*)/iu,
        ""
      )
      .trim();

    const match = line.match(
      /^(.{2,75}?)\s+[-–—]\s+(.{2,120})$/u
    );

    if (match) {
      return {
        artist: clean(match[1]),
        track: clean(match[2])
      };
    }
  }

  const artistMatch = description.match(
    /(?:typu|w stylu|jak|podobne do|podobnych do|wykonawca|artysta)\s*:?\s*([\p{L}\p{N} ._'’$]{2,60}?)(?=[,;.!?\n]|$)/iu
  );

  return {
    artist: artistMatch ? clean(artistMatch[1]) : "",
    track: ""
  };
}

function getIntent(description, mode) {
  const text = normalize(description);

  return {
    mode: ["underground", "mainstream", "mixed"]
      .includes(mode) ? mode : "mixed",

    polish: /\b(polsk\w*|polish)\b/.test(text),

    american: /\b(amerykan\w*|american|usa)\b/
      .test(text),

    british: /\b(brytyj\w*|angielsk\w*|british|uk)\b/
      .test(text),

    rap: /\b(rap|hip hop|trap)\b/.test(text),

    melodic: /\b(melodyjn\w*|melodic)\b/
      .test(text),

    dark: /\b(mroczn\w*|dark|nocn\w*)\b/
      .test(text)
  };
}

async function getJSON(url) {
  const controller = new AbortController();

  const timer = setTimeout(() => {
    controller.abort();
  }, 8000);

  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Taster/1.1"
      },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(
        "Źródło danych zwróciło HTTP " +
        response.status
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function findArtist(name) {
  const params = new URLSearchParams({
    query: 'artist:"' + name.replace(/"/g, "") + '"',
    fmt: "json",
    limit: "8"
  });

  const data = await getJSON(
    "https://musicbrainz.org/ws/2/artist/?" +
    params
  );

  const artists = data.artists || [];

  return artists.find(
    artist => normalize(artist.name) === normalize(name)
  ) || artists[0] || null;
}

async function findRecording(artist, title) {
  const params = new URLSearchParams({
    query:
      'recording:"' + title.replace(/"/g, "") +
      '" AND artist:"' + artist.replace(/"/g, "") + '"',
    fmt: "json",
    limit: "8"
  });

  const data = await getJSON(
    "https://musicbrainz.org/ws/2/recording/?" +
    params
  );

  const recordings = data.recordings || [];

  return recordings.find(
    recording =>
      normalize(recording.title) === normalize(title)
  ) || recordings[0] || null;
}

async function findSimilarArtists(artistMbid) {
  const params = new URLSearchParams({
    artist_mbid: artistMbid
  });

  const data = await getJSON(
    "https://api.listenbrainz.org/1/explore/artist-similarities?" +
    params
  );

  const raw = Array.isArray(data)
    ? data
    : data.payload?.artists || data.artists || [];

  return raw
    .map(item => ({
      name: item.name || item.artist_name || "",
      mbid: item.artist_mbid || item.mbid || "",
      score: item.score ?? item.similarity ?? null,
      source: "ListenBrainz"
    }))
    .filter(item => item.name)
    .slice(0, 30);
}

async function findRecommendedRecordings(recordingMbid) {
  const data = await getJSON(
    "https://api.listenbrainz.org/1/cf/recommendation/recording/" +
    encodeURIComponent(recordingMbid) +
    "?count=30"
  );

  const entries = data.payload?.mbids || [];

  return entries
    .map(item =>
      typeof item === "string"
        ? item
        : item.recording_mbid || item.mbid
    )
    .filter(Boolean)
    .slice(0, 6);
}

async function recordingDetails(mbid) {
  const data = await getJSON(
    "https://musicbrainz.org/ws/2/recording/" +
    encodeURIComponent(mbid) +
    "?inc=artist-credits&fmt=json"
  );

  const artists = (data["artist-credit"] || [])
    .filter(item => typeof item === "object")
    .map(item => item.name || item.artist?.name)
    .filter(Boolean);

  return {
    title: data.title || "",
    artist: artists.join(", "),
    recordingMbid: data.id,
    source: "ListenBrainz"
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Użyj metody GET."
    });
  }

  const description = String(req.query?.q || "")
    .slice(0, 600)
    .trim();

  const mode = String(req.query?.mode || "mixed");

  if (!description) {
    return res.status(400).json({
      error: "Brak opisu. Podaj parametr q."
    });
  }

  const reference = understand(description);
  const intent = getIntent(description, mode);

  const result = {
    status: "ok",
    app: APP,
    version: VERSION,
    reference,
    intent,
    artists: [],
    tracks: [],
    warnings: [],
    spotifyVerified: false
  };

  if (!reference.artist) {
    result.warnings.push(
      "Nie rozpoznano wykonawcy. Podaj np. " +
      "Travis Scott - Never Catch Me."
    );

    return res.status(200).json(result);
  }

  try {
    const artist = await findArtist(reference.artist);

    if (!artist) {
      result.warnings.push(
        "Nie znaleziono wykonawcy w MusicBrainz."
      );

      return res.status(200).json(result);
    }

    result.reference.artist = artist.name;
    result.reference.artistMbid = artist.id;

    try {
      const similar = await findSimilarArtists(artist.id);

      result.artists = similar.filter(
        item =>
          normalize(item.name) !== normalize(artist.name)
      );
    } catch (error) {
      result.warnings.push(
        "Nie udało się pobrać podobnych wykonawców: " +
        error.message
      );
    }

    if (reference.track) {
      try {
        const recording = await findRecording(
          artist.name,
          reference.track
        );

        if (recording) {
          result.reference.track = recording.title;
          result.reference.recordingMbid = recording.id;

          try {
            const mbids =
              await findRecommendedRecordings(recording.id);

            // Ograniczamy liczbę zapytań do
            // publicznego MusicBrainz.
            for (const mbid of mbids) {
              try {
                const track = await recordingDetails(mbid);

                if (track.title && track.artist) {
                  result.tracks.push(track);
                }
              } catch {
                // Pomijamy niedostępne nagranie.
              }
            }
          } catch (error) {
            result.warnings.push(
              "Brak rekomendacji nagrań: " +
              error.message
            );
          }
        } else {
          result.warnings.push(
            "Nie znaleziono wskazanego nagrania."
          );
        }
      } catch (error) {
        result.warnings.push(
          "Błąd wyszukiwania nagrania: " +
          error.message
        );
      }
    }

    // Usuwamy duplikaty i utwór odniesienia.
    const seen = new Set();

    result.tracks = result.tracks.filter(track => {
      const key =
        normalize(track.artist) + "|" +
        normalize(track.title);

      if (seen.has(key)) return false;
      seen.add(key);

      if (
        normalize(track.title) ===
          normalize(result.reference.track) &&
        normalize(track.artist).includes(
          normalize(artist.name)
        )
      ) {
        return false;
      }

      return true;
    });

    if (
      result.artists.length === 0 &&
      result.tracks.length === 0
    ) {
      result.warnings.push(
        "Brak potwierdzonych powiązań. " +
        "Nie dodajemy przypadkowych wyników."
      );
    }

    return res.status(200).json(result);

  } catch (error) {
    return res.status(502).json({
      ...result,
      status: "error",
      error: error.message
    });
  }
}
