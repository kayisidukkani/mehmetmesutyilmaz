export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const ttsModel = env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts";
    const ttsVoice = env.GEMINI_TTS_VOICE || "Orus";

    // Sağlık kontrolü (tarayıcıda açınca görünen bilgi)
    if (request.method === "GET") {
      return new Response(
        JSON.stringify({
          ok: true,
          assistant: "Mesut AI",
          message: "Mesut AI (Groq + Gemini Orus TTS) hazır ve çalışıyor!",
          chatProvider: "groq",
          hasGroqKey: Boolean(env.GROQ_API_KEY),
          hasGeminiKey: Boolean(env.GEMINI_API_KEY),
          studioVoice: true,
          ttsProvider: "gemini",
          ttsModel,
          ttsVoice,
        }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Sadece POST isteği desteklenir." }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    try {
      const body = await request.json();

      // 1. SESLENDİRME (TTS) İSTEĞİ — Gemini Orus
      if (body.action === "tts" || body.ttsOnly === true) {
        const textToSpeak = (body.text || body.message || "").trim();
        if (!textToSpeak) {
          return new Response(JSON.stringify({ error: "Seslendirilecek metin boş." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (!env.GEMINI_API_KEY) {
          return new Response(JSON.stringify({ error: "GEMINI_API_KEY tanımlı değil." }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const audioResult = await generateGeminiTTS(textToSpeak, env.GEMINI_API_KEY, ttsModel, ttsVoice);
        return new Response(JSON.stringify(audioResult), {
          status: audioResult.error ? 500 : 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // 2. HIZLI METİN YANITI — Groq
      const userMessage = (body.message || body.prompt || body.question || "").trim();
      if (!userMessage) {
        return new Response(JSON.stringify({ error: "Mesaj boş olamaz." }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let reply = "";

      if (env.GROQ_API_KEY) {
        const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "openai/gpt-oss-20b",
            messages: [
              {
                role: "system",
                content:
                  "Sen Mehmet Mesut Yılmaz'ın web sitesi (mehmetmesutyilmaz.com.tr) için çalışan 'Mesut AI' asistanısın. Ziyaretçilere Kayısı Dükkanı (kayisidukkani.com.tr) ve Kök Zeytin (kokzeytin.com.tr) hakkında kısa, samimi, doğal ve net Türkçe cevaplar ver.",
              },
              { role: "user", content: userMessage },
            ],
            temperature: 0.7,
            max_tokens: 400,
          }),
        });

        const groqData = await groqRes.json();
        if (groqRes.ok) {
          reply = groqData.choices?.[0]?.message?.content?.trim() || "";
        }
      }

      // Groq yanıt veremezse veya kota dolarsa Gemini yedeği
      if (!reply && env.GEMINI_API_KEY) {
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: `Sen Mehmet Mesut Yılmaz'ın web sitesi için çalışan Mesut AI asistanısın. Kısa, samimi ve doğal Türkçe cevap ver.\n\nKullanıcı: ${userMessage}`,
                    },
                  ],
                },
              ],
            }),
          }
        );
        const geminiData = await geminiRes.json();
        reply = geminiData.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      }

      if (!reply) {
        return new Response(JSON.stringify({ error: "Yanıt alınamadı. API anahtarlarını kontrol edin." }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Eğer istekte ses de isteniyorsa (wantAudio / tts: true)
      let audio = null;
      if ((body.wantAudio === true || body.tts === true) && env.GEMINI_API_KEY) {
        const ttsRes = await generateGeminiTTS(reply, env.GEMINI_API_KEY, ttsModel, ttsVoice);
        if (!ttsRes.error) {
          audio = ttsRes;
        }
      }

      return new Response(
        JSON.stringify({
          ok: true,
          reply,
          answer: reply,
          provider: env.GROQ_API_KEY ? "groq" : "gemini",
          audio,
        }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    } catch (err) {
      return new Response(JSON.stringify({ error: "Sunucu hatası: " + err.message }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  },
};

async function generateGeminiTTS(text, apiKey, model, voiceName) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      }),
    }
  );

  const data = await res.json();
  if (!res.ok) {
    return { error: data.error?.message || "Gemini TTS hatası" };
  }

  const inlineData = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!inlineData?.data) {
    return { error: "Ses verisi üretilemedi." };
  }

  return {
    audioBase64: inlineData.data,
    mimeType: inlineData.mimeType || "audio/L16;rate=24000",
    voice: voiceName,
    model,
  };
}
