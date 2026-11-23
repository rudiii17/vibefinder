
const VERSION = "3.7.0";

const GROQ_MODEL =
  process.env.GROQ_MODEL || "openai/gpt-oss-120b";

const norm = s => String(s || "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/ł/g, "l")
  .toLowerCase()
  .replace(/\s*[\[(](feat\.?|ft\.?|remaster|radio edit)[^\])]*[\])]/gi, "")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const key = t => norm(t.artist) + "|" + norm(t.name);

const clamp = (n, a = 0, b = 100) =>
  Math.max(a, Math.min(b, Number(n) || 0));

async function fetchJSON(url, options = {}, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Error(
        data.error?.message ||
        data.message ||
        `HTTP ${response.status}`
      );
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function parseInput(q) {
  const lines = q.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const playlist = lines.some(x =>
    /^playlista:|^utwory referencyjne:/i.test(x)
  );

  const first = lines[0] || "";
  const match = !playlist
    ? first.match(/^(.+?)\s+[-–—]\s+(.+)$/)
    : null;

  const references = [];
  if (playlist) {
    let reading = false;
    for (const line of lines) {
      if (/^utwory referencyjne:/i.test(line)) {
        reading = true;
        continue;
      }
      if (/^(preferencje:|dodatkowe preferencje:|nie proponuj)/i.test(line)) {
        reading = false;
      }
      if (!reading) continue;
      const m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (m) references.push({
        artist: m[1].trim(),
        name: m[2].trim()
      });
    }
  }

  return {
    type: playlist ? "playlist" : match ? "track" : "vibe",
    reference: match
      ? {artist: match[1].trim(), name: match[2].trim()}
      : null,
    references
  };
}

function modeInstructions(mode) {
  if (mode === "underground") return `
Prefer genuinely lesser-known artists, but prioritize sonic
similarity over obscurity. Do not invent obscure releases.`;
  if (mode === "deep") return `
Favor overlooked real songs and deep cuts, including songs
by familiar artists. Popularity alone is not a negative.`;
  return `
Find the closest musical matches regardless of popularity.
Mix familiar artists' other songs with similar new artists.`;
}

// LAST.FM

async function lastfm(method, params) {
  if (!process.env.LASTFM_API_KEY) return {};
  const url = "https://ws.audioscrobbler.com/2.0/?" +
    new URLSearchParams({
      method,
      api_key: process.env.LASTFM_API_KEY,
      format: "json",
      autocorrect: "1",
      ...params
    });
  return fetchJSON(url, {}, 6500);
}

async function similarToTrack(seed, limit = 12) {
  try {
    const data = await lastfm("track.getsimilar", {
      artist: seed.artist,
      track: seed.name,
      limit: String(limit)
    });
    return (data.similartracks?.track || []).map(t => ({
      artist: t.artist?.name || "",
      name: t.name || "",
      similarity: clamp(Number(t.match) * 100),
      source: "lastfm"
    })).filter(t => t.artist && t.name);
  } catch {
    return [];
  }
}

async function similarToArtist(seed, limit = 5) {
  try {
    const data = await lastfm("artist.getsimilar", {
      artist: seed.artist,
      limit: String(limit)
    });
    const artists = (data.similarartists?.artist || [])
      .filter(a => a.name)
      .slice(0, limit);

    const results = await Promise.all(artists.map(async a => {
      try {
        const top = await lastfm("artist.gettoptracks", {
          artist: a.name,
          limit: "2"
        });
        return (top.toptracks?.track || []).map(t => ({
          artist: a.name,
          name: t.name,
          similarity: clamp(Number(a.match) * 85),
          source: "lastfm"
        }));
      } catch {
        return [];
      }
    }));

    return results.flat();
  } catch {
    return [];
  }
}

async function getLastfmCandidates(parsed) {
  if (!process.env.LASTFM_API_KEY) return [];

  let seeds = [];
  if (parsed.type === "track") {
    seeds = [parsed.reference];
  } else if (parsed.type === "playlist") {
    // Próbka z różnych miejsc playlisty.
    const refs = parsed.references;
    const positions = [0, .25, .5, .75, 1];
    seeds = positions
      .map(p => refs[Math.round(p * (refs.length - 1))])
      .filter(Boolean);
  }

  if (!seeds.length) return [];

  const uniqueSeeds = [...new Map(
    seeds.map(s => [key(s), s])
  ).values()].slice(0, 5);

  // Przetwarzamy nasiona równolegle, ale
  // Groq uruchamiamy dopiero po tym etapie.
  const batches = await Promise.all(
    uniqueSeeds.map(s => similarToTrack(s, 12))
  );

  let results = batches.flat();

  if (parsed.type === "track" && results.length < 5) {
    results.push(...await similarToArtist(parsed.reference, 5));
  }

  const merged = new Map();
  for (const t of results) {
    const k = key(t);
    const existing = merged.get(k);
    if (!existing) {
      merged.set(k, {...t, appearances: 1});
    } else {
      existing.similarity = Math.max(
        existing.similarity, t.similarity
      );
      existing.appearances++;
    }
  }

  return [...merged.values()]
    .map(t => ({
      ...t,
      similarity: clamp(
        t.similarity + Math.min(12, (t.appearances - 1) * 4)
      )
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 30);
}

// GROQ: DOSTAJE WYNIKI LAST.FM

function buildPrompt(q, parsed, mode, lastfmTracks) {
  const candidates = lastfmTracks.slice(0, 25).map((t, i) =>
    `${i + 1}. ${t.artist} - ${t.name} (Last.fm similarity ${Math.round(t.similarity)}/100)`
  ).join("\n");

  return `
You are Taster, a careful music discovery expert.

User request:
${q.slice(0, 2800)}

Search type: ${parsed.type}

Last.fm has ALREADY searched for related music.
Use these results as strong evidence of musical similarity,
especially for a specific reference song.

LAST.FM CANDIDATES:
${candidates || "No Last.fm evidence available."}

YOUR TASK:
1. Rate the musical fit of Last.fm candidates.
2. Discover additional REAL RELEASED songs.
3. Find BOTH other songs by familiar artists and
   similar songs by new artists.
4. Focus on production, mood, vocals, tempo and sonic
   character, not merely genre or nationality.
5. Do not recommend famous rappers just because
   the reference is rap.
6. Never invent an artist, song title or remix.
7. Do not recommend the user's reference tracks.
8. Do not recommend albums.

MODE:
${modeInstructions(mode)}

Return ONLY JSON:
{
  "ratings": [
    {"artist":"Artist","name":"Song","fit":91}
  ],
  "discoveries": [
    {"artist":"Artist","name":"Song","fit":88}
  ]
}

Rate up to 25 Last.fm candidates.
Suggest 18-24 additional distinct songs.
All fit scores must use ONE shared 0-100 scale.
Rate actual musical fit, not popularity.
No markdown or explanation.
`;
}

async function askGroq(q, parsed, mode, lastfmTracks) {
  if (!process.env.GROQ_API_KEY) {
    throw Error("Brak GROQ_API_KEY");
  }

  const data = await fetchJSON(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.35,
        max_completion_tokens: 4000,
        response_format: {type: "json_object"},
        messages: [
          {
            role: "system",
            content: "You are an expert music curator. Return valid JSON only."
          },
          {
            role: "user",
            content: buildPrompt(q, parsed, mode, lastfmTracks)
          }
        ]
      })
    },
    22000
  );

  let content = data.choices?.[0]?.message?.content || "{}";
  content = content.replace(/^```json\s*|^```\s*|```\s*$/g, "").trim();
  const parsedJSON = JSON.parse(content);

  const normalize = t => ({
    artist: String(t.artist || "").trim(),
    name: String(t.name || t.title || "").trim(),
    aiFit: clamp(t.fit ?? t.aiFit ?? 70)
  });

  return {
    ratings: (Array.isArray(parsedJSON.ratings)
      ? parsedJSON.ratings : []).map(normalize)
      .filter(t => t.artist && t.name),
    discoveries: (Array.isArray(parsedJSON.discoveries)
      ? parsedJSON.discoveries : []).map(normalize)
      .filter(t => t.artist && t.name)
  };
}

// JEDEN WSPÓLNY RANKING

function combineCandidates(lastfmTracks, groqResult, parsed) {
  const merged = new Map();

  for (const t of lastfmTracks) {
    merged.set(key(t), {
      ...t,
      aiFit: null,
      fromLastfm: true,
      fromGroq: false
    });
  }

  for (const t of groqResult.ratings) {
    const existing = merged.get(key(t));
    if (existing) existing.aiFit = t.aiFit;
  }

  for (const t of groqResult.discoveries) {
    const k = key(t);
    const existing = merged.get(k);
    if (existing) {
      existing.aiFit = t.aiFit;
      existing.fromGroq = true;
    } else {
      merged.set(k, {
        ...t,
        similarity: null,
        fromLastfm: false,
        fromGroq: true
      });
    }
  }

  const excluded = new Set(parsed.references.map(key));
  if (parsed.reference) excluded.add(key(parsed.reference));

  return [...merged.values()]
    .filter(t => !excluded.has(key(t)))
    .map(t => {
      const ai = t.aiFit;
      const lf = t.similarity;

      // Jedna skala: ocena Groq jest główną oceną,
      // Last.fm dostarcza dodatkowe potwierdzenie.
      // Bez oceny Groq używamy ostrożniejszego
      // przeliczenia podobieństwa Last.fm.
      let score;
      if (ai != null && lf != null) {
        score = ai * .75 + lf * .25;
      } else if (ai != null) {
        score = ai;
      } else {
        score = 55 + clamp(lf) * .3;
      }

      // Mały bonus za niezależne potwierdzenie.
      if (t.fromLastfm && t.fromGroq) score += 3;

      return {
        ...t,
        score: Math.round(clamp(score)),
        aiFit: Math.round(clamp(score))
      };
    })
    .sort((a, b) => b.score - a.score);
}

// WERYFIKACJA W ITUNES

function catalogMatch(candidate, item) {
  const a = norm(candidate.artist);
  const b = norm(item.artistName);
  const x = norm(candidate.name);
  const y = norm(item.trackName);

  const artistOK = a === b ||
    b.startsWith(a + " ") ||
    a.startsWith(b + " ");

  const titleOK = x === y ||
    y.startsWith(x + " ") ||
    x.startsWith(y + " ");

  return artistOK && titleOK;
}

async function verifyTrack(t) {
  for (const country of ["US", "PL"]) {
    try {
      const url = "https://itunes.apple.com/search?" +
        new URLSearchParams({
          term: `${t.artist} ${t.name}`,
          media: "music",
          entity: "song",
          country,
          limit: "30"
        });

      const data = await fetchJSON(url, {}, 4800);
      const match = (data.results || []).find(item =>
        catalogMatch(t, item)
      );

      if (match) {
        return {
          artist: match.artistName,
          name: match.trackName,
          score: t.score,
          aiFit: t.score,
          rank: t.score,
          source: t.fromLastfm && t.fromGroq
            ? "lastfm+groq"
            : t.fromLastfm
              ? "lastfm"
              : "groq",
          verified: true,
          album: {
            name: match.collectionName || "",
            artist: match.artistName,
            artwork: String(match.artworkUrl100 || "")
              .replace(/100x100bb/ig, "600x600bb")
          },
          itunesUrl: match.trackViewUrl || ""
        };
      }
    } catch {
      // Spróbuj w drugim katalogu.
    }
  }
  return null;
}

async function verifyAll(candidates, limit = 20) {
  const verified = [];
  const used = new Set();

  // Sprawdzamy od najwyżej ocenionych.
  // Równoległe paczki ograniczają czas odpowiedzi.
  for (let i = 0; i < candidates.length && verified.length < limit; i += 8) {
    const batch = await Promise.all(
      candidates.slice(i, i + 8).map(verifyTrack)
    );

    for (const t of batch) {
      if (!t || used.has(key(t))) continue;
      used.add(key(t));
      verified.push(t);
      if (verified.length >= limit) break;
    }
  }

  return verified
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  const q = String(req.query.q || "").trim().slice(0, 3500);
  const mode = ["deep", "underground", "mixed"].includes(req.query.mode)
    ? req.query.mode
    : "deep";

  if (!q) {
    return res.status(400).json({
      status: "error",
      error: "Brak zapytania"
    });
  }

  try {
    const parsed = parseInput(q);

    // Etap 1: Last.fm
    const lastfmTracks = await getLastfmCandidates(parsed);

    // Etap 2: Groq zna już wyniki Last.fm.
    let groqResult = {ratings: [], discoveries: []};
    let aiError = null;

    try {
      groqResult = await askGroq(
        q, parsed, mode, lastfmTracks
      );
    } catch (error) {
      aiError = error.message;
    }

    if (!lastfmTracks.length && !groqResult.discoveries.length) {
      throw Error(aiError || "Nie znaleziono rekomendacji");
    }

    // Etap 3: Jeden ranking, niezależnie od źródła.
    const candidates = combineCandidates(
      lastfmTracks, groqResult, parsed
    );

    // Etap 4: Potwierdzenie istnienia utworów.
    const tracks = await verifyAll(candidates, 20);

    res.setHeader(
      "Cache-Control",
      "s-maxage=1800, stale-while-revalidate=1800"
    );

    return res.status(200).json({
      status: "ok",
      version: VERSION,
      type: parsed.type,
      source: "lastfm-then-groq",
      tracks,
      diagnostics: {
        lastfmCandidates: lastfmTracks.length,
        groqDiscoveries: groqResult.discoveries.length,
        verified: tracks.length,
        groqError: aiError
      }
    });

  } catch (error) {
    return res.status(502).json({
      status: "error",
      version: VERSION,
      error: error.message || "Błąd wyszukiwania"
    });
  }
};
