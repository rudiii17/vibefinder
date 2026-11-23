
const VERSION = "3.4.0";

const LASTFM_URL = "https://ws.audioscrobbler.com/2.0/";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/";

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
  return normalize(track.artist) + "|" + normalize(track.name);
}

function parseQuery(input) {
  const q = String(input || "").trim().slice(0, 1000);
  if (!q) return null;

  const lines = q.split(/\r?\n/);
  const first = lines[0].trim();

  // Rozpoznaj utwór tylko przy wyraźnym separatorze
  // "Wykonawca - Tytuł".
  const match = first.match(/^(.+?)\s+[-–—]\s+(.+)$/);

  if (match) {
    return {
      type: "track",
      artist: match[1].trim(),
      title: match[2].trim(),
      description: lines.slice(1).join(" ").trim(),
      query: q
    };
  }

  return {
    type: "vibe",
    artist: "",
    title: "",
    description: q,
    query: q
  };
}

async function fetchJSON(url, options = {}, timeout = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = new Error(
        data.error?.message || `HTTP ${response.status}`
      );
      error.status = response.status;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

function makeTrack(artist, name, score, source, ai = false) {
  artist = String(artist || "").trim();
  name = String(name || "").trim();

  if (!artist || !name ||
      artist.length > 120 || name.length > 180) {
    return null;
  }

  const numeric = Number(score);
  const rating = Math.max(
    0,
    Math.min(100, Number.isFinite(numeric) ? numeric : 50)
  );

  return {
    artist,
    name,
    score: rating,
    rank: rating,
    aiFit: ai ? rating : null,
    sources: [source]
  };
}

function deduplicate(tracks, query) {
  const map = new Map();

  const referenceKey = query.type === "track"
    ? normalize(query.artist) + "|" + normalize(query.title)
    : "";

  for (const track of tracks) {
    if (!track) continue;

    const k = trackKey(track);
    if (k === referenceKey) continue;

    if (!map.has(k)) {
      map.set(k, {...track});
      continue;
    }

    const existing = map.get(k);

    existing.sources = [
      ...new Set([
        ...(existing.sources || []),
        ...(track.sources || [])
      ])
    ];

    existing.score = Math.max(
      existing.score || 0,
      track.score || 0
    );

    existing.rank = Math.max(
      existing.rank || 0,
      track.rank || 0
    );

    if (track.aiFit != null) {
      existing.aiFit = track.aiFit;
    }

    if (!existing.album && track.album) {
      existing.album = track.album;
    }
  }

  return [...map.values()];
}

// LAST.FM — TYLKO DLA KONKRETNEGO UTWORU

async function lastfm(method, params) {
  const apiKey = process.env.LASTFM_API_KEY;

  if (!apiKey) {
    throw Error("Brak LASTFM_API_KEY");
  }

  const query = new URLSearchParams({
    method,
    api_key: apiKey,
    format: "json",
    autocorrect: "1",
    ...params
  });

  return fetchJSON(LASTFM_URL + "?" + query, {}, 7500);
}

async function quickSearch(query, mode) {
  if (query.type === "vibe") {
    return {
      status: "ok",
      version: VERSION,
      phase: "quick",
      searchType: "vibe",
      tracks: [],
      skipped: true
    };
  }

  const candidates = [];

  const [similar, artists] = await Promise.allSettled([
    lastfm("track.getSimilar", {
      artist: query.artist,
      track: query.title,
      limit: "100"
    }),
    lastfm("artist.getSimilar", {
      artist: query.artist,
      limit: "12"
    })
  ]);

  if (similar.status === "fulfilled") {
    for (const item of similar.value.similartracks?.track || []) {
      const track = makeTrack(
        item.artist?.name || item.artist,
        item.name,
        Number(item.match || 0) * 100,
        "lastfm"
      );

      if (track) candidates.push(track);
    }
  }

  if (artists.status === "fulfilled") {
    const names = (
      artists.value.similarartists?.artist || []
    )
      .slice(0, 5)
      .map(item => item.name)
      .filter(Boolean);

    const results = await Promise.allSettled(
      names.map(artist =>
        lastfm("artist.getTopTracks", {
          artist,
          limit: "12"
        })
      )
    );

    for (const result of results) {
      if (result.status !== "fulfilled") continue;

      for (const item of result.value.toptracks?.track || []) {
        const plays = Number(item.playcount || 0);
        const score = Math.min(
          65,
          28 + Math.log10(plays + 1) * 5
        );

        const track = makeTrack(
          item.artist?.name || item.artist,
          item.name,
          score,
          "lastfm"
        );

        if (track) candidates.push(track);
      }
    }
  }

  const tracks = deduplicate(candidates, query);

  if (mode !== "mixed") {
    for (const track of tracks) {
      if (normalize(track.artist) === normalize(query.artist)) {
        track.rank = Math.max(0, track.rank - 12);
      }
    }
  }

  tracks.sort((a, b) => b.rank - a.rank);

  return {
    status: "ok",
    version: VERSION,
    phase: "quick",
    searchType: "track",
    tracks,
    skipped: false
  };
}

// PROMPT AI

function createPrompt(query, mode, feedback) {
  const modeText = {
    deep:
      "Szukaj ukrytych perełek i mniej oczywistych utworów.",
    underground:
      "Preferuj underground, mniej znanych wykonawców i mniej popularne utwory.",
    mixed:
      "Łącz popularne i mniej znane utwory."
  }[mode];

  const context = query.type === "track"
    ? `
UTWÓR ODNIESIENIA:
${query.artist} - ${query.title}

DODATKOWY OPIS:
${query.description || "Brak"}
`
    : `
OPIS KLIMATU UŻYTKOWNIKA:
${query.description}

Użytkownik nie podał konkretnego utworu.
Zinterpretuj opis jako klimat, gatunek, sytuację,
nastrój oraz ewentualnych przykładowych wykonawców.
Wykonawcy wymienieni w opisie są inspiracją,
nie ograniczaj rekomendacji wyłącznie do nich.
`;

  const positives = (feedback?.liked || [])
    .slice(0, 8)
    .map(t => `${t.artist} - ${t.name}`);

  const negatives = (feedback?.rejected || [])
    .slice(0, 8)
    .map(t => `${t.artist} - ${t.name}`);

  const feedbackText =
    positives.length || negatives.length
      ? `
OCENY UŻYTKOWNIKA DLA PODOBNEGO WYSZUKIWANIA:
Pasowały: ${positives.join("; ") || "brak"}
Nie pasowały: ${negatives.join("; ") || "brak"}

Uwzględnij te oceny przy doborze nowych propozycji.
Nie powtarzaj odrzuconych utworów.
`
      : "";

  return `
Jesteś ekspertem od odkrywania muzyki.
Dobierasz PRAWDZIWE utwory na podstawie klimatu,
produkcji, nastroju, wokalu, tempa i energii.

${context}

TRYB:
${modeText}

${feedbackText}

Zaproponuj maksymalnie 20 utworów.
Szukaj trafnych, także mniej oczywistych odkryć.
Nie ograniczaj się do tych samych wykonawców.
Nie wymyślaj tytułów ani wykonawców.
Nie twierdź, że odsłuchałeś nagrania.
Nie powtarzaj utworu odniesienia.

Przyznaj szacunkowe dopasowanie od 0 do 100.
90+ przyznawaj tylko przy wyjątkowo dobrym dopasowaniu.
Jeżeli znasz mniej niż 20 trafnych utworów,
zwróć mniej.

Odpowiedz wyłącznie poprawnym JSON:
{"tracks":[
{"artist":"Wykonawca","name":"Tytuł","fit":85}
]}
`.trim();
}

function parseAIResponse(content) {
  const cleaned = String(content || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start < 0 || end <= start) {
      throw Error("AI nie zwróciło poprawnego JSON");
    }

    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

// GROQ — GŁÓWNY MODEL

async function groqGenerate(prompt) {
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    throw Error("Brak GROQ_API_KEY");
  }

  const model =
    process.env.GROQ_MODEL || "openai/gpt-oss-120b";

  const response = await fetchJSON(
    GROQ_URL,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "Jesteś ekspertem muzycznym. Odpowiadasz wyłącznie poprawnym JSON."
          },
          {
            role: "user",
            content: prompt
          }
        ],
        temperature: 0.45,
        max_completion_tokens: 3500,
        response_format: {
          type: "json_object"
        }
      })
    },
    16000
  );

  const content =
    response.choices?.[0]?.message?.content;

  if (!content) {
    throw Error("Groq zwrócił pustą odpowiedź");
  }

  return {
    provider: "groq",
    model,
    data: parseAIResponse(content)
  };
}

// GEMINI — ZAPASOWY MODEL

async function geminiGenerate(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    throw Error("Brak GEMINI_API_KEY");
  }

  const model =
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  const response = await fetchJSON(
    GEMINI_URL +
      encodeURIComponent(model) +
      ":generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [
          {parts: [{text: prompt}]}
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.4,
          maxOutputTokens: 3000
        }
      })
    },
    6500
  );

  const content = response.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("");

  if (!content) {
    throw Error("Gemini zwróciło pustą odpowiedź");
  }

  return {
    provider: "gemini",
    model,
    data: parseAIResponse(content)
  };
}

async function generate(prompt) {
  try {
    return await groqGenerate(prompt);
  } catch (groqError) {
    try {
      return await geminiGenerate(prompt);
    } catch (geminiError) {
      throw Error(
        "Groq: " + groqError.message +
        " | Gemini: " + geminiError.message
      );
    }
  }
}

// WERYFIKACJA UTWORÓW W APPLE MUSIC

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
  const a = normalize(track.artist);
  const b = normalize(item.artistName);
  const x = cleanTitle(track.name);
  const y = cleanTitle(item.trackName);

  const artistOK =
    a === b ||
    b.startsWith(a + " ") ||
    a.startsWith(b + " ");

  if (!artistOK) return -1;
  if (x === y) return 100;
  if (y.startsWith(x + " ")) return 85;
  if (x.startsWith(y + " ")) return 75;

  return -1;
}

async function verifyTrack(track) {
  for (const country of ["US", "PL"]) {
    try {
      const params = new URLSearchParams({
        term: track.artist + " " + track.name,
        media: "music",
        entity: "song",
        country,
        limit: "40"
      });

      const data = await fetchJSON(
        "https://itunes.apple.com/search?" + params,
        {},
        2500
      );

      const best = (data.results || [])
        .map(item => ({
          item,
          score: matchScore(track, item)
        }))
        .filter(x => x.score >= 75)
        .sort((a, b) => b.score - a.score)[0];

      if (best) {
        return {
          ...track,
          album: {
            name: best.item.collectionName || "",
            artist: best.item.artistName || track.artist,
            artwork: best.item.artworkUrl100 || "",
            url: best.item.collectionViewUrl || ""
          }
        };
      }
    } catch {}
  }

  return null;
}

async function verifyTracks(tracks) {
  const results = new Array(tracks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tracks.length) {
      const index = cursor++;
      results[index] = await verifyTrack(tracks[index]);
    }
  }

  await Promise.all(
    Array.from(
      {length: Math.min(8, tracks.length)},
      () => worker()
    )
  );

  return results.filter(Boolean);
}

async function aiSearch(query, mode, feedback) {
  const prompt = createPrompt(query, mode, feedback);
  const generated = await generate(prompt);

  const raw = Array.isArray(generated.data?.tracks)
    ? generated.data.tracks.slice(0, 20)
    : [];

  const proposed = deduplicate(
    raw.map(item =>
      makeTrack(
        item.artist,
        item.name,
        Number(item.fit),
        generated.provider,
        true
      )
    ),
    query
  );

  const verified = await verifyTracks(proposed);

  return {
    status: "ok",
    version: VERSION,
    phase: "ai",
    searchType: query.type,
    provider: generated.provider,
    model: generated.model,
    aiFound: proposed.length,
    aiVerified: verified.length,
    tracks: verified.sort(
      (a, b) => b.rank - a.rank
    )
  };
}

// ENDPOINT

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  const query = parseQuery(req.query.q);

  if (!query) {
    return res.status(400).json({
      status: "error",
      error: "Wpisz utwór lub opisz klimat."
    });
  }

  const mode = ["deep", "underground", "mixed"]
    .includes(req.query.mode)
    ? req.query.mode
    : "deep";

  const phase =
    req.query.phase === "ai" ? "ai" : "quick";

  // Oceny nie są jeszcze przekazywane do API w tej wersji.
  // Wyszukiwanie działa bez nich.
  const feedback = {liked: [], rejected: []};

  res.setHeader(
    "Cache-Control",
    phase === "ai"
      ? "public, s-maxage=86400, stale-while-revalidate=604800"
      : "public, s-maxage=3600, stale-while-revalidate=86400"
  );

  try {
    const result = phase === "ai"
      ? await aiSearch(query, mode, feedback)
      : await quickSearch(query, mode);

    return res.status(200).json(result);

  } catch (error) {
    res.setHeader("Cache-Control", "no-store");

    return res.status(
      phase === "ai" ? 503 : 500
    ).json({
      status: "error",
      version: VERSION,
      phase,
      error: error.name === "AbortError"
        ? "Przekroczono czas odpowiedzi"
        : String(error.message).slice(0, 400)
    });
  }
}
