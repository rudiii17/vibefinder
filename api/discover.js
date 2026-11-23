
const LASTFM_URL = "https://ws.audioscrobbler.com/2.0/";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/";

const VERSION = "3.1.0";

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ł/g, "l")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function trackKey(track) {
  return normalize(track.artist) + "|" +
    normalize(track.name);
}

function parseReference(query) {
  const lines = String(query || "")
    .slice(0, 800)
    .split(/\r?\n/);

  const first = (lines.shift() || "").trim();
  const match = first.match(/^(.+?)\s+[-–—]\s+(.+)$/);

  if (!match) return null;

  return {
    artist: match[1].trim(),
    title: match[2].trim(),
    description: lines.join(" ").trim()
  };
}

async function fetchJSON(url, options = {}, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(), timeout
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = new Error(
        data.error?.message ||
        `HTTP ${response.status}`
      );
      error.status = response.status;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

function createTrack(artist, name, score, source) {
  artist = String(artist || "").trim();
  name = String(name || "").trim();

  if (
    !artist || !name ||
    artist.length > 120 ||
    name.length > 180
  ) return null;

  return {
    artist,
    name,
    score: Math.max(
      0, Math.min(100, Number(score) || 0)
    ),
    aiFit: null,
    rank: Math.max(
      0, Math.min(100, Number(score) || 0)
    ),
    sources: [source]
  };
}

function uniqueTracks(tracks, reference) {
  const map = new Map();

  const referenceKey =
    normalize(reference.artist) + "|" +
    normalize(reference.title);

  for (const track of tracks) {
    if (!track) continue;

    const key = trackKey(track);

    if (key === referenceKey) continue;

    if (!map.has(key)) {
      map.set(key, track);
    } else {
      const old = map.get(key);

      old.score = Math.max(
        old.score || 0,
        track.score || 0
      );

      old.rank = Math.max(
        old.rank || 0,
        track.rank || 0
      );

      if (track.aiFit != null) {
        old.aiFit = track.aiFit;
      }

      old.sources = [
        ...new Set([
          ...old.sources,
          ...track.sources
        ])
      ];

      if (!old.album && track.album) {
        old.album = track.album;
      }
    }
  }

  return [...map.values()];
}

// ============================================
// LAST.FM — SZYBKIE WYNIKI
// ============================================

async function lastfm(method, params) {
  if (!process.env.LASTFM_API_KEY) {
    throw new Error("Brak LASTFM_API_KEY");
  }

  const query = new URLSearchParams({
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: "json",
    autocorrect: "1",
    ...params
  });

  return fetchJSON(
    LASTFM_URL + "?" + query,
    {},
    7500
  );
}

async function quickSearch(reference, mode) {
  const warnings = [];
  const candidates = [];

  const [similarResult, artistsResult] =
    await Promise.allSettled([
      lastfm("track.getSimilar", {
        artist: reference.artist,
        track: reference.title,
        limit: "100"
      }),
      lastfm("artist.getSimilar", {
        artist: reference.artist,
        limit: "12"
      })
    ]);

  if (similarResult.status === "fulfilled") {
    const tracks =
      similarResult.value.similartracks?.track || [];

    for (const item of tracks) {
      candidates.push(createTrack(
        item.artist?.name || item.artist,
        item.name,
        Number(item.match) * 100,
        "lastfm"
      ));
    }
  } else {
    warnings.push(
      "Last.fm: " + similarResult.reason.message
    );
  }

  if (artistsResult.status === "fulfilled") {
    const artists = (
      artistsResult.value.similarartists?.artist || []
    ).slice(0, 5);

    const results = await Promise.allSettled(
      artists.map(artist =>
        lastfm("artist.getTopTracks", {
          artist: artist.name,
          limit: "12"
        })
      )
    );

    for (const result of results) {
      if (result.status !== "fulfilled") continue;

      for (
        const item of
        result.value.toptracks?.track || []
      ) {
        const popularity =
          Number(item.playcount || 0);

        const score = Math.min(
          65,
          30 + Math.log10(popularity + 1) * 5
        );

        candidates.push(createTrack(
          item.artist?.name || item.artist,
          item.name,
          score,
          "lastfm"
        ));
      }
    }
  }

  const tracks = uniqueTracks(
    candidates, reference
  );

  for (const track of tracks) {
    if (
      mode !== "mixed" &&
      normalize(track.artist) ===
      normalize(reference.artist)
    ) {
      track.rank -= 12;
    }
  }

  tracks.sort((a, b) => b.rank - a.rank);

  return {
    status: "ok",
    version: VERSION,
    phase: "quick",
    mode,
    reference,
    aiUsed: false,
    lastfmFound: candidates.filter(Boolean).length,
    tracks,
    warnings
  };
}

// ============================================
// AI — NIEZALEŻNE REKOMENDACJE
// ============================================

function buildPrompt(reference, mode) {
  const modeDescription = {
    deep:
      "Szukaj mniej oczywistych utworów. " +
      "Nie wybieraj wyłącznie największych hitów.",
    underground:
      "Preferuj mniej znanych wykonawców " +
      "i mniej popularne nagrania.",
    mixed:
      "Łącz znane i mniej znane utwory, " +
      "stawiając na podobny klimat."
  }[mode] || "";

  return `
Jesteś specjalistą od odkrywania muzyki.

Twoim zadaniem jest SAMODZIELNE znalezienie
prawdziwych utworów podobnych klimatem
do utworu wskazanego przez użytkownika.

Nie otrzymujesz listy Last.fm.
Nie ograniczaj się do podobnych wykonawców.

UTWÓR ODNIESIENIA:
${reference.artist} - ${reference.title}

DODATKOWY OPIS:
${reference.description || "Brak"}

TRYB:
${modeDescription}

ZASADY:
1. Zaproponuj maksymalnie 20 istniejących utworów.
2. Dopasuj nastrój, produkcję, tempo odczuwalne,
   energię, wokal i atmosferę.
3. Unikaj oczywistych hitów, jeśli istnieją
   lepiej dopasowane mniej znane utwory.
4. Nie wymyślaj tytułów ani wykonawców.
5. Nie powtarzaj utworów.
6. Staraj się uwzględnić różnych wykonawców.
7. Każdemu utworowi przypisz szacunkową
   ocenę dopasowania od 0 do 100.
8. Nie zawyżaj ocen. 90+ oznacza
   wyjątkowo silne przewidywane dopasowanie.
9. Nie twierdź, że odsłuchałeś nagrania.
10. Jeśli nie znasz wystarczająco wielu
    odpowiednich utworów, zwróć mniej.

Zwróć wyłącznie poprawny JSON:
{
  "tracks": [
    {
      "artist": "Nazwa wykonawcy",
      "name": "Tytuł utworu",
      "fit": 84
    }
  ]
}
`.trim();
}

function parseAIJSON(value) {
  const text = String(value || "")
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();

  try {
    return JSON.parse(text);
  } catch {}

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");

  if (start >= 0 && end > start) {
    return JSON.parse(
      text.slice(start, end + 1)
    );
  }

  throw new Error("AI nie zwróciło poprawnego JSON");
}

async function askGroq(prompt) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("Brak GROQ_API_KEY");
  }

  const model =
    process.env.GROQ_MODEL ||
    "llama-3.3-70b-versatile";

  const data = await fetchJSON(
    GROQ_URL,
    {
      method: "POST",
      headers: {
        "Authorization":
          "Bearer " + process.env.GROQ_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "Zwracaj wyłącznie poprawny JSON. " +
              "Nie dodawaj Markdown."
          },
          {
            role: "user",
            content: prompt
          }
        ],
        temperature: 0.55,
        max_tokens: 2400,
        response_format: {
          type: "json_object"
        }
      })
    },
    11000
  );

  const content =
    data.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error("Groq zwrócił pustą odpowiedź");
  }

  return {
    data: parseAIJSON(content),
    model,
    provider: "groq"
  };
}

async function askGemini(prompt) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Brak GEMINI_API_KEY");
  }

  const model =
    process.env.GEMINI_MODEL ||
    "gemini-3.5-flash-lite";

  const data = await fetchJSON(
    GEMINI_URL +
      encodeURIComponent(model) +
      ":generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key":
          process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: prompt
          }]
        }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.45,
          maxOutputTokens: 3000
        }
      })
    },
    7000
  );

  const content =
    data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("");

  if (!content) {
    throw new Error(
      "Gemini zwróciło pustą odpowiedź"
    );
  }

  return {
    data: parseAIJSON(content),
    model,
    provider: "gemini"
  };
}

async function generateAI(prompt) {
  const warnings = [];

  try {
    const result = await askGroq(prompt);
    return {...result, warnings};
  } catch (error) {
    warnings.push(
      "Groq: " + error.message
    );
  }

  try {
    const result = await askGemini(prompt);
    return {...result, warnings};
  } catch (error) {
    warnings.push(
      "Gemini: " + error.message
    );
  }

  throw new Error(
    warnings.join(" | ")
  );
}

// ============================================
// WERYFIKACJA UTWORÓW PRZEZ ITUNES
// ============================================

function cleanTitle(value) {
  return normalize(
    String(value || "")
      .replace(
        /\((?:feat|ft|featuring|remaster|remastered)[^)]*\)/ig,
        ""
      )
      .replace(
        /\[(?:feat|ft|featuring|remaster|remastered)[^\]]*\]/ig,
        ""
      )
  );
}

function matchScore(track, item) {
  const wantedArtist = normalize(track.artist);
  const foundArtist = normalize(item.artistName);

  const wantedTitle = cleanTitle(track.name);
  const foundTitle = cleanTitle(item.trackName);

  const artistMatches =
    wantedArtist === foundArtist ||
    foundArtist.startsWith(wantedArtist + " ") ||
    wantedArtist.startsWith(foundArtist + " ");

  if (!artistMatches) return -1;

  if (wantedTitle === foundTitle) return 100;

  if (
    foundTitle.startsWith(wantedTitle + " ")
  ) return 85;

  if (
    wantedTitle.startsWith(foundTitle + " ")
  ) return 75;

  return -1;
}

async function verifyTrack(track) {
  const countries = ["US", "PL"];

  for (const country of countries) {
    try {
      const query = new URLSearchParams({
        term: track.artist + " " + track.name,
        media: "music",
        entity: "song",
        country,
        limit: "35"
      });

      const data = await fetchJSON(
        "https://itunes.apple.com/search?" +
          query,
        {},
        2600
      );

      const matches = (
        data.results || []
      )
        .map(item => ({
          item,
          match: matchScore(track, item)
        }))
        .filter(entry => entry.match >= 75)
        .sort((a, b) => b.match - a.match);

      if (!matches.length) continue;

      const item = matches[0].item;

      return {
        ...track,
        album: {
          name: item.collectionName || "",
          artist:
            item.artistName || track.artist,
          artwork:
            item.artworkUrl100 || "",
          url:
            item.collectionViewUrl || ""
        }
      };
    } catch {
      // Spróbuj kolejnego katalogu.
    }
  }

  return null;
}

async function verifyTracks(tracks) {
  const results = new Array(tracks.length);
  let next = 0;

  async function worker() {
    while (next < tracks.length) {
      const index = next++;
      results[index] =
        await verifyTrack(tracks[index]);
    }
  }

  await Promise.all(
    Array.from(
      {length: Math.min(5, tracks.length)},
      worker
    )
  );

  return results.filter(Boolean);
}

// ============================================
// WYSZUKIWANIE AI
// ============================================

async function aiSearch(reference, mode) {
  const prompt = buildPrompt(reference, mode);

  const result = await generateAI(prompt);

  const raw = Array.isArray(
    result.data?.tracks
  ) ? result.data.tracks : [];

  const proposed = raw
    .slice(0, 20)
    .map(item => {
      const fit = Number(item.fit);

      const track = createTrack(
        item.artist,
        item.name,
        Number.isFinite(fit) ? fit : 50,
        result.provider
      );

      if (track) {
        track.aiFit = track.score;
        track.rank = track.score;
      }

      return track;
    })
    .filter(Boolean);

  const distinct = uniqueTracks(
    proposed, reference
  );

  // Najpierw sprawdzamy najwyżej ocenione
  // propozycje. Pozostałe można rozbudować
  // w przyszłości.
  distinct.sort(
    (a, b) => b.rank - a.rank
  );

  const checked = await verifyTracks(
    distinct.slice(0, 18)
  );

  const tracks = uniqueTracks(
    checked, reference
  ).sort((a, b) => b.rank - a.rank);

  return {
    status: "ok",
    version: VERSION,
    phase: "ai",
    mode,
    reference,
    aiUsed: true,
    provider: result.provider,
    model: result.model,
    geminiFound: proposed.length,
    geminiVerified: tracks.length,
    aiFound: proposed.length,
    aiVerified: tracks.length,
    tracks,
    warnings: result.warnings
  };
}

// ============================================
// ENDPOINT
// ============================================

export default async function handler(req, res) {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  const reference = parseReference(
    req.query.q
  );

  if (!reference) {
    return res.status(400).json({
      status: "error",
      error:
        "Pierwsza linia musi mieć format: " +
        "Wykonawca - Tytuł"
    });
  }

  const mode = [
    "deep",
    "underground",
    "mixed"
  ].includes(req.query.mode)
    ? req.query.mode
    : "deep";

  const phase =
    req.query.phase === "ai"
      ? "ai"
      : "quick";

  try {
    const result =
      phase === "ai"
        ? await aiSearch(reference, mode)
        : await quickSearch(reference, mode);

    return res.status(200).json(result);
  } catch (error) {
    return res.status(
      phase === "ai" ? 503 : 500
    ).json({
      status: "error",
      version: VERSION,
      phase,
      error:
        error.name === "AbortError"
          ? "Przekroczono limit czasu API"
          : String(error.message)
              .slice(0, 500)
    });
  }
}
