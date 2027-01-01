const MODEL = "gemini-3.5-flash-lite";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

export default {
  async fetch(request, env) {
    // 1) CORS kontrol isteği
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 2) Tarayıcıdan doğrudan açıldığında durum kontrolü
    if (request.method === "GET") {
      return jsonResponse({
        ok: true,
        message: "Gemini Worker hazır ve çalışıyor!",
        model: MODEL,
      });
    }

    // 3) Sadece POST kabul et
    if (request.method !== "POST") {
      return jsonResponse({ error: "Sadece GET, POST ve OPTIONS desteklenir." }, 405);
    }

    // 4) API anahtarı kontrolü
    if (!env.GEMINI_API_KEY) {
      return jsonResponse(
        { error: "GEMINI_API_KEY tanımlı değil. Cloudflare Secrets bölümünden ekleyin." },
        500
      );
    }

    // 5) Gelen JSON verisini oku
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Geçersiz JSON verisi gönderildi." }, 400);
    }

    const userText =
      body.prompt || body.message || body.soru || body.text || body.query || "";
    const systemText = body.system || body.systemPrompt || "";

    if (!userText && !Array.isArray(body.contents)) {
      return jsonResponse({ error: "Mesaj (prompt/message) alanı boş." }, 400);
    }

    // 6) Gemini API isteğini hazırla
    const payload = Array.isArray(body.contents)
      ? { contents: body.contents }
      : {
          contents: [
            {
              role: "user",
              parts: [{ text: String(userText) }],
            },
          ],
        };

    if (systemText) {
      payload.systemInstruction = {
        parts: [{ text: String(systemText) }],
      };
    }

    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
      const apiRes = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: JSON.stringify(payload),
      });

      const data = await apiRes.json();

      if (!apiRes.ok) {
        return jsonResponse(
          {
            error: data?.error?.message || "Gemini API hatası oluştu.",
            status: apiRes.status,
          },
          apiRes.status
        );
      }

      const reply =
        data?.candidates?.[0]?.content?.parts
          ?.map((part) => part.text || "")
          .join("")
          .trim() || "";

      return jsonResponse({
        ok: true,
        reply,
        text: reply,
        model: MODEL,
      });
    } catch (err) {
      return jsonResponse(
        { error: "Sunucu bağlantı hatası: " + (err?.message || "Bilinmeyen hata") },
        500
      );
    }
  },
};
