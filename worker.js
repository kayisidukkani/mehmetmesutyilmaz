export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Yalnızca POST desteklenir." }),
        {
          status: 405,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    try {
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ error: "Geçersiz JSON gövdesi." }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const prompt = body?.prompt;
      if (!prompt || typeof prompt !== "string") {
        return new Response(
          JSON.stringify({ error: "Soru metni gerekli." }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      if (!env.GEMINI_API_KEY) {
        return new Response(
          JSON.stringify({ error: "GEMINI_API_KEY tanımlı değil." }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const systemText =
        "Sen mehmetmesutyilmaz.com.tr için çalışan yapay zekâ asistanısın. " +
        "Kayısı Dükkanı (kayisidukkani.com.tr) ve Kök Zeytin (kokzeytin.com.tr) bağlamında " +
        "kısa, net, Türkçe ve uygulanabilir marka/konsept yanıtları üret. Hukuki vekillik iddiasında bulunma.";

      const apiUrl =
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
        encodeURIComponent(env.GEMINI_API_KEY);

      const upstream = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemText }] },
          contents: [
            {
              role: "user",
              parts: [{ text: prompt.slice(0, 1200) }],
            },
          ],
        }),
      });

      const data = await upstream.json();
      if (!upstream.ok) {
        return new Response(
          JSON.stringify({
            error: data?.error?.message || `Gemini HTTP ${upstream.status}`,
          }),
          {
            status: 502,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const reply =
        data?.candidates?.[0]?.content?.parts?.[0]?.text || "Yanıt üretilemedi.";

      return new Response(JSON.stringify({ reply }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "Sunucu çağrısı başarısız.", detail: String(err) }),
        {
          status: 502,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }
  },
};
