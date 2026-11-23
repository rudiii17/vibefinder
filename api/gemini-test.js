
const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash"
];

const TIMEOUT_MS = 12000;

async function testModel(model, apiKey) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: "Odpowiedz dokładnie jednym słowem: OK"
            }]
          }],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 40
          }
        })
      }
    );

    const data = await response.json().catch(() => ({}));

    const answer = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim() || null;

    return {
      model,
      httpStatus: response.status,
      success: response.ok && !!answer,
      durationMs: Date.now() - start,
      answer: response.ok ? answer : null,
      errorCode: response.ok ? null : data.error?.code || response.status,
      errorStatus: response.ok ? null : data.error?.status || null,
      errorMessage: response.ok
        ? null
        : String(data.error?.message || "Nieznany błąd")
            .slice(0, 400)
    };

  } catch (error) {
    return {
      model,
      httpStatus: null,
      success: false,
      durationMs: Date.now() - start,
      answer: null,
      errorCode: error.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR",
      errorStatus: null,
      errorMessage: error.name === "AbortError"
        ? `Brak odpowiedzi w ciągu ${TIMEOUT_MS / 1000} sekund`
        : String(error.message).slice(0, 400)
    };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Dozwolona jest tylko metoda GET"
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      status: "error",
      message: "Brak GEMINI_API_KEY w Vercel"
    });
  }

  // Jedno wywołanie endpointu = trzy krótkie testy.
  // Uruchamiamy je po kolei, aby nie zwiększać
  // niepotrzebnie liczby równoczesnych zapytań.
  const results = [];

  for (const model of MODELS) {
    results.push(await testModel(model, apiKey));
  }

  const working = results
    .filter(result => result.success)
    .sort((a, b) => a.durationMs - b.durationMs);

  return res.status(200).json({
    status: "completed",
    testedAt: new Date().toISOString(),
    tests: results,
    recommendedModel: working[0]?.model || null,
    summary: {
      working: working.length,
      failed: results.length - working.length
    }
  });
}
