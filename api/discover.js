
const LF = "https://ws.audioscrobbler.com/2.0/";
const GM = "https://generativelanguage.googleapis.com/v1beta/models/";

const clean = s => String(s || "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").trim();

const id = t => clean(t.artist) + "|" + clean(t.name);

async function request(url, options = {}, timeout = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      ...options, signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error?.message || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function reference(q) {
  const lines = String(q || "").slice(0, 700).split(/\r?\n/);
  const match = lines.shift().trim().match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!match) return null;
  return {
    artist: match[1].trim(),
    title: match[2].trim(),
    description: lines.join(" ").trim()
  };
}

async function lastfm(method, values) {
  if (!process.env.LASTFM_API_KEY) throw Error("Brak LASTFM_API_KEY");
  return request(LF + "?" + new URLSearchParams({
    method, api_key: process.env.LASTFM_API_KEY,
    format: "json", autocorrect: "1", ...values
  }), {}, 8500);
}

function track(artist, name, score, source) {
  artist = String(artist || "").trim();
  name = String(name || "").trim();
  if (!artist || !name || artist.length > 120 || name.length > 180)
    return null;
  return {
    artist, name, score: Math.max(0, Math.min(100, Number(score) || 0)),
    sources: [source], aiFit: null
  };
}

function combine(items, ref) {
  const found = new Map();
  for (const t of items) {
    if (!t || id(t) === clean(ref.artist) + "|" + clean(ref.title))
      continue;
    const k = id(t);
    if (!found.has(k)) found.set(k, t);
    else {
      const old = found.get(k);
      old.score = Math.max(old.score, t.score);
      old.aiFit = old.aiFit == null ? t.aiFit : old.aiFit;
      old.sources = [...new Set([...old.sources, ...t.sources])];
      if (!old.album && t.album) old.album = t.album;
    }
  }
  return [...found.values()];
}

async function quick(ref, mode) {
  const warnings = [];
  const [similar, artists] = await Promise.allSettled([
    lastfm("track.getSimilar", {
      artist: ref.artist, track: ref.title, limit: "100"
    }),
    lastfm("artist.getSimilar", {
      artist: ref.artist, limit: "15"
    })
  ]);

  const list = [];
  if (similar.status === "fulfilled") {
    for (const t of similar.value.similartracks?.track || []) {
      list.push(track(
        t.artist?.name || t.artist, t.name,
        Number(t.match) * 100, "lastfm"
      ));
    }
  } else warnings.push("Last.fm: " + similar.reason.message);

  if (artists.status === "fulfilled") {
    const names = (artists.value.similarartists?.artist || []).slice(0, 5);
    const top = await Promise.allSettled(names.map(a =>
      lastfm("artist.getTopTracks", {artist: a.name, limit: "12"})
    ));
    for (const result of top) {
      if (result.status !== "fulfilled") continue;
      for (const t of result.value.toptracks?.track || []) {
        list.push(track(
          t.artist?.name || t.artist, t.name,
          Math.min(65, 30 + Math.log10(Number(t.playcount || 0) + 1) * 5),
          "lastfm"
        ));
      }
    }
  }

  const tracks = combine(list, ref);
  for (const t of tracks) {
    t.rank = t.score;
    if (mode !== "mixed" && clean(t.artist) === clean(ref.artist))
      t.rank -= 12;
  }
  tracks.sort((a, b) => b.rank - a.rank);

  return {
    status: "ok", version: "3.0.0", phase: "quick",
    reference: ref, mode, aiUsed: false,
    tracks, warnings, lastfmFound: list.filter(Boolean).length
  };
}

function parseGemini(text) {
  const s = String(text || "").replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "").trim();
  try { return JSON.parse(s); } catch {}
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(s.slice(start, end + 1));
  throw Error("Gemini zwróciło niepoprawny JSON");
}

async function generate(prompt) {
  if (!process.env.GEMINI_API_KEY) throw Error("Brak GEMINI_API_KEY");

  const models = [
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    ...String(process.env.GEMINI_FALLBACK_MODEL || "")
      .split(",").map(x => x.trim()).filter(Boolean)
  ].filter((x, i, a) => a.indexOf(x) === i).slice(0, 2);

  let lastError;
  for (const model of models) {
    try {
      const result = await request(
        GM + encodeURIComponent(model) + ":generateContent",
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
              temperature: 0.55,
              maxOutputTokens: 4096
            }
          })
        },
        8000
      );

      const content = result.candidates?.[0]?.content?.parts
        ?.map(p => p.text || "").join("");

      if (!content) throw Error("Gemini nie zwróciło treści");
      return {data: parseGemini(content), model};
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || Error("Brak odpowiedzi Gemini");
}

async function verifyOne(t) {
  try {
    const params = new URLSearchParams({
      term: `${t.artist} ${t.name}`,
      media: "music", entity: "song",
      country: "US", limit: "25"
    });
    const data = await request(
      "https://itunes.apple.com/search?" + params,
      {}, 4000
    );
    const result = (data.results || []).find(x => {
      const a = clean(x.artistName), b = clean(x.trackName);
      const wantedA = clean(t.artist), wantedB = clean(t.name);
      return (a === wantedA || a.startsWith(wantedA + " ")) &&
        (b === wantedB || b.startsWith(wantedB + " "));
    });
    if (!result) return null;
    return {
      ...t,
      album: {
        name: result.collectionName || "",
        artist: result.artistName || t.artist,
        artwork: result.artworkUrl100 || "",
        url: result.collectionViewUrl || ""
      }
    };
  } catch {
    return null;
  }
}

async function ai(ref, mode) {
  const prompt = `Jesteś ekspertem od odkrywania muzyki.
SAMODZIELNIE zaproponuj 20-25 istniejących utworów.
Nie otrzymujesz żadnej listy z Last.fm.
Utwór odniesienia: ${ref.artist} - ${ref.title}
Opis użytkownika: ${ref.description || "brak"}
Tryb: ${mode}
deep = mniej oczywiste utwory;
underground = mniej znani wykonawcy;
mixed = szeroki wybór.

Wybieraj na podstawie podobnego klimatu, produkcji,
wokalu, instrumentów, nastroju i energii, a nie tylko gatunku.
Nie wymyślaj piosenek. Nie powtarzaj wykonawców bez potrzeby.
Oceń każde dopasowanie konserwatywnie od 0 do 100.
90+ rezerwuj dla wyjątkowo silnego podobieństwa.
Nie udawaj znajomości brzmienia utworów, których nie znasz.
Zwróć wyłącznie JSON:
{"tracks":[{"artist":"Wykonawca","name":"Tytuł","fit":85}]}`;

  const {data, model} = await generate(prompt);
  const proposed = (Array.isArray(data.tracks) ? data.tracks : [])
    .slice(0, 25)
    .map(t => {
      const x = track(t.artist, t.name, t.fit, "gemini");
      if (x) {
        x.aiFit = Math.max(0, Math.min(100, Number(t.fit) || 0));
        x.rank = x.aiFit;
      }
      return x;
    })
    .filter(Boolean);

  // Ograniczona liczba weryfikacji, maksymalnie 4 równolegle.
  const confirmed = [];
  let cursor = 0;
  async function worker() {
    while (cursor < proposed.length) {
      const t = proposed[cursor++];
      const verified = await verifyOne(t);
      if (verified) confirmed.push(verified);
    }
  }
  await Promise.all(Array.from({length: 4}, worker));

  const tracks = combine(confirmed, ref)
    .sort((a, b) => b.rank - a.rank);

  return {
    status: "ok", version: "3.0.0", phase: "ai",
    reference: ref, mode, model, aiUsed: true,
    geminiFound: proposed.length,
    geminiVerified: tracks.length,
    tracks, warnings: []
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET")
    return res.status(405).json({error: "Method not allowed"});

  const ref = reference(req.query.q);
  if (!ref)
    return res.status(400).json({
      error: "Pierwsza linia: Wykonawca - Tytuł"
    });

  const mode = ["deep", "underground", "mixed"].includes(req.query.mode)
    ? req.query.mode : "deep";
  const phase = req.query.phase === "ai" ? "ai" : "quick";

  try {
    const data = phase === "ai"
      ? await ai(ref, mode)
      : await quick(ref, mode);
    return res.status(200).json(data);
  } catch (error) {
    return res.status(phase === "ai" ? 503 : 500).json({
      status: "error", phase,
      error: error.name === "AbortError"
        ? "Przekroczono limit czasu odpowiedzi API"
        : error.message
    });
  }
}
