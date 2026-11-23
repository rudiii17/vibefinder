
const VERSION = "3.8.2";

const GROQ_URL =
  "https://api.groq.com/openai/v1/chat/completions";

const MODEL =
  process.env.GROQ_MODEL || "openai/gpt-oss-120b";

const normalize = value => String(value || "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/ł/g, "l")
  .toLowerCase()
  .replace(/\s*[\[(](feat\.?|ft\.?|remaster)[^\])]*[\])]/gi, "")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const key = t =>
  normalize(t.artist) + "|" + normalize(t.name);

const clamp = n =>
  Math.max(0, Math.min(100, Number(n) || 0));

async function getJSON(url, options = {}, timeout = 7000) {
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

function parseInput(query) {
  const lines = query.split(/\r?\n/)
    .map(x => x.trim())
    .filter(Boolean);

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

      if (m) {
        references.push({
          artist: m[1].trim(),
          name: m[2].trim()
        });
      }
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

  return getJSON(url, {}, 5000);
}

async function similarTracks(seed) {
  try {
    const data = await lastfm("track.getsimilar", {
      artist: seed.artist,
      track: seed.name,
      limit: "15"
    });

    return (data.similartracks?.track || [])
      .map(t => ({
        artist: t.artist?.name || "",
        name: t.name || "",
        similarity: clamp(Number(t.match) * 100)
      }))
      .filter(t => t.artist && t.name);
  } catch {
    return [];
  }
}

async function similarArtists(seed) {
  try {
    const data = await lastfm("artist.getsimilar", {
      artist: seed.artist,
      limit: "5"
    });

    const artists = (data.similarartists?.artist || [])
      .filter(a => a.name)
      .slice(0, 5);

    const results = await Promise.all(
      artists.map(async a => {
        try {
          const top = await lastfm("artist.gettoptracks", {
            artist: a.name,
            limit: "2"
          });

          return (top.toptracks?.track || []).map(t => ({
            artist: a.name,
            name: t.name,
            similarity: clamp(Number(a.match) * 80)
          }));
        } catch {
          return [];
        }
      })
    );

    return results.flat();
  } catch {
    return [];
  }
}

async function collectLastfm(parsed) {
  if (!process.env.LASTFM_API_KEY) return [];

  let seeds = [];

  if (parsed.reference) {
    seeds = [parsed.reference];
  } else if (parsed.references.length) {
    const refs = parsed.references;

    seeds = [0, .25, .5, .75, 1]
      .map(p => refs[Math.round(p * (refs.length - 1))])
      .filter(Boolean);
  }

  seeds = [...new Map(
    seeds.map(s => [key(s), s])
  ).values()].slice(0, 5);

  if (!seeds.length) return [];

  const batches = await Promise.all(
    seeds.map(similarTracks)
  );

  let results = batches.flat();

  if (parsed.reference && results.length < 8) {
    results.push(...await similarArtists(parsed.reference));
  }

  const unique = new Map();

  for (const t of results) {
    const k = key(t);
    const previous = unique.get(k);

    if (!previous) {
      unique.set(k, {...t, appearances: 1});
    } else {
      previous.similarity = Math.max(
        previous.similarity,
        t.similarity
      );
      previous.appearances++;
    }
  }

  return [...unique.values()]
    .map(t => ({
      ...t,
      similarity: clamp(
        t.similarity + Math.min(10, (t.appearances - 1) * 4)
      )
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 30);
}

// GROQ

function modeRule(mode) {
  if (mode === "underground") {
    return "Prioritize lesser-known REAL artists, but sonic similarity matters more than obscurity.";
  }

  if (mode === "deep") {
    return "Find overlooked REAL songs and deep cuts, including songs by familiar artists.";
  }

  return "Choose the closest musical matches regardless of popularity.";
}

function makePrompt(query, parsed, mode, lastfmTracks) {
  const evidence = lastfmTracks.slice(0, 25)
    .map((t, i) =>
      `${i + 1}. ${t.artist} - ${t.name} | similarity ${Math.round(t.similarity)}`
    )
    .join("\n");

  return `
You are Taster, an expert music discovery curator.

USER REQUEST:
${query.slice(0, 2800)}

SEARCH TYPE:
${parsed.type}

LAST.FM EVIDENCE:
${evidence || "No Last.fm evidence available."}

INSTRUCTIONS:
- Recommend REAL RELEASED songs with exact artist and title.
- Never invent songs, artists, remixes or releases.
- Focus on musical sound, production, mood, vocal delivery
  and atmosphere rather than broad genre labels.
- For a specific reference track, prioritize its unique sound.
- For playlists, understand the whole supplied sample.
- Include both other songs by familiar artists and
  similar songs by potentially unfamiliar artists.
- Do not recommend reference tracks.
- Do not recommend albums.
- Do not favor famous artists merely because they share
  a genre or nationality.
- Last.fm suggestions are useful evidence, not automatic winners.
- Rate the Last.fm songs that genuinely fit.
- Suggest additional real songs not in the Last.fm list.
- ${modeRule(mode)}

RETURN ONLY VALID JSON:
{
  "ratings": [
    {"artist":"Exact artist","name":"Exact song","fit":85}
  ],
  "discoveries": [
    {"artist":"Exact artist","name":"Exact song","fit":88}
  ]
}

Rate up to 25 Last.fm candidates.
Produce 20-25 additional real discoveries.
Use a consistent 0-100 musical-fit scale.
No markdown, no explanation.
`;
}

async function askGroq(query, parsed, mode, lastfmTracks) {
  if (!process.env.GROQ_API_KEY) {
    throw Error("Brak GROQ_API_KEY");
  }

  const data = await getJSON(
    GROQ_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.3,
        max_completion_tokens: 4000,
        response_format: {type: "json_object"},
        messages: [
          {
            role: "system",
            content: "You recommend real music. Return valid JSON only."
          },
          {
            role: "user",
            content: makePrompt(query, parsed, mode, lastfmTracks)
          }
        ]
      })
    },
    20000
  );

  const raw = String(
    data.choices?.[0]?.message?.content || "{}"
  ).replace(/^```(?:json)?\s*|\s*```$/g, "").trim();

  const result = JSON.parse(raw);

  function cleanList(list) {
    return (Array.isArray(list) ? list : [])
      .map(t => ({
        artist: String(t.artist || "").trim(),
        name: String(t.name || t.title || "").trim(),
        fit: clamp(t.fit ?? 70)
      }))
      .filter(t => t.artist && t.name);
  }

  return {
    ratings: cleanList(result.ratings),
    discoveries: cleanList(result.discoveries)
  };
}

// ŁĄCZENIE I RANKING

function rankCandidates(lastfmTracks, groq, parsed) {
  const merged = new Map();

  for (const t of lastfmTracks) {
    merged.set(key(t), {
      artist: t.artist,
      name: t.name,
      similarity: t.similarity,
      fit: null,
      fromLastfm: true,
      fromGroq: false
    });
  }

  for (const t of groq.ratings) {
    const existing = merged.get(key(t));

    if (existing) {
      existing.fit = t.fit;
    }
  }

  for (const t of groq.discoveries) {
    const k = key(t);
    const existing = merged.get(k);

    if (existing) {
      existing.fit = t.fit;
      existing.fromGroq = true;
    } else {
      merged.set(k, {
        artist: t.artist,
        name: t.name,
        similarity: null,
        fit: t.fit,
        fromLastfm: false,
        fromGroq: true
      });
    }
  }

  const excluded = new Set(parsed.references.map(key));

  if (parsed.reference) {
    excluded.add(key(parsed.reference));
  }

  return [...merged.values()]
    .filter(t => !excluded.has(key(t)))
    .map(t => {
      let score;

      if (t.fit != null && t.similarity != null) {
        score = t.fit * .8 + t.similarity * .2;
      } else if (t.fit != null) {
        score = t.fit;
      } else {
        score = 52 + t.similarity * .3;
      }

      if (t.fromLastfm && t.fromGroq) score += 3;

      return {
        ...t,
        score: Math.round(clamp(score))
      };
    })
    .sort((a, b) => b.score - a.score);
}

// ITUNES — OKŁADKI I DODATKOWA WERYFIKACJA

function sameCatalogTrack(t, item) {
  const artist = normalize(t.artist);
  const foundArtist = normalize(item.artistName);
  const name = normalize(t.name);
  const foundName = normalize(item.trackName);

  const artistMatch =
    artist === foundArtist ||
    foundArtist.startsWith(artist + " ") ||
    artist.startsWith(foundArtist + " ");

  const nameMatch =
    name === foundName ||
    foundName.startsWith(name + " ") ||
    name.startsWith(foundName + " ");

  return artistMatch && nameMatch;
}

async function findArtwork(t) {
  for (const country of ["PL", "US"]) {
    try {
      const url = "https://itunes.apple.com/search?" +
        new URLSearchParams({
          term: `${t.artist} ${t.name}`,
          media: "music",
          entity: "song",
          country,
          limit: "30"
        });

      const data = await getJSON(url, {}, 2500);

      const found = (data.results || []).find(item =>
        sameCatalogTrack(t, item)
      );

      if (found) {
        return {
          artist: found.artistName,
          name: found.trackName,
          verified: true,
          album: {
            name: found.collectionName || "",
            artist: found.artistName,
            artwork: String(found.artworkUrl100 || "")
              .replace(/100x100bb/gi, "600x600bb")
          }
        };
      }
    } catch {}
  }

  return null;
}

async function enrichTracks(candidates) {
  // Nie czekamy na okładki wszystkich utworów.
  // Weryfikujemy tylko najwyżej ocenione 12.
  const selected = candidates.slice(0, 20);
  const artworkCount = Math.min(12, selected.length);

  const artwork = await Promise.all(
    selected.slice(0, artworkCount).map(findArtwork)
  );

  return selected.map((t, i) => {
    const found = i < artworkCount ? artwork[i] : null;

    return {
      artist: found?.artist || t.artist,
      name: found?.name || t.name,
      score: t.score,
      aiFit: t.score,
      verified: !!found,
      source: t.fromLastfm && t.fromGroq
        ? "lastfm+groq"
        : t.fromLastfm
          ? "lastfm"
          : "groq",
      album: found?.album || {
        name: "",
        artist: t.artist,
        artwork: ""
      }
    };
  });
}

// GŁÓWNY ENDPOINT

module.exports = async function handler(req, res) {
  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  const query = String(req.query.q || "")
    .trim()
    .slice(0, 3500);

  const mode = ["deep", "underground", "mixed"]
    .includes(req.query.mode)
      ? req.query.mode
      : "mixed";

  if (!query) {
    return res.status(400).json({
      status: "error",
      error: "Brak zapytania"
    });
  }

  try {
    const parsed = parseInput(query);

    // 1. Last.fm
    const lastfmTracks = await collectLastfm(parsed);

    // 2. Groq otrzymuje wyniki Last.fm
    let groq = {ratings: [], discoveries: []};
    let groqError = null;

    try {
      groq = await askGroq(
        query, parsed, mode, lastfmTracks
      );
    } catch (e) {
      groqError = e.message;
    }

    if (
      !lastfmTracks.length &&
      !groq.discoveries.length
    ) {
      throw Error(
        groqError || "Nie znaleziono rekomendacji"
      );
    }

    // 3. Jeden wspólny ranking
    const candidates = rankCandidates(
      lastfmTracks, groq, parsed
    );

    // 4. Okładki bez odrzucania niszowych utworów
    const tracks = await enrichTracks(candidates);

    res.setHeader(
      "Cache-Control",
      "no-store"
    );

    return res.status(200).json({
      status: "ok",
      version: VERSION,
      type: parsed.type,
      tracks,
      diagnostics: {
        lastfmCandidates: lastfmTracks.length,
        groqDiscoveries: groq.discoveries.length,
        totalCandidates: candidates.length,
        returned: tracks.length,
        verified: tracks.filter(t => t.verified).length,
        groqError
      }
    });

  } catch (error) {
    return res.status(502).json({
      status: "error",
      version: VERSION,
      error: error.message
    });
  }
};
