
const VERSION = "3.6.0";

const LASTFM = "https://ws.audioscrobbler.com/2.0/";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI = "https://generativelanguage.googleapis.com/v1beta/models/";

const norm = value => String(value || "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/ł/g, "l")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const key = t => norm(t.artist) + "|" + norm(t.name);

function parseQuery(value) {
  const input = String(value || "").trim().slice(0, 1600);
  if (!input) return null;

  const lines = input.split(/\r?\n/);
  const first = lines[0].trim();

  const match = first.match(/^(.+?)\s+[-–—]\s+(.+)$/);

  if (match) {
    return {
      type: "track",
      artist: match[1].trim(),
      title: match[2].trim(),
      description: lines.slice(1).join("\n").trim(),
      input
    };
  }

  return {
    type: "vibe",
    artist: "",
    title: "",
    description: input,
    input
  };
}

async function jsonFetch(url, options = {}, timeout = 8500) {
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
      error.httpStatus = response.status;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

function makeTrack(artist, name, fit, source, ai = false) {
  artist = String(artist || "").trim();
  name = String(name || "").trim();

  if (!artist || !name ||
      artist.length > 120 || name.length > 180) {
    return null;
  }

  const number = Number(fit);
  const score = Math.max(
    0,
    Math.min(100, Number.isFinite(number) ? number : 50)
  );

  return {
    artist,
    name,
    score,
    rank: score,
    aiFit: ai ? score : null,
    sources: [source],
    verified: false
  };
}

function dedupe(items, query) {
  const map = new Map();

  const reference = query.type === "track"
    ? norm(query.artist) + "|" + norm(query.title)
    : "";

  for (const item of items) {
    if (!item) continue;

    const k = key(item);
    if (k === reference) continue;

    if (!map.has(k)) {
      map.set(k, {...item});
    } else {
      const old = map.get(k);

      old.sources = [
        ...new Set([
          ...(old.sources || []),
          ...(item.sources || [])
        ])
      ];

      old.rank = Math.max(old.rank, item.rank);
      old.score = Math.max(old.score, item.score);

      if (item.aiFit != null) old.aiFit = item.aiFit;
      if (item.album && !old.album) old.album = item.album;
      if (item.verified) old.verified = true;
    }
  }

  return [...map.values()];
}

// LAST.FM

async function lastfm(method, params) {
  if (!process.env.LASTFM_API_KEY) {
    throw Error("Brak LASTFM_API_KEY");
  }

  const query = new URLSearchParams({
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: "json",
    autocorrect: "1",
    ...params
  });

  return jsonFetch(LASTFM + "?" + query, {}, 7500);
}

async function quickSearch(query, mode) {
  if (query.type !== "track") {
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
    for (const t of similar.value.similartracks?.track || []) {
      const item = makeTrack(
        t.artist?.name || t.artist,
        t.name,
        Number(t.match || 0) * 100,
        "lastfm"
      );

      if (item) candidates.push(item);
    }
  }

  if (artists.status === "fulfilled") {
    const names = (
      artists.value.similarartists?.artist || []
    )
      .slice(0, 5)
      .map(a => a.name)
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

      for (const t of result.value.toptracks?.track || []) {
        const plays = Number(t.playcount || 0);

        const score = Math.min(
          65,
          28 + Math.log10(plays + 1) * 5
        );

        const item = makeTrack(
          t.artist?.name || t.artist,
          t.name,
          score,
          "lastfm"
        );

        if (item) candidates.push(item);
      }
    }
  }

  const tracks = dedupe(candidates, query);

  for (const t of tracks) {
    if (mode !== "mixed" &&
        norm(t.artist) === norm(query.artist)) {
      t.rank = Math.max(0, t.rank - 12);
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

// GROQ — NOWY PROMPT

function promptFor(query, mode) {
  const context = query.type === "track"
    ? `
UTWÓR ODNIESIENIA:
${query.artist} - ${query.title}

DODATKOWY OPIS:
${query.description || "Brak"}
`
    : `
OPIS UŻYTKOWNIKA:
${query.description}

Użytkownik opisuje klimat, gatunek lub podaje
przykładowych wykonawców i utwory.
`;

  const modeRules = {
    deep: `
TRYB: UKRYTE PEREŁKI

Szukaj mniej oczywistych nagrań.
Znany wykonawca jest dopuszczalny, jeśli
konkretny utwór jest mało znany.

Unikaj najpopularniejszych hitów.
Priorytetem jest odkrywanie czegoś nowego.
`,
    underground: `
TRYB: UNDERGROUND — ŚCISŁY

To nie jest zwykłe wyszukiwanie podobnego gatunku.

Zasady:
1. Wybieraj przede wszystkim niszowych,
   mało rozpoznawalnych wykonawców.
2. Nie proponuj gwiazd mainstreamu danego
   rynku muzycznego.
3. Nie zastępuj niszowych artystów znanymi
   wykonawcami o podobnym gatunku.
4. Rozpoznawalność oceniaj względem sceny,
   kraju i gatunku wskazanego przez użytkownika.
5. Jeżeli użytkownik podaje niszowe przykłady,
   szukaj wykonawców z podobnej sceny i o
   podobnym brzmieniu.
6. Nie uznawaj artysty za underground tylko
   dlatego, że nagrał mniej popularny utwór.
7. Jeżeli nie znasz wystarczająco wielu
   wiarygodnych niszowych utworów, zwróć mniej.

Dla polskiego undergroundowego rapu nie
podawaj najbardziej rozpoznawalnych gwiazd
polskiego rapu jako odpowiedników niszowych
artystów.

Wymóg niszowości jest równie ważny jak
dopasowanie brzmienia.
`,
    mixed: `
TRYB: WSZYSTKO

Możesz proponować zarówno znanych, jak i
niszowych wykonawców.

Najważniejsze jest podobieństwo muzyczne,
nie popularność.
`
  }[mode];

  return `
Jesteś wyspecjalizowanym ekspertem od
odkrywania muzyki, także małych lokalnych scen.

Twoim zadaniem jest znajdowanie PRAWDZIWYCH
utworów, które użytkownik mógłby polubić.

${context}

${modeRules}

NAJWAŻNIEJSZE KRYTERIA:

1. BRZMIENIE I PRODUKCJA
   Instrumental, tekstury, efekty, bas,
   perkusja, przestrzeń, charakter miksu.

2. WOKAL
   Sposób śpiewania lub rapowania,
   barwa, ekspresja, użycie efektów.

3. ATMOSFERA
   Emocje, nastrój, energia i klimat.

4. SCENA MUZYCZNA
   Język, środowisko artystyczne,
   podobne stylistycznie nisze.

5. GATUNEK
   Sam wspólny gatunek nie wystarcza.
   To kryterium pomocnicze.

Nie proponuj wykonawcy tylko dlatego,
że jest znany z tego samego gatunku.

Jeżeli użytkownik podaje kilku wykonawców,
szukaj wspólnych cech ich BRZMIENIA,
a nie tylko wspólnej etykiety gatunkowej.

Nie zakładaj, że wszyscy wykonawcy
z danego kraju brzmią podobnie.

Nie wymyślaj wykonawców ani tytułów.
Nie twierdź, że odsłuchałeś nagrania.
Nie powtarzaj utworu odniesienia.
Nie podawaj alternatywnych zapisów
tego samego nagrania.

Zaproponuj maksymalnie 20 utworów.

Dla każdego oceń:
- fit: przewidywane dopasowanie muzyczne 0-100
- obscurity: szacunkową niszowość wykonawcy 0-100,
  gdzie 100 oznacza bardzo niszowego wykonawcę

Obie oceny są szacunkowe, nie są
rzeczywistymi statystykami odsłuchań.

W trybie underground preferuj obscurity >= 75.
Nie zawyżaj obscurity znanym wykonawcom.

Nie przyznawaj fit >= 90 bez bardzo
silnego przewidywanego dopasowania.

Odpowiedz WYŁĄCZNIE JSON:

{
  "tracks": [
    {
      "artist": "Wykonawca",
      "name": "Tytuł",
      "fit": 85,
      "obscurity": 90
    }
  ]
}
`.trim();
}

function parseAI(text) {
  const clean = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");

  try {
    return JSON.parse(clean);
  } catch {
    const first = clean.indexOf("{");
    const last = clean.lastIndexOf("}");

    if (first < 0 || last <= first) {
      throw Error("Niepoprawny JSON AI");
    }

    return JSON.parse(clean.slice(first, last + 1));
  }
}

async function groqAI(prompt) {
  if (!process.env.GROQ_API_KEY) {
    throw Error("Brak GROQ_API_KEY");
  }

  const model =
    process.env.GROQ_MODEL || "openai/gpt-oss-120b";

  const response = await jsonFetch(
    GROQ,
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + process.env.GROQ_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "Jesteś ekspertem muzycznym. " +
              "Odpowiadaj wyłącznie poprawnym JSON."
          },
          {
            role: "user",
            content: prompt
          }
        ],
        temperature: 0.45,
        max_tokens: 3000,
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
    throw Error("Pusta odpowiedź Groq");
  }

  return {
    provider: "groq",
    model,
    data: parseAI(content)
  };
}

async function geminiAI(prompt) {
  if (!process.env.GEMINI_API_KEY) {
    throw Error("Brak GEMINI_API_KEY");
  }

  const model =
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  const response = await jsonFetch(
    GEMINI + encodeURIComponent(model) + ":generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [
          {parts: [{text: prompt}]}
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.4,
          maxOutputTokens: 3500
        }
      })
    },
    7500
  );

  const content = response.candidates?.[0]?.content?.parts
    ?.map(p => p.text || "")
    .join("");

  if (!content) {
    throw Error("Pusta odpowiedź Gemini");
  }

  return {
    provider: "gemini",
    model,
    data: parseAI(content)
  };
}

async function generate(prompt) {
  const warnings = [];

  try {
    return {
      ...await groqAI(prompt),
      warnings
    };
  } catch (error) {
    warnings.push("Groq: " + error.message);
  }

  try {
    return {
      ...await geminiAI(prompt),
      warnings
    };
  } catch (error) {
    warnings.push("Gemini: " + error.message);
  }

  throw Error(warnings.join(" | "));
}

// WERYFIKACJA W APPLE MUSIC

function cleanTitle(value) {
  return norm(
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
  const a = norm(track.artist);
  const b = norm(item.artistName);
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

async function verifyOne(track) {
  for (const country of ["US", "PL"]) {
    try {
      const params = new URLSearchParams({
        term: track.artist + " " + track.name,
        media: "music",
        entity: "song",
        country,
        limit: "40"
      });

      const data = await jsonFetch(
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
          verified: true,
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

  return {
    ...track,
    verified: false
  };
}

async function verifyAll(items) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await verifyOne(items[index]);
    }
  }

  await Promise.all(
    Array.from(
      {length: Math.min(8, items.length)},
      worker
    )
  );

  return results.filter(Boolean);
}

// KOŃCOWA OCENA

function scoreAITrack(item, mode) {
  const fit = Math.max(
    0,
    Math.min(100, Number(item.fit) || 0)
  );

  const obscurity = Math.max(
    0,
    Math.min(100, Number(item.obscurity) || 0)
  );

  let rank;

  if (mode === "underground") {
    // Silniejszy wpływ niszowości.
    rank = fit * 0.65 + obscurity * 0.35;

    // Model sam ocenia niszowość, więc
    // to filtr heurystyczny, nie gwarancja.
    if (obscurity < 65) {
      rank -= 35;
    }
  } else if (mode === "deep") {
    rank = fit * 0.85 + obscurity * 0.15;
  } else {
    rank = fit;
  }

  return {fit, obscurity, rank};
}

async function aiSearch(query, mode) {
  const generated = await generate(promptFor(query, mode));

  const raw = Array.isArray(generated.data?.tracks)
    ? generated.data.tracks.slice(0, 20)
    : [];

  const proposed = dedupe(
    raw.map(item => {
      const scores = scoreAITrack(item, mode);

      // W trybie underground odrzucamy
      // propozycje uznane przez model
      // za zbyt popularne.
      if (mode === "underground" &&
          scores.obscurity < 65) {
        return null;
      }

      const track = makeTrack(
        item.artist,
        item.name,
        scores.fit,
        generated.provider,
        true
      );

      if (!track) return null;

      track.obscurity = scores.obscurity;
      track.rank = scores.rank;

      return track;
    }),
    query
  ).sort((a, b) => b.rank - a.rank);

  const checked = await verifyAll(proposed);

  // Potwierdzone utwory dostają mały bonus.
  // Niepotwierdzonych nie usuwamy.
  for (const track of checked) {
    if (track.verified) {
      track.rank += 2;
    }
  }

  checked.sort((a, b) => b.rank - a.rank);

  return {
    status: "ok",
    version: VERSION,
    phase: "ai",
    mode,
    searchType: query.type,
    provider: generated.provider,
    model: generated.model,
    aiUsed: true,
    aiFound: proposed.length,
    aiVerified: checked.filter(t => t.verified).length,
    tracks: checked,
    warnings: generated.warnings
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

  res.setHeader(
    "Cache-Control",
    phase === "ai"
      ? "public, s-maxage=86400, stale-while-revalidate=604800"
      : "public, s-maxage=3600, stale-while-revalidate=86400"
  );

  try {
    const result = phase === "ai"
      ? await aiSearch(query, mode)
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
        ? "Przekroczono czas odpowiedzi API"
        : String(error.message).slice(0, 400)
    });
  }
}
