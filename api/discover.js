
const VERSION = "3.2.0";
const LASTFM = "https://ws.audioscrobbler.com/2.0/";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI = "https://generativelanguage.googleapis.com/v1beta/models/";

const norm = s => String(s || "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const key = t => norm(t.artist) + "|" + norm(t.name);

function referenceFrom(q) {
  const lines = String(q || "").slice(0, 800).split(/\r?\n/);
  const match = (lines.shift() || "").trim()
    .match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!match) return null;
  return {
    artist: match[1].trim(),
    title: match[2].trim(),
    description: lines.join(" ").trim()
  };
}

async function jsonFetch(url, options = {}, timeout = 8500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      ...options, signal: controller.signal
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

function track(artist, name, score, source, ai = false) {
  artist = String(artist || "").trim();
  name = String(name || "").trim();
  if (!artist || !name || artist.length > 120 ||
      name.length > 180) return null;

  const n = Number(score);
  const value = Math.max(0, Math.min(100,
    Number.isFinite(n) ? n : 50
  ));

  return {
    artist, name,
    score: value,
    rank: value,
    aiFit: ai ? value : null,
    sources: [source]
  };
}

function dedupe(items, reference) {
  const map = new Map();
  const original = norm(reference.artist) + "|" +
    norm(reference.title);

  for (const t of items) {
    if (!t || key(t) === original) continue;
    const k = key(t);
    if (!map.has(k)) {
      map.set(k, t);
    } else {
      const old = map.get(k);
      old.sources = [...new Set([
        ...old.sources, ...t.sources
      ])];
      old.rank = Math.max(old.rank, t.rank);
      old.score = Math.max(old.score, t.score);
      if (t.aiFit != null) old.aiFit = t.aiFit;
      if (!old.album && t.album) old.album = t.album;
    }
  }
  return [...map.values()];
}

// LAST.FM

async function lastfm(method, params) {
  if (!process.env.LASTFM_API_KEY)
    throw Error("Brak LASTFM_API_KEY");

  const query = new URLSearchParams({
    method,
    api_key: process.env.LASTFM_API_KEY,
    format: "json",
    autocorrect: "1",
    ...params
  });

  return jsonFetch(LASTFM + "?" + query, {}, 7500);
}

async function quickSearch(ref, mode) {
  const warnings = [];
  const candidates = [];

  const [similar, artists] = await Promise.allSettled([
    lastfm("track.getSimilar", {
      artist: ref.artist,
      track: ref.title,
      limit: "100"
    }),
    lastfm("artist.getSimilar", {
      artist: ref.artist,
      limit: "12"
    })
  ]);

  if (similar.status === "fulfilled") {
    for (const t of similar.value.similartracks?.track || []) {
      const x = track(
        t.artist?.name || t.artist,
        t.name,
        Number(t.match || 0) * 100,
        "lastfm"
      );
      if (x) candidates.push(x);
    }
  } else {
    warnings.push("track.getSimilar: " + similar.reason.message);
  }

  if (artists.status === "fulfilled") {
    const names = (artists.value.similarartists?.artist || [])
      .slice(0, 5).map(a => a.name).filter(Boolean);

    const results = await Promise.allSettled(
      names.map(artist => lastfm("artist.getTopTracks", {
        artist, limit: "12"
      }))
    );

    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      for (const t of result.value.toptracks?.track || []) {
        const plays = Number(t.playcount || 0);
        const score = Math.min(
          65, 28 + Math.log10(plays + 1) * 5
        );
        const x = track(
          t.artist?.name || t.artist,
          t.name, score, "lastfm"
        );
        if (x) candidates.push(x);
      }
    }
  } else {
    warnings.push("artist.getSimilar: " + artists.reason.message);
  }

  const tracks = dedupe(candidates, ref);

  if (mode !== "mixed") {
    for (const t of tracks) {
      if (norm(t.artist) === norm(ref.artist))
        t.rank = Math.max(0, t.rank - 12);
    }
  }

  tracks.sort((a, b) => b.rank - a.rank);

  return {
    status: "ok", version: VERSION,
    phase: "quick", mode, reference: ref,
    tracks, warnings,
    aiUsed: false
  };
}

// NIEZALEŻNE AI

function promptFor(ref, mode) {
  const instruction = {
    deep: "Szukaj mniej oczywistych perełek, a nie samych hitów.",
    underground: "Preferuj mniej znanych wykonawców i nagrania.",
    mixed: "Uwzględnij znane i mniej znane nagrania."
  }[mode];

  return `
Jesteś ekspertem od odkrywania muzyki.
Zaproponuj maksymalnie 20 PRAWDZIWYCH utworów
pasujących klimatem do nagrania:

${ref.artist} - ${ref.title}

Opis użytkownika:
${ref.description || "Brak dodatkowego opisu"}

Tryb: ${instruction}

Wybieraj na podstawie przewidywanego klimatu,
produkcji, nastroju, wokalu i energii, nie tylko
gatunku lub podobieństwa wykonawców.

Nie dostajesz wyników Last.fm.
Zaproponuj własne, niezależne utwory.
Nie powtarzaj utworu odniesienia.
Unikaj oczywistych hitów, jeśli znasz lepsze
i mniej oczywiste dopasowania.
Nie wymyślaj wykonawców ani tytułów.
Nie twierdź, że odsłuchałeś nagrania.

Oceniaj ostrożnie od 0 do 100.
90+ tylko przy wyjątkowo silnym
przewidywanym dopasowaniu.
Jeśli nie znasz 20 dobrych utworów,
zwróć mniej.

Odpowiedz wyłącznie JSON:
{"tracks":[
{"artist":"Wykonawca","name":"Tytuł","fit":85}
]}
`.trim();
}

function parseAI(text) {
  const clean = String(text || "").trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  try { return JSON.parse(clean); }
  catch {
    const first = clean.indexOf("{");
    const last = clean.lastIndexOf("}");
    if (first < 0 || last <= first)
      throw Error("Niepoprawny JSON AI");
    return JSON.parse(clean.slice(first, last + 1));
  }
}

async function groqAI(prompt) {
  if (!process.env.GROQ_API_KEY)
    throw Error("Brak GROQ_API_KEY");

  const model = process.env.GROQ_MODEL ||
    "llama-3.3-70b-versatile";

  const response = await jsonFetch(GROQ, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.GROQ_API_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: "Odpowiadaj wyłącznie poprawnym JSON."
        },
        {role: "user", content: prompt}
      ],
      temperature: 0.45,
      max_tokens: 2500,
      response_format: {type: "json_object"}
    })
  }, 11500);

  const content = response.choices?.[0]?.message?.content;
  if (!content) throw Error("Pusta odpowiedź Groq");

  return {
    provider: "groq",
    model,
    data: parseAI(content)
  };
}

async function geminiAI(prompt) {
  if (!process.env.GEMINI_API_KEY)
    throw Error("Brak GEMINI_API_KEY");

  const model = process.env.GEMINI_MODEL ||
    "gemini-3.5-flash-lite";

  const response = await jsonFetch(
    GEMINI + encodeURIComponent(model) + ":generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{parts: [{text: prompt}]}],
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
    ?.map(p => p.text || "").join("");

  if (!content) throw Error("Pusta odpowiedź Gemini");

  return {
    provider: "gemini",
    model,
    data: parseAI(content)
  };
}

async function generate(prompt) {
  const warnings = [];
  try {
    return {...await groqAI(prompt), warnings};
  } catch (e) {
    warnings.push("Groq: " + e.message);
  }

  try {
    return {...await geminiAI(prompt), warnings};
  } catch (e) {
    warnings.push("Gemini: " + e.message);
  }

  throw Error(warnings.join(" | "));
}

// WERYFIKACJA W KATALOGU APPLE

function cleanTitle(s) {
  return norm(String(s || "")
    .replace(/\((?:feat|ft|featuring|remaster|remastered)[^)]*\)/ig, "")
    .replace(/\[(?:feat|ft|featuring|remaster|remastered)[^\]]*\]/ig, ""));
}

function matchScore(t, item) {
  const a = norm(t.artist);
  const b = norm(item.artistName);
  const x = cleanTitle(t.name);
  const y = cleanTitle(item.trackName);

  const artistOK = a === b ||
    b.startsWith(a + " ") ||
    a.startsWith(b + " ");

  if (!artistOK) return -1;
  if (x === y) return 100;
  if (y.startsWith(x + " ")) return 85;
  if (x.startsWith(y + " ")) return 75;
  return -1;
}

async function verifyOne(t) {
  for (const country of ["US", "PL"]) {
    try {
      const params = new URLSearchParams({
        term: t.artist + " " + t.name,
        media: "music",
        entity: "song",
        country,
        limit: "40"
      });

      const data = await jsonFetch(
        "https://itunes.apple.com/search?" + params,
        {},
        2200
      );

      const best = (data.results || [])
        .map(item => ({
          item, score: matchScore(t, item)
        }))
        .filter(x => x.score >= 75)
        .sort((a, b) => b.score - a.score)[0];

      if (best) {
        return {
          ...t,
          album: {
            name: best.item.collectionName || "",
            artist: best.item.artistName || t.artist,
            artwork: best.item.artworkUrl100 || "",
            url: best.item.collectionViewUrl || ""
          }
        };
      }
    } catch {}
  }
  return null;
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
    Array.from({length: Math.min(8, items.length)}, worker)
  );

  return results.filter(Boolean);
}

async function aiSearch(ref, mode) {
  const generated = await generate(promptFor(ref, mode));

  const raw = Array.isArray(generated.data?.tracks)
    ? generated.data.tracks.slice(0, 20)
    : [];

  const proposed = dedupe(raw.map(item => {
    const value = Number(item.fit);
    return track(
      item.artist, item.name,
      Number.isFinite(value) ? value : 50,
      generated.provider, true
    );
  }), ref).sort((a, b) => b.rank - a.rank);

  const verified = await verifyAll(proposed);

  return {
    status: "ok",
    version: VERSION,
    phase: "ai",
    mode,
    reference: ref,
    provider: generated.provider,
    model: generated.model,
    aiUsed: true,
    aiFound: proposed.length,
    aiVerified: verified.length,
    tracks: verified.sort((a, b) => b.rank - a.rank),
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

  const ref = referenceFrom(req.query.q);
  if (!ref) {
    return res.status(400).json({
      status: "error",
      error: "Pierwsza linia: Wykonawca - Tytuł"
    });
  }

  const mode = ["deep", "underground", "mixed"]
    .includes(req.query.mode)
    ? req.query.mode : "deep";

  const phase = req.query.phase === "ai" ? "ai" : "quick";

  // CDN może przechowywać wyniki identycznych zapytań.
  // Ogranicza to ponowne zużywanie limitu Groq.
  res.setHeader(
    "Cache-Control",
    phase === "ai"
      ? "public, s-maxage=86400, stale-while-revalidate=604800"
      : "public, s-maxage=3600, stale-while-revalidate=86400"
  );

  try {
    const result = phase === "ai"
      ? await aiSearch(ref, mode)
      : await quickSearch(ref, mode);

    return res.status(200).json(result);
  } catch (error) {
    // Nie przechowuj błędów AI w CDN.
    res.setHeader("Cache-Control", "no-store");
    return res.status(phase === "ai" ? 503 : 500).json({
      status: "error",
      version: VERSION,
      phase,
      error: error.name === "AbortError"
        ? "Przekroczono czas odpowiedzi API"
        : String(error.message).slice(0, 400)
    });
  }
}
