
 
// =====================================================
// TASTER 4.7 — POPULARITY ENGINE
// CZĘŚĆ 1/2
// =====================================================

const ENABLE_ARTIST_CLASSIFICATION = true;

const ARTIST_CLASSIFICATION_TTL = 86400000;
const ARTIST_CLASSIFICATION_LIMIT = 5000;

const artistClassificationCache = new Map();

const ARTIST_CLASSES = {
  0: "unknown",
  1: "underground",
  2: "emerging",
  3: "established",
  4: "mainstream"
};

function artistClass(value) {
  const text = String(value ?? "").toLowerCase().trim();

  if (Object.values(ARTIST_CLASSES).includes(text)) {
    return text;
  }

  return ARTIST_CLASSES[text] || "unknown";
}

function splitArtistCredits(value) {
  const original = String(value || "").trim();

  return cleanTags([
    original,
    ...original.split(
      /\s*(?:,|;|\bfeat\.?\s+|\bft\.?\s+|\bfeaturing\s+|\s+x\s+|\s+&\s+)\s*/i
    )
  ], 12);
}

function artistClassificationKey(artist) {
  return JSON.stringify([
    VERSION,
    MODEL,
    normalize(artist)
  ]);
}

function getArtistClassification(artist) {
  const k = artistClassificationKey(artist);
  const entry = artistClassificationCache.get(k);

  if (!entry) return null;

  if (entry.expires <= Date.now()) {
    artistClassificationCache.delete(k);
    return null;
  }

  return entry.value;
}

function saveArtistClassification(artist, value) {
  if (!artist || !value) return;

  const classification = artistClass(value.classification);
  const confidence = ratingNumber(value.confidence);

  if (
    classification === "unknown" ||
    confidence === null ||
    confidence < 65
  ) return;

  const k = artistClassificationKey(artist);
  const previous = getArtistClassification(artist);

  if (
    previous &&
    previous.confidence > confidence
  ) return;

  if (
    previous &&
    previous.classification !== classification &&
    previous.confidence === confidence
  ) {
    artistClassificationCache.delete(k);
    return;
  }

  while (
    artistClassificationCache.size >=
    ARTIST_CLASSIFICATION_LIMIT
  ) {
    artistClassificationCache.delete(
      artistClassificationCache.keys().next().value
    );
  }

  artistClassificationCache.set(k, {
    value: {
      classification,
      confidence,
      source: "groq_scene_knowledge"
    },
    expires: Date.now() + ARTIST_CLASSIFICATION_TTL
  });
}

function resolveArtistClassification(artist, rating) {
  const candidates = [];

  const directClass = artistClass(
    rating?.artistClass
  );

  const directConfidence = ratingNumber(
    rating?.artistConfidence
  );

  if (
    directClass !== "unknown" &&
    directConfidence !== null
  ) {
    candidates.push({
      classification: directClass,
      confidence: directConfidence,
      source: "groq_current_rating"
    });
  }

  for (const credit of splitArtistCredits(artist)) {
    const cached = getArtistClassification(credit);

    if (cached) candidates.push(cached);
  }

  const reliable = candidates.filter(
    x => x.confidence >= 65
  );

  const mainstream = reliable
    .filter(x =>
      x.classification === "mainstream" &&
      x.confidence >= 80
    )
    .sort((a, b) => b.confidence - a.confidence)[0];

  if (mainstream) return mainstream;

  const priority = {
    mainstream: 4,
    established: 3,
    emerging: 2,
    underground: 1,
    unknown: 0
  };

  const best = reliable.sort((a, b) =>
    priority[b.classification] -
    priority[a.classification] ||
    b.confidence - a.confidence
  )[0];

  return best || {
    classification: "unknown",
    confidence: null,
    source: "insufficient_evidence"
  };
}

// Last.fm pozostaje pomocniczym sygnałem.
// Mała liczba słuchaczy nie oznacza undergroundu.

undergroundPenalty = function (
  listeners,
  artistListeners
) {
  let penalty = 0;

  if (listeners > 0) {
    penalty += Math.min(
      3,
      Math.max(
        0,
        Math.log10(listeners) - 4
      ) * 1.5
    );
  }

  if (artistListeners > 0) {
    penalty += Math.min(
      5,
      Math.max(
        0,
        Math.log10(artistListeners) - 4
      ) * 2
    );
  }

  return penalty;
};

// Zachowujemy działający parser ocen 4.6.

const parseVibeRatings46 = parseVibeRatings;

parseVibeRatings = function (data, input) {
  const result = parseVibeRatings46(data, input);

  const rows =
    data?.r ??
    data?.ratings ??
    data?.results ??
    [];

  if (!Array.isArray(rows)) return result;

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;

    const rawId = Array.isArray(row)
      ? row[0]
      : row.i ?? row.id;

    if (
      rawId === null ||
      rawId === undefined ||
      String(rawId).trim() === ""
    ) continue;

    const id = Number(rawId);

    if (
      !Number.isInteger(id) ||
      !input[id]
    ) continue;

    const t = input[id];
    const rating = result.get(key(t));

    if (!rating) continue;

    const classification = artistClass(
      Array.isArray(row)
        ? row[7]
        : row.p ?? row.artistClass
    );

    const confidence = ratingNumber(
      Array.isArray(row)
        ? row[8]
        : row.pc ?? row.artistConfidence
    );

    rating.artistClass = classification;
    rating.artistConfidence = confidence;

    if (ENABLE_ARTIST_CLASSIFICATION) {
      saveArtistClassification(t.artist, {
        classification,
        confidence
      });
    }
  }

  return result;
};

// Nadal korzystamy z tych samych partii rankingu.
// Nie wykonujemy dodatkowego zapytania o popularność.

requestVibeRatings = async function (
  request,
  input,
  stats,
  deadline
) {
  if (!input.length) return new Map();

  if (Date.now() + 1500 >= deadline) {
    throw Error("Brak czasu na ranking AI");
  }

  const artists = [];
  const artistIds = new Map();

  const tracks = input.map((t, i) => {
    const artistKey = normalize(t.artist);

    let artistId = artistIds.get(artistKey);

    if (artistId === undefined) {
      artistId = artists.length;

      artistIds.set(artistKey, artistId);

      const known = resolveArtistClassification(
        t.artist
      );

      artists.push([
        artistId,
        t.artist,
        cleanTags(t.performerTags, 8),
        known.classification === "unknown"
          ? null
          : known.classification
      ]);
    }

    return [
      i,
      artistId,
      t.name,
      cleanTags(t.songTags, 8),
      Math.round(t.similarity || 0),
      cleanTags(t.matchedTags, 4),
      cleanTags(t.matchedSeeds, 4)
    ];
  });

  const prompt = `
Evaluate ${input.length} existing songs.

Request:
${JSON.stringify(request)}

Artists:
[id,name,tags,previousArtistClass]
${JSON.stringify(artists)}

Tracks:
[id,artistId,title,tags,similarity,matchedTags,relatedSeeds]
${JSON.stringify(tracks)}

Return JSON:
{"r":[[0,1,1,80,85,83,75,1,80]]}

Each row:
[id,genre,scene,mood,sound,fit,confidence,artistClass,artistConfidence]

Genre and scene:
1=match, 0=mismatch, -1=unknown.

Artist class:
0=unknown
1=underground
2=emerging
3=established
4=mainstream

Classify the artist's position in their relevant
national and musical scene.

Underground means genuinely outside the mainstream.
An obscure song by a famous artist is not underground.

For collaborations, consider every recognizable
credited performer. A collaboration containing
a mainstream performer is mainstream for this purpose.

Do not confuse unfamiliar artists with underground.
Use unknown if evidence is insufficient.
Do not invent listener counts or streaming statistics.
Previous classifications are hints, not proven facts.

Scores are 0-100.
Mood and sound may be null.
Fit, confidence and artistConfidence must be numbers.
Use artistConfidence=0 for unknown classification.

Artist classification must not affect musical fit.
Evaluate musical fit independently.

Return exactly ${input.length} rows.
Use every ID from 0 to ${input.length - 1}.
Never skip unfamiliar tracks.
Use low confidence when evidence is weak.
Do not claim to hear audio.
Never generate or rename songs.
Respect explicit genre and scene.
Distinguish modern underground from classic boom bap.
Judge sound and mood separately.
Return JSON only.
`;

  if (stats) {
    stats.rankingPromptChars += prompt.length;
  }

  const data = await groqJSON(prompt, {
    timeout: 10000,
    maxTokens: 1800,
    deadline,
    stats,
    retries: 1
  });

  const ratings = parseVibeRatings(data, input);

  if (!ratings.size) {
    throw Error("Groq: brak prawidłowych ocen");
  }

  return ratings;
};

// KONIEC CZĘŚCI 1/2

// =====================================================
// TASTER 4.7 — HYBRID RANKING
// CZĘŚĆ 2/2
// =====================================================

function artistPopularityAdjustment(classification) {
  const confidence =
    (classification.confidence || 0) / 100;

  switch (classification.classification) {
    case "underground":
      return 8 * confidence;

    case "emerging":
      return 4 * confidence;

    case "established":
      return -12 * confidence;

    case "mainstream":
      return -25 * confidence;

    default:
      return 0;
  }
}

function rejectMainstream(classification) {
  return (
    ENABLE_ARTIST_CLASSIFICATION &&
    classification.classification === "mainstream" &&
    classification.confidence >= 80
  );
}

rankVibe = function (
  candidates,
  ratings,
  parsed,
  memory,
  mode
) {
  const reactions = reactionMap(memory);

  const underground =
    mode === "underground" ||
    parsed.undergroundRequested;

  let genreRejected = 0;
  let sceneRejected = 0;
  let lowFitRejected = 0;
  let soundRejected = 0;

  const ranked = [];

  // Najpierw zapisujemy wszystkie dostępne klasyfikacje.
  // Dotyczy również ocen odzyskanych z cache rankingu.

  for (const t of candidates) {
    const rating = ratings.get(key(t));

    if (!rating) continue;

    saveArtistClassification(t.artist, {
      classification: rating.artistClass,
      confidence: rating.artistConfidence
    });
  }

  for (const candidate of candidates) {
    const t = localVibeScore(candidate, parsed);
    const rating = ratings.get(key(t));

    const classification =
      resolveArtistClassification(t.artist, rating);

    if (
      underground &&
      rejectMainstream(classification)
    ) {
      continue;
    }

    const confidence = rating?.confidence || 0;

    // AI nie odrzuca utworów przy niskiej pewności.

    if (
      parsed.requiredGenre &&
      rating?.genre === "mismatch" &&
      confidence >= 75
    ) {
      genreRejected++;
      continue;
    }

    if (
      parsed.requiredScene &&
      rating?.scene === "mismatch" &&
      confidence >= 75
    ) {
      sceneRejected++;
      continue;
    }

    if (
      rating?.fit != null &&
      rating.fit < 35 &&
      confidence >= 75
    ) {
      lowFitRejected++;
      continue;
    }

    if (
      parsed.soundFeatures.length &&
      rating?.sound != null &&
      rating.sound < 25 &&
      confidence >= 80
    ) {
      soundRejected++;
      continue;
    }

    // Last.fm jest fundamentem punktacji.

    let score = t.localVibeScore;
    let aiWeight = 0;

    if (rating) {
      const dimensions = [];

      if (rating.fit != null) {
        dimensions.push([rating.fit, 35]);
      }

      if (
        parsed.moodTags.length &&
        rating.mood != null
      ) {
        dimensions.push([rating.mood, 25]);
      }

      if (
        parsed.soundFeatures.length &&
        rating.sound != null
      ) {
        dimensions.push([rating.sound, 40]);
      }

      const totalWeight = dimensions.reduce(
        (sum, d) => sum + d[1],
        0
      );

      const aiScore = totalWeight
        ? dimensions.reduce(
            (sum, d) => sum + d[0] * d[1],
            0
          ) / totalWeight
        : t.localVibeScore;

      // 0% pewności = 0% wpływu AI.
      // 50% pewności = 30% wpływu AI.
      // 100% pewności = 60% wpływu AI.

      aiWeight = confidence / 100 * 0.6;

      score =
        aiScore * aiWeight +
        t.localVibeScore * (1 - aiWeight);

      if (
        parsed.requiredGenre &&
        rating.genre === "mismatch"
      ) {
        score -= 10 * confidence / 100;
      }

      if (
        parsed.requiredScene &&
        rating.scene === "mismatch"
      ) {
        score -= 12 * confidence / 100;
      }

      if (
        parsed.requiredGenre &&
        rating.genre === "unknown"
      ) {
        score -= 2;
      }

      if (
        parsed.requiredScene &&
        rating.scene === "unknown"
      ) {
        score -= 2;
      }
    }

    // Brak odpowiedzi AI nie obniża automatycznie oceny.

    if (underground) {
      score -= undergroundPenalty(
        t.listeners,
        t.artistListeners
      );

      score += artistPopularityAdjustment(
        classification
      );
    }

    if (reactions.get(key(t)) === "match") {
      score += 4;
    }

    // Ukryte perełki mogą pochodzić od znanych artystów.

    if (
      mode === "deep" &&
      !underground &&
      t.popularityRank
    ) {
      score += t.popularityRank <= 3
        ? -4
        : Math.min(
            6,
            t.popularityRank * 0.5
          );
    }

    ranked.push({
      ...t,
      score: Math.round(clamp(score)),

      vibeRated: Boolean(rating),

      genreMatch:
        rating?.genre || "unknown",

      sceneMatch:
        rating?.scene || "unknown",

      moodFit:
        rating?.mood ?? null,

      soundFit:
        rating?.sound ?? null,

      overallFit:
        rating?.fit ?? null,

      ratingConfidence:
        rating?.confidence ?? null,

      aiWeight:
        Math.round(aiWeight * 100),

      artistClass:
        classification.classification,

      artistClassConfidence:
        classification.confidence,

      artistClassSource:
        classification.source,

      undergroundConfirmed:
        classification.classification ===
          "underground" &&
        classification.confidence >= 75
    });
  }

  ranked.sort((a, b) => b.score - a.score);

  return {
    tracks: ranked,
    genreRejected,
    sceneRejected,
    lowFitRejected,
    soundRejected
  };
};

// =====================================================
// STANDARDOWE WYSZUKIWANIE ARTYSTÓW I UTWORÓW
// =====================================================

const rankCandidates46 = rankCandidates;

rankCandidates = function (
  candidates,
  ratings,
  parsed,
  memory,
  mode,
  excluded
) {
  const ranked = rankCandidates46(
    candidates,
    ratings,
    parsed,
    memory,
    mode,
    excluded
  );

  if (parsed.type === "top_artist") {
    return ranked;
  }

  const underground =
    mode === "underground" ||
    parsed.undergroundRequested;

  return ranked
    .map(t => {
      const classification =
        resolveArtistClassification(t.artist);

      if (
        underground &&
        rejectMainstream(classification)
      ) {
        return null;
      }

      let score = t.score;

      if (underground) {
        score += artistPopularityAdjustment(
          classification
        );
      }

      return {
        ...t,

        score: Math.round(clamp(score)),

        artistClass:
          classification.classification,

        artistClassConfidence:
          classification.confidence,

        artistClassSource:
          classification.source,

        undergroundConfirmed:
          classification.classification ===
            "underground" &&
          classification.confidence >= 75
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
};

// =====================================================
// FORMAT WYNIKÓW 4.7
// =====================================================

const formatTrack46 = formatTrack;

formatTrack = function (t) {
  const classification =
    resolveArtistClassification(t.artist);

  return {
    ...formatTrack46(t),

    artistClass:
      t.artistClass ||
      classification.classification,

    artistClassConfidence:
      t.artistClassConfidence ??
      classification.confidence,

    artistClassSource:
      t.artistClassSource ||
      classification.source,

    undergroundConfirmed:
      Boolean(t.undergroundConfirmed),

    aiWeight:
      t.aiWeight ?? null,

    artistPopularityMeasured: false,

    popularityEvidence: {
      lastfmTrackListeners:
        t.listeners || null,

      lastfmArtistListeners:
        t.artistListeners || null,

      spotifyMonthlyListeners: null,
      youtubeViews: null,
      youtubeSubscribers: null,

      classificationIsEstimate: true
    }
  };
};

// =====================================================
// DIAGNOSTYKA 4.7
// =====================================================

const handler46 = module.exports;

module.exports = async function handler47(req, res) {
  const originalJson = res.json;

  res.json = function (body) {
    if (
      body?.status === "ok" &&
      Array.isArray(body.tracks)
    ) {
      const counts = {
        underground: 0,
        emerging: 0,
        established: 0,
        mainstream: 0,
        unknown: 0
      };

      const artists = new Set();

      let confirmedUnderground = 0;
      let classifiedTracks = 0;
      let totalAiWeight = 0;
      let weightedTracks = 0;

      for (const t of body.tracks) {
        const classification =
          artistClass(t.artistClass);

        counts[classification]++;

        artists.add(normalize(t.artist));

        if (classification !== "unknown") {
          classifiedTracks++;
        }

        if (t.undergroundConfirmed) {
          confirmedUnderground++;
        }

        if (typeof t.aiWeight === "number") {
          totalAiWeight += t.aiWeight;
          weightedTracks++;
        }
      }

      const diagnostics = body.diagnostics || {};

      body.version = VERSION;

      body.diagnostics = {
        ...diagnostics,

        popularityEngine: {
          enabled:
            ENABLE_ARTIST_CLASSIFICATION,

          method:
            "groq-scene-knowledge+lastfm-secondary",

          externalPopularityRequests: 0,

          classifications: counts,

          classifiedTracks,

          classificationCoverage:
            body.tracks.length
              ? Math.round(
                  classifiedTracks /
                  body.tracks.length * 100
                )
              : 0,

          confirmedUnderground,

          uniqueArtists:
            artists.size,

          artistCacheSize:
            artistClassificationCache.size,

          artistCacheTTLHours:
            ARTIST_CLASSIFICATION_TTL /
            3600000,

          artistCachePersistent: false,

          averageAiWeight:
            weightedTracks
              ? Math.round(
                  totalAiWeight /
                  weightedTracks
                )
              : null,

          mainstreamFilterEnabled:
            req.query?.mode === "underground" ||
            diagnostics.undergroundRequested === true,

          mainstreamReturned:
            counts.mainstream,

          unknownReturned:
            counts.unknown,

          popularityMeasured: false,

          fallbackAvailable: true,

          spotifyPopularityAvailable: false,

          youtubePopularityAvailable: false
        }
      };
    }

    return originalJson.call(this, body);
  };

  try {
    return await handler46(req, res);
  } finally {
    res.json = originalJson;
  }
};

// KONIEC TASTER 4.7
// KONIEC CZĘŚCI 2/2



