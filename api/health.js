
export default function handler(req, res) {
  res.status(200).json({
    status: "ok",
    app: "VibeFinder",
    version: "1.0",
    backend: true,
    message: "Backend działa poprawnie"
  });
}

