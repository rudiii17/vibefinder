
module.exports = function handler(req, res) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;

  res.setHeader("Cache-Control", "no-store");

  if (!url || !key) {
    return res.status(500).json({
      error: "Supabase configuration missing"
    });
  }

  return res.status(200).json({
    url,
    key
  });
};
