
const VERSION = "3.8.1-import-debug";

function getPlaylistId(value) {
  const text = String(value || "").trim();

  const match = text.match(
    /(?:open\.spotify\.com\/(?:embed\/)?playlist\/|spotify:playlist:)([a-zA-Z0-9]{22})/
  );

  if (match) return match[1];

  if (/^[a-zA-Z0-9]{22}$/.test(text)) return text;

  throw new Error("Nieprawidłowy link do playlisty Spotify.");
}

function decodeHTML(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    );
}

function cleanText(text) {
  return decodeHTML(
    String(text || "").replace(/<[^>]*>/g, " ")
  ).replace(/\s+/g, " ").trim();
}

function parseHTML(html) {
  const headings = [
    ...html.matchAll(
      /<h([34])\b[^>]*>([\s\S]*?)<\/h\1>/gi
    )
  ];

  const tracks = [];

  for (let i = 0; i < headings.length - 1; i++) {
    const current = headings[i];
    const next = headings[i + 1];

    if (current[1] !== "3" || next[1] !== "4") {
      continue;
    }

    const name = cleanText(current[2]);
    const artist = cleanText(next[2])
      .replace(/^E\s+/, "")
      .trim();

    if (!name || !artist) continue;

    tracks.push({
      position: tracks.length + 1,
      artist,
      name
    });
  }

  return tracks;
}

function inspectHTML(html) {
  return {
    htmlLength: html.length,
    hasNextData: html.includes("__NEXT_DATA__"),
    hasTrackName: html.includes("trackName"),
    hasTrackList: html.includes("trackList"),
    hasAbstrakcja: html.toLowerCase().includes("abstrakcja"),
    hasBlond: html.toLowerCase().includes("blond"),
    hasH3: /<h3\b/i.test(html),
    hasH4: /<h4\b/i.test(html),
    hasScriptJSON: /<script[^>]+type=["']application\/json/i.test(html),
    hasSpotifyEntity: html.includes("spotify:track:"),
    title: cleanText(
      html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ""
    ).slice(0, 120)
  };
}

module.exports = async function handler(req, res) {
  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      status: "error",
      error: "Method not allowed"
    });
  }

  let debug = null;

  try {
    const id = getPlaylistId(req.query.url);

    const url =
      `https://open.spotify.com/embed/playlist/${id}`;

    const controller = new AbortController();

    const timer = setTimeout(
      () => controller.abort(),
      12000
    );

    let response;

    try {
      response = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: "text/html",
          "User-Agent": "Mozilla/5.0"
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(
        `Spotify Embed zwrócił HTTP ${response.status}`
      );
    }

    const html = await response.text();

    // DIAGNOSTYKA
    debug = inspectHTML(html);

    console.log(
      "IMPORT DEBUG",
      JSON.stringify(debug, null, 2)
    );

    // PRÓBA ODCZYTU UTWORÓW
    const tracks = parseHTML(html);

    console.log("IMPORT TRACK COUNT", tracks.length);

    if (!tracks.length) {
      return res.status(422).json({
        status: "error",
        version: VERSION,
        error:
          "Strona Spotify została pobrana, ale parser " +
          "nie znalazł utworów. Sprawdź diagnostykę.",
        debug
      });
    }

    return res.status(200).json({
      status: "ok",
      version: VERSION,
      playlistId: id,
      source: "spotify-public-embed",
      count: tracks.length,
      complete: false,
      completeness: "unknown",
      warning:
        "Nie potwierdzono pobrania całej playlisty. " +
        "Odtwarzacz może udostępniać tylko część utworów.",
      debug,
      tracks,
      first: tracks.slice(0, 5),
      last: tracks.slice(-5)
    });

  } catch (error) {
    console.error("IMPORT ERROR", error.message);

    return res.status(502).json({
      status: "error",
      version: VERSION,
      error: error.message,
      debug
    });
  }
};
