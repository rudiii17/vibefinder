
const VERSION = "3.8-import-test";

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
  // W publicznym odtwarzaczu tytuły występują
  // jako h3, a wykonawcy jako h4.
  // Nie zakładamy, że każdy element h3 to utwór.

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

    // Zachowujemy oryginalne pozycje i duplikaty.
    tracks.push({
      position: tracks.length + 1,
      artist,
      name
    });
  }

  return tracks;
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
    const tracks = parseHTML(html);

    if (!tracks.length) {
      return res.status(422).json({
        status: "error",
        version: VERSION,
        error:
          "Strona Spotify została pobrana, ale nie udało " +
          "się odczytać utworów. Spotify mogło zmienić " +
          "strukturę odtwarzacza.",
        htmlLength: html.length
      });
    }

    return res.status(200).json({
      status: "ok",
      version: VERSION,
      playlistId: id,
      source: "spotify-public-embed",
      count: tracks.length,
      complete: false,
      completeness:
        "unknown",
      warning:
        "Nie można potwierdzić, że pobrano całą " +
        "playlistę. Odtwarzacz może pokazywać tylko " +
        "pierwsze 100 pozycji.",
      tracks,
      first: tracks.slice(0, 5),
      last: tracks.slice(-5)
    });

  } catch (error) {
    return res.status(502).json({
      status: "error",
      version: VERSION,
      error: error.message
    });
  }
};

