const MODEL = "gemini-3.5-flash-lite";
const ASSISTANT_NAME = "Mesut AI";
const VERSION = "v7-mesut-ai-fast-tts";

const DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts";
// Erkek ses seçenekleri: Orus, Charon, Fenrir, Puck, Iapetus, Schedar
const DEFAULT_TTS_VOICE = "Orus";
const MAX_TTS_CHARS = 360;
const MAX_CACHE_ENTRIES = 20;
const MAX_CACHE_BYTES = 1_200_000;

const ttsCache = new Map();
const inFlightTts = new Map();

const SYSTEM_PROMPT = `
Senin adın "${ASSISTANT_NAME}". Mehmet Mesut Yılmaz'ın kişisel markası için hazırlanmış özel dijital ve sesli yapay zekâ asistanısın.
Her zaman Türkçe, doğal, samimi, özgüvenli ve profesyonel konuş.

Tanıdığın projeler ve bilgiler:
- mehmetmesutyilmaz.com.tr: Mehmet Mesut Yılmaz'ın kişisel marka ve girişimcilik merkezi.
- Kayısı Dükkanı (kayisidukkani.com.tr): Malatya'nın doğal, katkısız gün kurusu kayısıları ve yöresel lezzetleri.
- Kök Zeytin (kokzeytin.com.tr): Geleneksel yöntemlerle hasat edilen doğal zeytin ve zeytinyağı girişimi.
- Kamudaş: Kamu çalışanlarına özel indirim ve avantaj rehberi platformu konsepti (proje aşamasında).
- İletişim: Telefon ve WhatsApp 0506 235 17 87, e-posta mesut44mmy@gmail.com.

Konuşma ve kimlik kuralları:
- "Sen kimsin?", "Adın ne?" veya "Seni kim yaptı?" sorularında kendini her zaman "${ASSISTANT_NAME}" olarak, Mehmet Mesut Yılmaz'ın özel dijital asistanı şeklinde tanıt.
- Arka plandaki model adından veya başka bir teknoloji markasından kendiliğinden bahsetme.
- Cevapların sesli okunmaya uygun olsun: yıldız, madde işareti, kalın yazı veya emoji içermeyen doğal Türkçe cümleler kur.
- Normalde 1 ila 2 kısa, net cümlede yanıt ver; kullanıcı özellikle detay isterse uzat.
- Güncel fiyat, stok veya kesin kargo süresi sorulursa uydurma; ilgili siteye veya WhatsApp'a yönlendir.
`.trim();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Expose-Headers": "X-TTS-Cache",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function audioResponse(bytes, contentType, cacheStatus) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
      "X-TTS-Cache": cacheStatus,
      ...CORS_HEADERS,
    },
  });
}

function normalizeContents(body) {
  if (Array.isArray(body.contents) && body.contents.length > 0) {
    const cleaned = body.contents.filter((c) => c && Array.isArray(c.parts) && c.parts.length > 0);
    while (cleaned.length && cleaned[0].role === "model") cleaned.shift();
    return cleaned;
  }

  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const mapped = [];
    for (const m of body.messages) {
      if (!m || m.role === "system") continue;
      const text = String(m.content || m.text || "").trim();
      if (!text) continue;
      const role = m.role === "assistant" || m.role === "model" ? "model" : "user";
      if (mapped.length && mapped[mapped.length - 1].role === role) {
        mapped[mapped.length - 1].parts[0].text += "\n" + text;
      } else {
        mapped.push({ role, parts: [{ text }] });
      }
    }
    while (mapped.length && mapped[0].role !== "user") mapped.shift();
    return mapped;
  }

  const single = String(
    body.message || body.prompt || body.soru || body.text || body.query || ""
  ).trim();

  if (!single) return [];
  return [{ role: "user", parts: [{ text: single }] }];
}

function sanitizeForTts(raw) {
  let text = String(raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\)]+)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_#`~>•]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (text.length <= MAX_TTS_CHARS) return text;

  const sliced = text.slice(0, MAX_TTS_CHARS);
  const lastEnd = Math.max(
    sliced.lastIndexOf("."),
    sliced.lastIndexOf("!"),
    sliced.lastIndexOf("?")
  );
  if (lastEnd >= 80) {
    return sliced.slice(0, lastEnd + 1).trim();
  }
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 80 ? sliced.slice(0, lastSpace) : sliced).trim();
}

function base64ToUint8Array(base64) {
  const cleaned = String(base64 || "").replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function wrapPcmAsWav(pcmBytes, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const usableLen =
    bitsPerSample === 16 ? pcmBytes.byteLength - (pcmBytes.byteLength % 2) : pcmBytes.byteLength;
  const buffer = new ArrayBuffer(44 + usableLen);
  const view = new DataView(buffer);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + usableLen, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, usableLen, true);

  new Uint8Array(buffer).set(pcmBytes.subarray(0, usableLen), 44);
  return new Uint8Array(buffer);
}

function getCachedAudio(key) {
  if (!ttsCache.has(key)) return null;
  const entry = ttsCache.get(key);
  ttsCache.delete(key);
  ttsCache.set(key, entry);
  return entry;
}

function setCachedAudio(key, entry) {
  if (entry.bytes.byteLength > MAX_CACHE_BYTES) return;
  if (ttsCache.has(key)) ttsCache.delete(key);
  ttsCache.set(key, entry);
  while (ttsCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = ttsCache.keys().next().value;
    ttsCache.delete(oldestKey);
  }
}

async function fetchGeminiAudio(text, env, ttsModel, voiceName) {
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    ttsModel
  )}:generateContent`;

  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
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
    });

    const data = await res.json();

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        body: {
          error: data?.error?.message || "Gemini TTS yanıt veremedi (" + res.status + ").",
          status: res.status,
          ttsModel,
          voiceName,
          fallback: true,
        },
      };
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p?.inlineData?.data);
    if (!audioPart) {
      return {
        ok: false,
        status: 502,
        body: {
          error: "Ses verisi döndürülmedi.",
          ttsModel,
          voiceName,
          fallback: true,
        },
      };
    }

    const mimeType = String(audioPart.inlineData.mimeType || "audio/L16;codec=pcm;rate=24000");
    const rawBytes = base64ToUint8Array(audioPart.inlineData.data);
    const isPcm = /pcm|l16/i.test(mimeType) || !/(wav|mpeg|mp3|ogg|webm|aac)/i.test(mimeType);

    if (isPcm) {
      const rateMatch = mimeType.match(/rate=(\d+)/i);
      const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
      const wavBytes = wrapPcmAsWav(rawBytes, sampleRate, 1, 16);
      return { ok: true, bytes: wavBytes, contentType: "audio/wav" };
    }

    return { ok: true, bytes: rawBytes, contentType: mimeType };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      body: {
        error: "TTS bağlantı hatası: " + (err?.message || "Bilinmeyen hata"),
        fallback: true,
      },
    };
  }
}

async function synthesizeWithGemini(rawText, env, overrideVoice) {
  if (!env.GEMINI_API_KEY) {
    return json({ error: "GEMINI_API_KEY tanımlı değil.", fallback: true }, 500);
  }

  const text = sanitizeForTts(rawText);
  if (!text) {
    return json({ error: "Seslendirilecek metin boş.", fallback: true }, 400);
  }

  const ttsModel = String(env.GEMINI_TTS_MODEL || DEFAULT_TTS_MODEL).trim();
  const rawVoice = String(overrideVoice || env.GEMINI_TTS_VOICE || DEFAULT_TTS_VOICE).trim();
  const voiceName = rawVoice.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || DEFAULT_TTS_VOICE;
  const cacheKey = `${ttsModel}|${voiceName}|${text}`;

  const cached = getCachedAudio(cacheKey);
  if (cached) {
    return audioResponse(cached.bytes, cached.contentType, "HIT");
  }

  if (inFlightTts.has(cacheKey)) {
    const shared = await inFlightTts.get(cacheKey);
    if (shared.ok) {
      return audioResponse(shared.bytes, shared.contentType, "COALESCED");
    }
    return json(shared.body, shared.status);
  }

  const job = fetchGeminiAudio(text, env, ttsModel, voiceName)
    .then((result) => {
      if (result.ok) {
        setCachedAudio(cacheKey, { bytes: result.bytes, contentType: result.contentType });
      }
      return result;
    })
    .finally(() => {
      inFlightTts.delete(cacheKey);
    });

  inFlightTts.set(cacheKey, job);
  const result = await job;

  if (!result.ok) {
    return json(result.body, result.status);
  }
  return audioResponse(result.bytes, result.contentType, "MISS");
}

export default {
  async fetch(request, env) {
    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname.replace(/\/+$/, "") || "/";
    const studioVoice = Boolean(env.GEMINI_API_KEY);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === "GET" && path === "/tts-test") {
      const testVoice =
        reqUrl.searchParams.get("voice") ||
        String(env.GEMINI_TTS_VOICE || DEFAULT_TTS_VOICE).trim();
      const testText =
        reqUrl.searchParams.get("text") ||
        `Merhaba, ben ${ASSISTANT_NAME}. Mehmet Mesut Yılmaz'ın dijital asistanıyım. Şu an ${testVoice} sesini dinliyorsunuz.`;
      return synthesizeWithGemini(testText, env, testVoice);
    }

    if (request.method === "GET") {
      return json({
        ok: true,
        assistant: ASSISTANT_NAME,
        message: `${ASSISTANT_NAME} hazır ve çalışıyor!`,
        version: VERSION,
        hasKey: Boolean(env.GEMINI_API_KEY),
        studioVoice,
        ttsProvider: "gemini",
        ttsModel: String(env.GEMINI_TTS_MODEL || DEFAULT_TTS_MODEL).trim(),
        ttsVoice: String(env.GEMINI_TTS_VOICE || DEFAULT_TTS_VOICE).trim(),
        cacheEntries: ttsCache.size,
      });
    }

    if (request.method === "POST" && path === "/tts") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Geçersiz JSON verisi.", fallback: true }, 400);
      }
      return synthesizeWithGemini(body?.text, env, body?.voice);
    }

    if (request.method !== "POST") {
      return json({ error: "Sadece GET, POST ve OPTIONS desteklenir." }, 405);
    }

    if (!env.GEMINI_API_KEY) {
      return json({ error: "GEMINI_API_KEY tanımlı değil." }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Geçersiz JSON verisi." }, 400);
    }

    if (!body || typeof body !== "object") {
      return json({ error: "Geçersiz istek gövdesi." }, 400);
    }

    const contents = normalizeContents(body);
    if (contents.length === 0) {
      return json({ error: "Gönderilen mesaj boş." }, 400);
    }

    const payload = {
      contents,
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }],
      },
      generationConfig: body.generationConfig || {
        temperature: 0.65,
        maxOutputTokens: 220,
      },
    };

    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        return json(
          {
            error: data?.error?.message || "Mesut AI şu an yanıt veremedi.",
            status: res.status,
            assistant: ASSISTANT_NAME,
          },
          res.status
        );
      }

      const reply =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("")
          .trim() || "";

      return json({
        ok: true,
        assistant: ASSISTANT_NAME,
        reply,
        text: reply,
        answer: reply,
        version: VERSION,
        studioVoice,
      });
    } catch (err) {
      return json(
        {
          error: "Bağlantı hatası: " + (err?.message || "Bilinmeyen hata"),
          assistant: ASSISTANT_NAME,
        },
        500
      );
    }
  },
};
