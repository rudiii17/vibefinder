async function yt(path, body) {
  const r = await fetch("https://music.youtube.com/youtubei/v1/" + path + "?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com" },
    body: JSON.stringify({
      context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20261201.01.00", hl: "pl", gl: "PL" } },
      ...body
    })
  });
  if (!r.ok) throw new Error("YouTube " + r.status);
  return r.json();
}

function find(obj, name, out = []) {
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === name) out.push(v);
      else find(v, name, out);
    }
  }
  return out;
}

module.exports = async (req, res) => {
  try {
    const q = String(req.query.q || "");
    const search = await yt("search", { query: q });
    const seed = find(search, "watchEndpoint").find(e => e.videoId);
    if (!seed) return res.status(404).json({ error: "Nie znaleziono" });

    const next = await yt("next", {
      videoId: seed.videoId,
      playlistId: "RDAMVM" + seed.videoId,
      isAudioOnly: true
    });
    const tracks = find(next, "playlistPanelVideoRenderer").map(t => ({
      name: t.title?.runs?.[0]?.text,
      artist: t.longBylineText?.runs?.[0]?.text,
      id: t.videoId
    }));
    res.status(200).json({ tracks });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
