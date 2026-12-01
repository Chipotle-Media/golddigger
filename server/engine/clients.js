import { writeFile } from 'node:fs/promises';

/**
 * Llamadas a los proveedores que usa el motor de producción. Todas reciben `f` (fetch) para poder simularlas.
 * Los modelos se eligen consultando la lista del proveedor, así no dependen de nombres que cambian con el tiempo.
 */
const T = (ms) => AbortSignal.timeout(ms);

export class ProviderError extends Error {
  constructor(message, { status, retryable = false } = {}) { super(message); this.status = status; this.retryable = retryable; }
}

async function json(res, who) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body.error?.message || body.detail?.message || (typeof body.detail === 'string' ? body.detail : '') || body.message || `error ${res.status}`;
    throw new ProviderError(`${who}: ${msg}`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  return body;
}

async function binary(res, who) {
  if (!res.ok) {
    let msg = `error ${res.status}`;
    try { const b = await res.json(); msg = b.detail?.message || b.error?.message || b.detail?.status || msg; } catch { /* sin JSON */ }
    throw new ProviderError(`${who}: ${msg}`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  return Buffer.from(await res.arrayBuffer());
}

const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, until: Date.now() + ttlMs });
  return value;
}
const keyId = (k) => String(k).slice(-6);
const isModelId = (m) => typeof m === 'string' && /^[\w.:/-]{3,80}$/.test(m) && !/predeterminado/i.test(m);

/** Extrae el primer objeto JSON de un texto (los modelos a veces agregan texto alrededor). */
export function parseJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new ProviderError('El modelo no devolvió JSON.');
  try { return JSON.parse(s.slice(start, end + 1)); } catch { throw new ProviderError('El modelo devolvió JSON inválido.', { retryable: true }); }
}

// ── Claude (Anthropic) ─────────────────────────────────────────────────────────
export async function claudeModel(f, key, wanted) {
  if (isModelId(wanted) && /claude/i.test(wanted)) return wanted;
  return cached(`anthropic:${keyId(key)}`, 3600e3, async () => {
    const body = await json(await f('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: T(20000) }), 'Claude');
    const ids = (body.data || []).map((m) => m.id);
    return ids.find((id) => /sonnet/i.test(id)) || ids[0] || 'claude-sonnet-4-5';
  });
}

export async function claudeJson(f, key, { system, prompt, model, maxTokens = 8000 }) {
  const m = await claudeModel(f, key, model);
  const body = await json(await f('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: m, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] }), signal: T(240000)
  }), 'Claude');
  const text = (body.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  return { data: parseJson(text), usage: { input: body.usage?.input_tokens || 0, output: body.usage?.output_tokens || 0 }, model: m };
}

// ── OpenAI ─────────────────────────────────────────────────────────────────────
async function openaiModels(f, key) {
  return cached(`openai:${keyId(key)}`, 3600e3, async () => {
    const body = await json(await f('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` }, signal: T(20000) }), 'OpenAI');
    return (body.data || []).sort((a, b) => (b.created || 0) - (a.created || 0)).map((m) => m.id);
  });
}

export async function openaiTextModel(f, key, wanted) {
  if (isModelId(wanted) && /^(gpt|o\d)/i.test(wanted)) return wanted;
  const ids = await openaiModels(f, key);
  const chat = ids.filter((id) => /^gpt-[\d.]+(o)?(-mini)?$/.test(id) || /^gpt-[\d.]+$/.test(id));
  return chat.find((id) => !/mini|nano/.test(id)) || chat[0] || 'gpt-4.1';
}

export async function openaiJson(f, key, { system, prompt, model }) {
  const m = await openaiTextModel(f, key, model);
  const body = await json(await f('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: m, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    signal: T(240000)
  }), 'OpenAI');
  return { data: parseJson(body.choices?.[0]?.message?.content), usage: { input: body.usage?.prompt_tokens || 0, output: body.usage?.completion_tokens || 0 }, model: m };
}

export async function openaiSpeech(f, key, { text, voice = 'alloy', out }) {
  const req = (model) => f('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, voice, input: text, response_format: 'mp3' }), signal: T(120000)
  });
  let res = await req('gpt-4o-mini-tts');
  if (res.status === 404 || res.status === 400) res = await req('tts-1-hd');
  await writeFile(out, await binary(res, 'OpenAI Audio'));
}

export async function openaiImage(f, key, { prompt, out, size = '1536x1024' }) {
  const ids = await openaiModels(f, key).catch(() => []);
  const model = ids.find((id) => /^gpt-image/.test(id)) || 'gpt-image-1';
  const body = await json(await f('https://api.openai.com/v1/images/generations', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size, n: 1 }), signal: T(240000)
  }), 'OpenAI Imágenes');
  const item = body.data?.[0];
  if (item?.b64_json) await writeFile(out, Buffer.from(item.b64_json, 'base64'));
  else if (item?.url) await writeFile(out, await binary(await f(item.url, { signal: T(60000) }), 'OpenAI Imágenes'));
  else throw new ProviderError('OpenAI Imágenes no devolvió una imagen.');
}

// ── ElevenLabs ─────────────────────────────────────────────────────────────────
export const DEFAULT_VOICE = 'JBFqnCBsd6RMkjVDRZzb';

export async function elevenSpeech(f, key, { text, voiceId = DEFAULT_VOICE, out, model = 'eleven_multilingual_v2' }) {
  const res = await f(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, model_id: model }), signal: T(180000)
  });
  await writeFile(out, await binary(res, 'ElevenLabs'));
}

/** Narración de corrido con marcas de tiempo por carácter (para repartir la voz entre escenas). */
export async function elevenSpeechTimed(f, key, { text, voiceId = DEFAULT_VOICE, out, model = 'eleven_multilingual_v2', previousText, nextText }) {
  const body = await json(await f(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, model_id: model, ...(previousText ? { previous_text: previousText.slice(-600) } : {}), ...(nextText ? { next_text: nextText.slice(0, 600) } : {}) }),
    signal: T(300000)
  }), 'ElevenLabs');
  const a = body.alignment || body.normalized_alignment;
  if (!body.audio_base64 || !a?.character_start_times_seconds?.length) throw new ProviderError('ElevenLabs no devolvió marcas de tiempo.');
  await writeFile(out, Buffer.from(body.audio_base64, 'base64'));
  return { starts: a.character_start_times_seconds, ends: a.character_end_times_seconds, chars: a.characters };
}

export async function elevenMusic(f, key, { prompt, seconds, out }) {
  const ms = Math.min(600000, Math.max(10000, Math.round(seconds * 1000)));
  const res = await f('https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128', {
    method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, music_length_ms: ms, force_instrumental: true }), signal: T(600000)
  });
  await writeFile(out, await binary(res, 'ElevenLabs Music'));
  return ms / 1000;
}

// ── Google Veo (Gemini API) ────────────────────────────────────────────────────
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';

/** Busca en la cuenta los modelos Veo disponibles y elige la variante pedida (lite, fast o estándar). */
const geminiModels = (f, key) => cached(`gm:${keyId(key)}`, 3600e3, async () => {
  const body = await json(await f(`${GEMINI}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key }, signal: T(20000) }), 'Google AI');
  return (body.models || []).map((m) => m.name).filter(Boolean);
});

export async function veoModel(f, key, variant = 'fast') {
  const all = (await geminiModels(f, key)).filter((n) => /veo/i.test(n));
  if (!all.length) throw new ProviderError('Tu llave de Google AI no tiene acceso a Veo. Revisa que el proyecto tenga facturación activa.');
  const score = (n) => (/3\.1/.test(n) ? 30 : /-3/.test(n) ? 20 : 10) + (/preview/.test(n) ? 0 : 1);
  const kindOf = (n) => (/lite/.test(n) ? 'lite' : /fast/.test(n) ? 'fast' : 'standard');
  const pick = (kind) => all.filter((n) => kindOf(n) === kind).sort((a, b) => score(b) - score(a))[0];
  return pick(variant) || pick('fast') || pick('standard') || all[0];
}

export async function veoStart(f, key, { model, prompt, resolution = '1080p', seconds = 8, aspectRatio = '16:9', references = [] }) {
  const name = model.startsWith('models/') ? model : `models/${model}`;
  const instance = { prompt };
  // Con imágenes de referencia Veo exige 8 s y personGeneration «allow_adult».
  if (references.length) instance.referenceImages = references.map((r) => ({ image: { inlineData: { mimeType: r.mime, data: r.data } }, referenceType: 'asset' }));
  const body = await json(await f(`${GEMINI}/${name}:predictLongRunning`, {
    method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ instances: [instance], parameters: { aspectRatio, resolution, durationSeconds: references.length ? 8 : seconds, personGeneration: references.length ? 'allow_adult' : 'allow_all' } }),
    signal: T(60000)
  }), 'Veo');
  if (!body.name) throw new ProviderError('Veo no devolvió una operación.');
  return body.name;
}

/** Revisa una operación de Veo. Devuelve { done:false } o { done:true, uri } o lanza error si fue rechazada. */
export async function veoPoll(f, key, op) {
  const body = await json(await f(`${GEMINI}/${op}`, { headers: { 'x-goog-api-key': key }, signal: T(30000) }), 'Veo');
  if (!body.done) return { done: false };
  if (body.error) throw new ProviderError(`Veo: ${body.error.message || 'la generación falló'}`, { retryable: true });
  const r = body.response?.generateVideoResponse || body.response || {};
  const uri = r.generatedSamples?.[0]?.video?.uri || r.generatedVideos?.[0]?.video?.uri;
  if (!uri) {
    const reasons = (r.raiMediaFilteredReasons || r.raiFilteredReasons || []).join(' ');
    throw new ProviderError(`Veo rechazó la escena por sus filtros de seguridad${reasons ? ': ' + reasons : ''}.`, { status: 'filtered' });
  }
  return { done: true, uri };
}

export async function veoDownload(f, key, uri, out) {
  await writeFile(out, await binary(await f(uri, { headers: { 'x-goog-api-key': key }, redirect: 'follow', signal: T(300000) }), 'Veo'));
}

// ── Pixabay / Pexels (biblioteca de clips) ─────────────────────────────────────
export async function stockClip(f, { provider, key, query, out, minSeconds = 5 }) {
  let url;
  if (provider === 'pixabay') {
    const body = await json(await f(`https://pixabay.com/api/videos/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query.slice(0, 95))}&per_page=20&safesearch=true`, { signal: T(30000) }), 'Pixabay');
    const hit = (body.hits || []).find((h) => h.duration >= minSeconds) || body.hits?.[0];
    url = hit && (hit.videos?.large?.url || hit.videos?.medium?.url || hit.videos?.small?.url);
  } else {
    const body = await json(await f(`https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=15&orientation=landscape`, { headers: { Authorization: key }, signal: T(30000) }), 'Pexels');
    const v = (body.videos || []).find((x) => x.duration >= minSeconds) || body.videos?.[0];
    const file = v && (v.video_files || []).filter((x) => x.width >= 1280).sort((a, b) => a.width - b.width)[0];
    url = file?.link;
  }
  if (!url) return false;
  await writeFile(out, await binary(await f(url, { signal: T(300000) }), provider));
  return true;
}

// ── Gemini texto ───────────────────────────────────────────────────────────────
/** Modelos de texto de Gemini «flash», del más nuevo al más viejo (si uno está saturado se usa el siguiente). */
export async function geminiTextModels(f, key) {
  const names = (await geminiModels(f, key).catch(() => [])).map((n) => n.replace(/^models\//, ''))
    .filter((n) => /^gemini-/.test(n) && !/image|tts|audio|live|embed|thinking|exp|banana|robotics|computer/.test(n));
  const ver = (n) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(n)?.[1]) || 0;
  // Primero los estables (los «preview» son los que más se saturan), luego la versión más nueva.
  const byVer = (list) => list.sort((a, b) => (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0) || ver(b) - ver(a));
  // Primero Flash; si Google está saturado, Pro y Flash-Lite de respaldo (otro modelo suele responder aunque uno esté lleno).
  const flash = byVer(names.filter((n) => /flash/.test(n) && !/lite/.test(n))).slice(0, 3);
  const pro = byVer(names.filter((n) => /pro/.test(n))).slice(0, 2);
  const lite = byVer(names.filter((n) => /flash-lite/.test(n))).slice(0, 1);
  const list = [...flash, ...pro, ...lite];
  return list.length ? list : ['gemini-2.5-flash'];
}
export const geminiTextModel = async (f, key) => (await geminiTextModels(f, key))[0];

export async function geminiJson(f, key, { system, prompt, images = [], maxTokens = 8000, retryDelayMs = 2500 }) {
  const models = await geminiTextModels(f, key);
  let last = null;
  // Hasta 9 intentos rotando modelos, con espera creciente (~2 minutos en total si Google sigue saturado).
  for (let attempt = 0; attempt < Math.max(9, models.length); attempt++) {
    const model = models[attempt % models.length];
    try {
      const body = await json(await f(`${GEMINI}/models/${model}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: prompt }, ...images.map((im) => ({ inlineData: { mimeType: im.mime, data: im.data } }))] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: Math.max(maxTokens, 8192), temperature: 0.8 } }),
        signal: T(240000)
      }), 'Gemini');
      const text = (body.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
      if (!text) throw new ProviderError(`Gemini no devolvió texto${body.candidates?.[0]?.finishReason ? ' (' + body.candidates[0].finishReason + ')' : ''}.`, { retryable: true });
      return { data: parseJson(text), usage: { input: body.usageMetadata?.promptTokenCount || 0, output: body.usageMetadata?.candidatesTokenCount || 0 }, model };
    } catch (err) {
      last = err;
      if (!err.retryable) throw err;
      await new Promise((r) => setTimeout(r, Math.min(retryDelayMs * (attempt + 1), 6 * retryDelayMs)));
    }
  }
  throw last;
}

// ── Gemini Imágenes ────────────────────────────────────────────────────────────
/** Modelo de imágenes de Gemini disponible para la llave; prefiere los que aceptan varias referencias. */
export async function geminiImageModel(f, key) {
  const all = (await geminiModels(f, key).catch(() => [])).map((n) => n.replace(/^models\//, ''))
    .filter((n) => (/banana/i.test(n) || (/image/i.test(n) && /gemini/i.test(n))) && !/imagen|edit|tts|embed/i.test(n));
  const score = (n) => (/banana/.test(n) ? 40 : /pro-image/.test(n) ? 25 : /flash-image/.test(n) && !/lite/.test(n) ? 30 : 10)
    + (Number(/(\d+(?:\.\d+)?)/.exec(n)?.[1]) || 0) - (/preview|exp/.test(n) ? 0.5 : 0);
  return all.sort((a, b) => score(b) - score(a))[0] || 'gemini-nano-banana-2.1';
}

/** Busca la primera imagen en base64 en la respuesta, venga de la Interactions API o de generateContent. */
function findImage(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (node.inlineData?.data && /^image\//.test(node.inlineData.mimeType || 'image/')) return node.inlineData.data;
  if (node.inline_data?.data) return node.inline_data.data;
  if ((node.type === 'image' || /^image\//.test(node.mime_type || '')) && typeof node.data === 'string' && node.data.length > 100) return node.data;
  for (const v of Array.isArray(node) ? node : Object.values(node)) {
    const hit = findImage(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export async function geminiImage(f, key, { prompt, out, references = [], aspectRatio = '16:9' }) {
  const model = await geminiImageModel(f, key);
  const headers = { 'x-goog-api-key': key, 'Content-Type': 'application/json' };
  const refs = references.slice(0, 3);
  // Interactions API (actual); si la llave o el modelo no la admiten, generateContent.
  let res = await f(`${GEMINI}/interactions`, {
    method: 'POST', headers, signal: T(240000),
    body: JSON.stringify({
      model,
      input: refs.length ? [{ type: 'text', text: prompt }, ...refs.map((r) => ({ type: 'image', mime_type: r.mime, data: r.data }))] : prompt,
      response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: aspectRatio }
    })
  });
  if ([400, 404, 405].includes(res.status)) {
    res = await f(`${GEMINI}/models/${model}:generateContent`, {
      method: 'POST', headers, signal: T(240000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, ...refs.map((r) => ({ inlineData: { mimeType: r.mime, data: r.data } }))] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } }
      })
    });
  }
  const body = await json(res, 'Gemini Imágenes');
  const data = findImage(body);
  if (!data) {
    const why = body.promptFeedback?.blockReason || body.candidates?.[0]?.finishReason || '';
    throw new ProviderError(`Gemini no devolvió una imagen${why ? ' (' + why + ')' : ''}. Ajusta la descripción o la dirección visual.`, { status: 'filtered' });
  }
  await writeFile(out, Buffer.from(data, 'base64'));
}
