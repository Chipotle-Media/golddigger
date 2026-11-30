import { mkdir, stat, readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import * as C from './clients.js';
import * as M from './media.js';
import * as yt from '../youtube.js';
import { parseOwnScript } from './script.js';
import { parseRefs, findOutliers } from './inspiration.js';
import { PRICES, SCENE_SECONDS, sceneCount, tokenCost, veoCap, veoRate } from './pricing.js';

/**
 * Un ejecutor por tipo de proceso del flujo. Cada uno recibe `ctx` (ver runner.js) y devuelve
 * { summary } o { skipped: true, summary }. Los resultados compartidos se guardan en ctx.data.
 */
export class StepError extends Error {
  constructor(message, { retryable = false } = {}) { super(message); this.retryable = retryable; }
}

const exists = (f) => access(f).then(() => true, () => false);
const pad = (i) => String(i + 1).padStart(2, '0');
const extra = (node, re) => node.extras?.find((x) => re.test(x.key))?.value?.trim();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Dirección visual de la pieza (copia tomada al iniciarla, o la actual de la campaña). */
export const visualOf = (ctx) => ctx.production.settings?.visual || ctx.campaign?.visual || {};
const TYPE_EN = {
  'Cinematográfico realista': 'Photorealistic cinematic live-action footage', 'Documental': 'Documentary-style footage',
  'Animación 3D': '3D animated film style', 'Ilustración 2D': '2D illustrated animation', 'Anime': 'Anime style animation',
  'Acuarela': 'Watercolor painting animation', 'Stop motion': 'Stop-motion animation', 'Personalizado': ''
};
function visualLines(ctx) {
  const v = visualOf(ctx);
  const out = [];
  if (v.type) out.push(`Tipo de visuales: ${v.type}.`);
  if (v.style) out.push(`Estilo visual definido por el equipo: ${v.style}`);
  if (v.character?.name || v.character?.description) out.push(`Personaje recurrente: ${v.character.name || 'el personaje'} — ${v.character.description || ''}`);
  if (v.avoid) out.push(`Evitar en las imágenes: ${v.avoid}`);
  if (v.refs?.length) out.push(`Hay ${v.refs.length} imagen(es) de referencia (${v.refs.map((r) => r.kind).join(', ')}).`);
  return out;
}

function brief(ctx) {
  const c = ctx.campaign || {};
  const lines = [
    `Canal de YouTube: ${ctx.channel?.name || 'sin nombre'}.`,
    `Campaña: ${c.name || ''}. Nicho: ${c.niche || 'general'}.`,
    `Formato: video horizontal 16:9 de unos ${Math.round(ctx.production.targetSeconds / 6) / 10} minutos, narrado en español neutro de México.`,
    c.instructions ? `Instrucciones editoriales de la campaña: ${c.instructions}` : '',
    c.references ? `Referencias de la campaña (inspiración, nunca copiar): ${c.references}` : '',
    ctx.production.topic ? `Tema pedido para esta pieza: ${ctx.production.topic}` : '',
    ...visualLines(ctx),
    ctx.node.prompt ? `Instrucciones de este paso: ${ctx.node.prompt}` : '',
    ...(ctx.node.extras || []).filter((x) => x.key && x.value).map((x) => `${x.key}: ${x.value}`)
  ];
  return lines.filter(Boolean).join('\n');
}

/** Texto con IA según la herramienta del paso (Claude u OpenAI). Responde siempre JSON. */
async function llm(ctx, { system, prompt, maxTokens }) {
  const tool = ctx.node.tool;
  const provider = tool === 'OpenAI' ? 'openai' : 'anthropic';
  const key = await ctx.key(provider);
  const sys = `${system}\nResponde únicamente con un objeto JSON válido, sin texto adicional.`;
  const r = provider === 'openai'
    ? await C.openaiJson(ctx.f, key, { system: sys, prompt, model: ctx.node.model })
    : await C.claudeJson(ctx.f, key, { system: sys, prompt, model: ctx.node.model, maxTokens });
  await ctx.charge(tokenCost(provider, r.usage));
  return r.data;
}

/** Narración de corrido: bloques de hasta ~4,500 caracteres con marcas de tiempo; se corta entre escenas, en las pausas. */
async function continuousNarration(ctx, key, voiceId) {
  const scenes = ctx.data.scenes;
  const groups = [];
  let cur = [];
  for (let i = 0; i < scenes.length; i++) {
    const len = cur.reduce((a, k) => a + scenes[k].narration.length + 1, 0);
    if (cur.length && len + scenes[i].narration.length > 4500) { groups.push(cur); cur = []; }
    cur.push(i);
  }
  if (cur.length) groups.push(cur);
  let total = 0;
  for (let g = 0; g < groups.length; g++) {
    const idx = groups[g];
    const text = idx.map((k) => scenes[k].narration).join(' ');
    const take = `voice/take_${pad(g)}.mp3`;
    await ctx.checkBudget(text.length * PRICES.elevenSpeechPerChar);
    const al = await C.elevenSpeechTimed(ctx.f, key, {
      text, voiceId, out: ctx.file(take),
      previousText: g > 0 ? groups[g - 1].map((k) => scenes[k].narration).join(' ') : undefined,
      nextText: g < groups.length - 1 ? groups[g + 1].map((k) => scenes[k].narration).join(' ') : undefined
    });
    await ctx.charge(text.length * PRICES.elevenSpeechPerChar);
    const takeSeconds = await M.duration(ctx.file(take));
    const at = (i, which) => Math.min(takeSeconds, (which === 'end' ? al.ends : al.starts)[Math.max(0, Math.min(i, al.starts.length - 1))] || 0);
    // Posición de cada escena en el texto (las marcas vienen por carácter).
    let pos = 0;
    const spans = idx.map((k) => { const s = pos; pos += scenes[k].narration.length + 1; return [s, s + scenes[k].narration.length - 1]; });
    const cuts = [0];
    for (let j = 1; j < idx.length; j++) cuts.push((at(spans[j - 1][1], 'end') + at(spans[j][0], 'start')) / 2);
    cuts.push(null);
    for (let j = 0; j < idx.length; j++) {
      const sc = scenes[idx[j]];
      const rel = `voice/scene_${pad(idx[j])}.mp3`;
      await M.cutAudio({ input: ctx.file(take), start: cuts[j], end: cuts[j + 1], out: ctx.file(rel) });
      sc.audio = rel;
      sc.audioSeconds = await M.duration(ctx.file(rel));
      // Sin silencios añadidos: los cortes ya caen en las pausas naturales; solo un respiro entre bloques.
      sc.seconds = Math.max(1.5, Math.round((sc.audioSeconds + (j === idx.length - 1 && g < groups.length - 1 ? 0.3 : 0)) * 100) / 100);
      total += sc.seconds;
    }
    await ctx.save();
  }
  ctx.data.narration = { mode: 'continua', takes: groups.length };
  await ctx.save();
  return { summary: `Narración de corrido en ${groups.length === 1 ? 'una toma' : groups.length + ' tomas'} · ${Math.round(total)} s repartidos en ${scenes.length} escenas` };
}

/** Parecido entre dos textos: proporción de secuencias de 5 palabras del nuevo que ya estaban en la referencia. */
export function overlap(newText, refText, n = 5) {
  const toks = (t) => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ\s]/g, ' ').split(/\s+/).filter(Boolean);
  const grams = (w) => { const out = []; for (let i = 0; i + n <= w.length; i++) out.push(w.slice(i, i + n).join(' ')); return out; };
  const ref = new Set(grams(toks(refText)));
  const mine = grams(toks(newText));
  if (!mine.length) return 0;
  return mine.filter((g) => ref.has(g)).length / mine.length;
}
export const MAX_OVERLAP = 0.12;

/** Guion basado en un video de referencia: mismo tema y estructura, con palabras, ejemplos y datos propios. */
async function referenceScript(ctx) {
  if (ctx.node.tool === 'Manual') throw new StepError('Para escribir a partir de una referencia elige Claude en el paso Guion.');
  const ref = ctx.production.settings.refScript;
  const n = sceneCount(ctx.production.targetSeconds);
  let feedback = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await llm(ctx, {
      maxTokens: 12000,
      system: 'Eres guionista de videos de YouTube en español neutro de México. Partes de un video que funcionó y escribes uno NUEVO y mejor: mismo tema y misma estructura (tipo de gancho, número y orden de puntos, ritmo, cierre), pero con tus palabras, otros ejemplos y datos nuevos verificables.',
      prompt: `${brief(ctx)}\n\nVideo de referencia${ref.url ? ` (${ref.url})` : ''}. Transcripción:\n<<<\n${ref.transcript.slice(0, 20000)}\n>>>\n\n` +
        'Reglas: no copies frases ni oraciones de la transcripción (ni casi iguales); cambia los ejemplos y agrega al menos 3 datos que la referencia no menciona; mejora el gancho; no menciones al otro canal.\n' + feedback +
        `Escribe el guion en exactamente ${n} escenas de ${SCENE_SECONDS} segundos.\n` +
        `- "narration": lo que dice la voz, en español, entre 15 y 19 palabras. La primera escena es el gancho; la última cierra con una pregunta al público.\n` +
        '- "visual": la toma en INGLÉS para el generador (sujeto, acción, encuadre, cámara, luz). Sin texto en pantalla, logotipos ni personas reales conocidas.\n' +
        '- "keywords": 2 a 4 palabras en inglés para buscar un clip de stock.\n' +
        '- "character": true si aparece el personaje recurrente (nómbralo sin describir su físico).\n' +
        '- "style": una frase en inglés con el estilo visual común.\n\n' +
        'Devuelve: {"title": "título propio (distinto al de la referencia)", "style": "...", "newFacts": ["dato nuevo"], "scenes": [{"narration": "...", "visual": "...", "keywords": "...", "character": false}]}'
    });
    const script = normalizeScript(r, Math.max(2, Math.floor(n * 0.7)));
    if (!script) throw new StepError('El guion llegó incompleto.', { retryable: true });
    const sim = overlap(script.scenes.map((s) => s.narration).join(' '), ref.transcript);
    if (sim > MAX_OVERLAP) {
      if (attempt === 1) { feedback = `IMPORTANTE: el intento anterior repitió ${Math.round(sim * 100)} % de frases de la referencia. Reescribe todo con palabras propias.\n`; continue; }
      throw new StepError(`El guion quedó demasiado parecido a la referencia (${Math.round(sim * 100)} % de frases repetidas). Reintenta o usa otra referencia.`);
    }
    ctx.data.script = { ...script, basedOn: { url: ref.url || null, similarity: Math.round(sim * 1000) / 10 }, newFacts: Array.isArray(r.newFacts) ? r.newFacts.slice(0, 10).map(String) : [] };
    ctx.data.scenes = script.scenes.map((s) => ({ ...s }));
    await ctx.setProduction({ title: script.title || ctx.production.title, topic: ctx.production.topic || script.title });
    return { summary: `${script.scenes.length} escenas · «${script.title}» · basado en la referencia (${Math.round(sim * 100)} % de frases en común)` };
  }
}

/** Guion propio: se divide en escenas sin tocar el texto; Claude solo escribe las tomas (o se usan las notas del equipo). */
async function ownScript(ctx) {
  const own = parseOwnScript(ctx.production.settings.ownScript);
  if (own.scenes.length < 2) throw new StepError('El guion propio es muy corto.');
  const v = visualOf(ctx);
  const charName = v.character?.name?.toLowerCase();
  let shots = null, title = own.title, style = '';
  if (ctx.node.tool !== 'Manual') {
    const r = await llm(ctx, {
      maxTokens: 12000,
      system: 'Eres director de fotografía de videos de YouTube. Para cada fragmento de narración (que NO debes cambiar) describes la toma que lo acompaña, para un generador de video.',
      prompt: `${brief(ctx)}\n\nNarración por escena (${own.scenes.length} escenas). «Nota» es lo que el equipo pidió ver; respétala:\n` +
        own.scenes.map((s, i) => `${i + 1}. ${s.narration}${s.note ? `  [Nota${s.continues ? ' (continúa)' : ''}: ${s.note}]` : ''}`).join('\n') +
        `\n\nPara CADA escena, en el mismo orden y exactamente ${own.scenes.length}:\n` +
        '- "visual": la toma en INGLÉS (sujeto, acción, encuadre, movimiento de cámara, luz). Sin texto en pantalla, logotipos ni personas reales conocidas. Si la escena continúa la nota anterior, varía el encuadre.\n' +
        '- "keywords": 2 a 4 palabras en inglés para buscar un clip de stock.\n' +
        '- "character": true si aparece el personaje recurrente (nómbralo sin describir su físico).\n' +
        `${own.title ? '' : '- "title": un título provisional en español.\n'}- "style": una frase en inglés con el estilo visual común.\n\n` +
        'Devuelve: {"title": "...", "style": "...", "scenes": [{"visual": "...", "keywords": "...", "character": false}]}'
    });
    if (Array.isArray(r.scenes) && r.scenes.length === own.scenes.length) shots = r.scenes;
    else throw new StepError(`Claude describió ${r.scenes?.length || 0} tomas para ${own.scenes.length} escenas.`, { retryable: true });
    title = title || String(r.title || '').trim().slice(0, 100);
    style = String(r.style || '').trim();
  }
  const scenes = own.scenes.map((s, i) => {
    const shot = shots?.[i] || {};
    const visual = String(shot.visual || s.note || s.narration).trim();
    return {
      narration: s.narration, visual,
      keywords: String(shot.keywords || '').trim() || s.narration.split(/\s+/).slice(0, 3).join(' '),
      character: shot.character === true || Boolean(charName && `${s.note} ${visual}`.toLowerCase().includes(charName))
    };
  });
  ctx.data.script = { title: title || ctx.production.topic || 'Guion propio', style, scenes, own: true };
  ctx.data.scenes = scenes.map((s) => ({ ...s }));
  await ctx.setProduction({ title: ctx.data.script.title });
  return { summary: `Guion propio: ${scenes.length} escenas · ${own.words} palabras · «${ctx.data.script.title}»` };
}

/** Videos destacados de los canales de referencia de la campaña (si hay y el canal está conectado). */
async function provenTopics(ctx) {
  const refs = parseRefs(ctx.campaign?.references);
  if (!refs.length) return null;
  try {
    const { tokens, client, save } = await ctx.youtube();
    const { tokens: t, rotated } = await yt.ensureAccess(ctx.f, client, tokens);
    if (rotated) await save(t);
    const short = /9:16|short/i.test(ctx.campaign?.format || '');
    const r = await findOutliers(ctx.f, t.accessToken, refs, { short });
    ctx.data.references = { channels: r.channels, outliers: r.outliers, at: new Date().toISOString() };
    await ctx.save();
    return r;
  } catch (err) {
    return { outliers: [], errors: [err.message] };
  }
}

const manualSkip = (what) => ({ skipped: true, summary: `${what}: paso manual, se omite en la producción automática.` });

function normalizeScript(s, minScenes) {
  if (!s || !Array.isArray(s.scenes)) return null;
  const scenes = s.scenes
    .map((x) => ({ narration: String(x.narration || '').trim(), visual: String(x.visual || '').trim(), keywords: String(x.keywords || '').trim(), character: x.character === true }))
    .filter((x) => x.narration && x.visual);
  if (scenes.length < minScenes) return null;
  return { title: String(s.title || '').trim().slice(0, 100), style: String(s.style || '').trim(), scenes };
}

export const EXECUTORS = {
  async 'Investigación'(ctx) {
    if (ctx.node.tool === 'Manual') return manualSkip('Investigación');
    if (ctx.production.settings?.ownScript) return { skipped: true, summary: 'Guion propio: no hace falta investigar el tema.' };
    if (ctx.production.settings?.refScript) return { skipped: true, summary: 'Basado en un video de referencia: el guion trae el tema y datos nuevos.' };
    const prev = ctx.data.previousTitles?.length ? `\nNo repitas estos temas ya producidos: ${ctx.data.previousTitles.join(' · ')}` : '';
    // Estrategia de referencias: temas que ya demostraron funcionar en canales del nicho (sin copiar guiones ni títulos).
    const proven = ctx.production.topic ? null : await provenTopics(ctx);
    const inspo = proven?.outliers?.length
      ? '\n\nVideos que destacan en canales de referencia del nicho (vistas frente a lo normal de su canal). Úsalos para elegir un tema con demanda comprobada; ' +
        'NO copies su título, guion ni estructura exacta: propone un ángulo propio, datos nuevos y un título distinto. Si eliges uno, indica su número en "inspiredBy".\n' +
        proven.outliers.map((o, i) => `${i + 1}. «${o.title}» · ${o.views.toLocaleString('es-MX')} vistas · ${o.score}× lo normal · ${o.channel}`).join('\n')
      : '';
    const r = await llm(ctx, {
      system: 'Eres investigador editorial de un canal de YouTube en español. Propones temas con potencial de audiencia y datos verificables.',
      prompt: `${brief(ctx)}${prev}${inspo}\n\nDevuelve: {"topic": "tema concreto del video", "angle": "enfoque original en una frase", "keyFacts": ["dato verificable", "..."], "sources": ["fuente sugerida para verificar"], "warnings": ["datos inciertos o que requieren verificación"]${inspo ? ', "inspiredBy": 0' : ''}}`
    });
    if (!r.topic) throw new StepError('La investigación no propuso un tema.', { retryable: true });
    const used = proven?.outliers?.[Number(r.inspiredBy) - 1];
    if (used) r.inspiration = { title: used.title, views: used.views, score: used.score, channel: used.channel, url: used.url };
    if (proven?.errors?.length) r.warnings = [...(Array.isArray(r.warnings) ? r.warnings : []), ...proven.errors.map((e) => `Referencias: ${e}`)];
    delete r.inspiredBy;
    ctx.data.research = r;
    if (!ctx.production.topic) await ctx.setProduction({ topic: String(r.topic).slice(0, 200) });
    return { summary: `Tema: ${r.topic}${used ? ` · inspirado en «${used.title}» (${used.score}× lo normal en ${used.channel})` : proven?.outliers ? ` · ${proven.outliers.length} referencias analizadas` : ''}` };
  },

  async 'Guion'(ctx) {
    if (ctx.production.settings?.ownScript) return ownScript(ctx);
    if (ctx.production.settings?.refScript) return referenceScript(ctx);
    if (ctx.node.tool === 'Manual') throw new StepError('El guion es necesario para producir el video; elige Claude en este paso.');
    const n = sceneCount(ctx.production.targetSeconds);
    const research = ctx.data.research ? `\nInvestigación previa: ${JSON.stringify(ctx.data.research)}` : '';
    const r = await llm(ctx, {
      maxTokens: 12000,
      system: 'Eres guionista de videos de YouTube en español neutro de México. Escribes narraciones claras, con ritmo y un gancho fuerte, y describes cada escena para un generador de video.',
      prompt: `${brief(ctx)}${research}\n\nEscribe el guion en exactamente ${n} escenas de ${SCENE_SECONDS} segundos.\n` +
        `- "narration": lo que dice la voz en esa escena, en español, entre 15 y 19 palabras (debe leerse en menos de ${SCENE_SECONDS} segundos). La primera escena es el gancho; la última cierra con una pregunta al público.\n` +
        '- "visual": descripción en INGLÉS de la toma para el generador de video: sujeto, acción, encuadre, movimiento de cámara, luz. Sin texto en pantalla, sin logotipos, sin personas reales conocidas.\n' +
        '- "keywords": 2 a 4 palabras en inglés para buscar un clip de stock equivalente.\n' +
        '- "character": true si en la escena aparece el personaje recurrente (si la campaña tiene uno); en ese caso nómbralo en "visual" sin describir su físico, que se agrega automáticamente.\n' +
        '- Respeta el tipo de visuales y el estilo definidos por el equipo en todas las escenas.\n' +
        '- "style": una frase en inglés con el estilo visual común a todas las escenas (paleta, época, tipo de cámara).\n\n' +
        'Devuelve: {"title": "título provisional", "style": "...", "scenes": [{"narration": "...", "visual": "...", "keywords": "...", "character": false}]}'
    });
    const script = normalizeScript(r, Math.max(2, Math.floor(n * 0.7)));
    if (!script) throw new StepError('El guion llegó incompleto.', { retryable: true });
    ctx.data.script = script;
    ctx.data.scenes = script.scenes.map((s) => ({ ...s }));
    await ctx.setProduction({ title: script.title || ctx.production.title });
    return { summary: `${script.scenes.length} escenas · «${script.title}»` };
  },

  async 'Revisión'(ctx) {
    if (ctx.node.tool === 'Manual' || !ctx.data.script) return manualSkip('Revisión');
    if (ctx.production.settings?.ownScript) {
      // El texto es del equipo: solo se revisa y se avisa; no se reescribe.
      const r = await llm(ctx, {
        system: 'Eres editor y verificador de hechos de un canal de YouTube en español. Señalas errores de datos, frases confusas o riesgos, sin reescribir el texto.',
        prompt: `${brief(ctx)}\n\nGuion escrito por el equipo:\n${ctx.data.script.scenes.map((s, i) => `${i + 1}. ${s.narration}`).join('\n')}\n\n` +
          'Revisa hechos, claridad y que sea apto para YouTube (sin afirmaciones peligrosas o difamatorias). No reescribas: solo observaciones concretas con el número de escena.\n' +
          'Devuelve: {"approved": true|false, "issues": ["Escena 3: observación"]}'
      });
      ctx.data.review = { approved: r.approved !== false, issues: Array.isArray(r.issues) ? r.issues.map(String).slice(0, 20) : [] };
      return { summary: `${ctx.data.review.issues.length} observaciones · tu texto se conserva tal cual` };
    }
    const r = await llm(ctx, {
      maxTokens: 12000,
      system: 'Eres editor y verificador de hechos de un canal de YouTube en español. Corriges errores, exageraciones y frases poco naturales sin cambiar la estructura.',
      prompt: `${brief(ctx)}\n\nGuion a revisar: ${JSON.stringify(ctx.data.script)}\n\nRevisa hechos, coherencia, originalidad y que cada narración tenga entre 15 y 19 palabras. Conserva el mismo número de escenas.\n` +
        'Devuelve: {"approved": true|false, "issues": ["observación"], "script": {"title": "...", "style": "...", "scenes": [{"narration": "...", "visual": "...", "keywords": "...", "character": false}]}}'
    });
    const fixed = normalizeScript(r.script, Math.max(2, Math.floor(ctx.data.script.scenes.length * 0.8)));
    if (fixed) {
      ctx.data.script = fixed;
      ctx.data.scenes = fixed.scenes.map((s) => ({ ...s }));
      if (fixed.title) await ctx.setProduction({ title: fixed.title });
    }
    ctx.data.review = { approved: Boolean(r.approved), issues: Array.isArray(r.issues) ? r.issues.slice(0, 20) : [] };
    return { summary: `${ctx.data.review.issues.length} observaciones${fixed ? ' · guion corregido' : ''}` };
  },

  async 'Narración'(ctx) {
    const scenes = ctx.data.scenes;
    if (!scenes?.length) throw new StepError('No hay guion para narrar.');
    if (ctx.node.tool === 'Manual') throw new StepError('La narración automática necesita ElevenLabs.');
    const openai = ctx.node.tool.startsWith('OpenAI');
    const key = await ctx.key(openai ? 'openai' : 'elevenlabs');
    await mkdir(ctx.file('voice'), { recursive: true });
    const voice = extra(ctx.node, /voz|voice/i);
    // Como en ElevenLabs a mano: todo el guion en una toma (entonación continua) y luego se reparte por escena.
    if (!openai && !scenes.every((sc) => sc.audio)) {
      try { return await continuousNarration(ctx, key, voice || C.DEFAULT_VOICE); } catch (err) {
        if (err instanceof StepError || err.status === 401 || err.status === 402 || err.status === 429) throw err;
        ctx.data.narrationNote = `Narración por escena (sin marcas de tiempo: ${err.message})`;
      }
    }
    let chars = 0;
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      const rel = `voice/scene_${pad(i)}.mp3`;
      if (!(sc.audio === rel && await exists(ctx.file(rel)))) {
        if (openai) await C.openaiSpeech(ctx.f, key, { text: sc.narration, voice: voice || 'alloy', out: ctx.file(rel) });
        else await C.elevenSpeech(ctx.f, key, { text: sc.narration, voiceId: voice || C.DEFAULT_VOICE, out: ctx.file(rel) });
        chars += sc.narration.length;
        await ctx.charge(sc.narration.length * (openai ? PRICES.openaiSpeechPerChar : PRICES.elevenSpeechPerChar));
      }
      sc.audio = rel;
      sc.audioSeconds = await M.duration(ctx.file(rel));
      sc.seconds = Math.max(3, Math.round((sc.audioSeconds + 0.45) * 100) / 100);
      await ctx.save();
    }
    const total = scenes.reduce((a, s) => a + s.seconds, 0);
    return { summary: `${scenes.length} pistas de voz · ${Math.round(total)} s${voice ? '' : ' · voz predeterminada'}` };
  },

  async 'Escenas'(ctx) {
    const scenes = ctx.data.scenes;
    if (!scenes?.length) throw new StepError('No hay guion con escenas.');
    await mkdir(ctx.file('scenes'), { recursive: true });
    const tool = ctx.node.tool;
    if (tool === 'Google Veo (API)') {
      const mode = ctx.production.settings?.sceneMode || 'veo';
      const picks = pickVeoScenes(scenes, mode);
      if (picks.length === scenes.length) return veoScenes(ctx, scenes);
      const rest = scenes.map((_, i) => i).filter((i) => !picks.includes(i));
      const a = picks.length ? await veoScenes(ctx, scenes, picks) : null;
      await imageScenes(ctx, scenes, rest);
      return { summary: `${picks.length} escenas con Veo y ${rest.length} con imágenes de Gemini en movimiento${a?.refsNote || ''}` };
    }
    if (tool === 'Biblioteca de clips') return stockScenes(ctx, scenes);
    if (tool === 'Gemini Imágenes' || tool === 'OpenAI Imágenes') return imageScenes(ctx, scenes);
    return { skipped: true, summary: 'Sin generador de escenas: se usará fondo liso.' };
  },

  async 'Música'(ctx) {
    if (ctx.node.tool !== 'ElevenLabs Music') return { skipped: true, summary: 'Sin música de fondo (la biblioteca musical todavía está vacía).' };
    const rel = 'music.mp3';
    const seconds = (ctx.data.scenes || []).reduce((a, s) => a + (s.seconds || SCENE_SECONDS), 0) || ctx.production.targetSeconds;
    if (!(ctx.data.music === rel && await exists(ctx.file(rel)))) {
      const key = await ctx.key('elevenlabs');
      const prompt = `${ctx.node.prompt || 'Instrumental background music'}. Mood that fits a YouTube video about: ${ctx.data.script?.title || ctx.production.topic || ctx.campaign?.niche || 'storytelling'}. ${ctx.data.script?.style || ''}`.slice(0, 4000);
      const got = await C.elevenMusic(ctx.f, key, { prompt, seconds: Math.min(seconds + 2, 600), out: ctx.file(rel) });
      await ctx.charge((got / 60) * PRICES.elevenMusicPerMinute);
      ctx.data.music = rel;
      await ctx.save();
    }
    return { summary: `Pista instrumental de ${Math.round(await M.duration(ctx.file(rel)))} s` };
  },

  async 'Montaje'(ctx) {
    const scenes = ctx.data.scenes;
    if (!scenes?.length) throw new StepError('No hay escenas para montar.');
    const work = ctx.file('work');
    await mkdir(work, { recursive: true });
    const resolution = ctx.production.settings?.resolution || '1080p';
    const segments = [];
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      sc.seconds = sc.seconds || SCENE_SECONDS;
      const out = path.join(work, `seg_${pad(i)}.mp4`);
      await M.sceneSegment({ clip: sc.clip ? ctx.file(sc.clip) : null, seconds: sc.seconds, out, resolution, clipSeconds: sc.clipSeconds });
      segments.push(out);
    }
    const total = await M.assemble({
      segments, narrations: scenes.map((s) => (s.audio ? ctx.file(s.audio) : null)), durations: scenes.map((s) => s.seconds),
      music: ctx.data.music ? ctx.file(ctx.data.music) : null, out: ctx.file('final.mp4'), workDir: work
    });
    await writeFile(ctx.file('captions.srt'), M.buildSrt(scenes));
    ctx.data.final = { file: 'final.mp4', seconds: Math.round(total * 10) / 10, captions: 'captions.srt' };
    await ctx.save();
    const size = (await stat(ctx.file('final.mp4'))).size;
    return { summary: `Video de ${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, '0')} min · ${(size / 1048576).toFixed(1)} MB` };
  },

  async 'Miniatura'(ctx) {
    const out = ctx.file('thumb.jpg');
    if (ctx.node.tool === 'Gemini Imágenes' || ctx.node.tool === 'OpenAI Imágenes') {
      const key = await ctx.key('google_ai');
      const raw = ctx.file('thumb_raw.png');
      const words = extra(ctx.node, /texto|text/i);
      const v = visualOf(ctx);
      const prompt = `YouTube thumbnail, 16:9, high contrast, one clear focal subject, cinematic lighting. ${TYPE_EN[v.type] || ''} Topic: ${ctx.data.script?.title || ctx.production.topic}. ` +
        `${v.character?.description ? `Featuring the recurring character${v.character.name ? ' ' + v.character.name : ''}: ${v.character.description}. ` : ''}` +
        `${v.style || ctx.data.script?.style || ''} ${words ? `Include the large bold text "${words}".` : 'No text, no letters, no logos.'} ${v.avoid ? 'Avoid: ' + v.avoid + '.' : ''} ${ctx.node.prompt || ''}`.slice(0, 3000);
      await ctx.checkBudget(PRICES.geminiImage);
      const refs = (await ctx.references()).filter((r) => r.kind !== 'Personaje' || v.character?.description || v.character?.name);
      await C.geminiImage(ctx.f, key, { prompt, out: raw, references: refs });
      await ctx.charge(PRICES.geminiImage);
      await M.thumbnail({ input: raw, out });
    } else {
      const src = (await exists(ctx.file('final.mp4'))) ? ctx.file('final.mp4') : ctx.data.scenes?.find((s) => s.clip) && ctx.file(ctx.data.scenes.find((s) => s.clip).clip);
      if (!src) return { skipped: true, summary: 'No hay video del cual tomar la miniatura.' };
      await M.thumbnail({ input: src, out, atSeconds: Math.min(5, (ctx.data.final?.seconds || 10) * 0.3) });
    }
    ctx.data.thumbnail = 'thumb.jpg';
    await ctx.save();
    return { summary: 'Miniatura 1280×720 lista' };
  },

  async 'Metadatos'(ctx) {
    if (ctx.node.tool === 'Manual') return manualSkip('Metadatos');
    let t = 0;
    const marks = (ctx.data.scenes || []).map((s) => { const at = t; t += s.seconds || SCENE_SECONDS; return { at: Math.round(at), text: s.narration.slice(0, 80) }; });
    const r = await llm(ctx, {
      system: 'Eres especialista en YouTube en español. Escribes títulos fieles y atractivos (sin clickbait engañoso) y descripciones útiles.',
      prompt: `${brief(ctx)}\n\nGuion final: ${JSON.stringify(ctx.data.script)}\nMarcas de tiempo por escena (segundos): ${JSON.stringify(marks)}\n\n` +
        'Escribe los metadatos de publicación. La descripción incluye: resumen de 2-3 frases, capítulos con marcas de tiempo (el primero en 0:00, mínimo 3, cada uno de al menos 10 s), y al final la línea «Video producido con apoyo de herramientas de inteligencia artificial.» No uses los signos < ni >.\n' +
        'Devuelve: {"title": "máximo 95 caracteres", "description": "...", "tags": ["etiqueta"], "categoryId": "27"}'
    });
    const clean = (s) => String(s || '').replace(/[<>]/g, '').trim();
    const tags = [];
    let len = 0;
    for (const tag of Array.isArray(r.tags) ? r.tags : []) {
      const x = clean(tag).slice(0, 60);
      if (x && len + x.length + 2 <= 450) { tags.push(x); len += x.length + 2; }
    }
    const meta = {
      title: clean(r.title || ctx.data.script?.title || ctx.production.topic).slice(0, 100),
      description: clean(r.description).slice(0, 4800),
      tags: tags.slice(0, 15),
      categoryId: /^\d{1,2}$/.test(String(r.categoryId)) ? String(r.categoryId) : '27'
    };
    if (!meta.title) throw new StepError('No se generó un título.', { retryable: true });
    ctx.data.meta = meta;
    await ctx.setProduction({ title: meta.title });
    return { summary: `«${meta.title}» · ${meta.tags.length} etiquetas` };
  },

  async 'Control de calidad'(ctx) {
    const problems = [];
    const final = ctx.file('final.mp4');
    if (!(await exists(final))) problems.push('No existe el video final.');
    else {
      const d = await M.duration(final);
      const target = ctx.production.targetSeconds;
      // Con guion propio la duración la marca el texto, no un objetivo.
      if (!ctx.production.settings?.ownScript && (d < target * 0.5 || d > target * 1.7)) problems.push(`Duración fuera de rango: ${Math.round(d)} s para un objetivo de ${target} s.`);
      if (!(await M.hasAudio(final))) problems.push('El video no tiene audio.');
    }
    if (!ctx.data.meta?.title) problems.push('Faltan título y descripción.');
    const missingClips = (ctx.data.scenes || []).filter((s) => !s.clip).length;
    const notes = [];
    if (missingClips) notes.push(`${missingClips} escena(s) con fondo liso por falta de clip.`);
    if (!ctx.data.thumbnail) notes.push('Sin miniatura.');
    if (problems.length) throw new StepError(problems.join(' '));
    ctx.data.qc = { notes };
    return { summary: notes.length ? `Aprobado con notas: ${notes.join(' ')}` : 'Video, audio y metadatos correctos' };
  },

  async 'Publicación'(ctx) {
    if (ctx.node.tool !== 'YouTube API') return { skipped: true, summary: 'Publicación manual: descarga el video desde Golddigger.' };
    const final = ctx.file('final.mp4');
    if (!(await exists(final))) throw new StepError('No existe el video final para subir.');
    if (ctx.production.youtubeVideoId) return { summary: `Ya estaba subido: ${ctx.production.youtubeVideoId}` };
    const { tokens, client, save } = await ctx.youtube();
    const { tokens: t2, rotated } = await yt.ensureAccess(ctx.f, client, tokens);
    if (rotated) await save(t2);
    const meta = ctx.data.meta || { title: ctx.production.title || ctx.production.topic || 'Video', description: '', tags: [], categoryId: '27' };
    const buf = await readFile(final);
    const video = await yt.uploadVideo(ctx.f, t2.accessToken, {
      file: buf, size: buf.length,
      metadata: {
        snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: meta.categoryId, defaultLanguage: 'es', defaultAudioLanguage: 'es' },
        status: { privacyStatus: 'private', selfDeclaredMadeForKids: false, containsSyntheticMedia: true, embeddable: true }
      }
    });
    await ctx.setProduction({ youtubeVideoId: video.id });
    const notes = [];
    if (ctx.data.thumbnail && await exists(ctx.file(ctx.data.thumbnail))) {
      try { await yt.setThumbnail(ctx.f, t2.accessToken, { videoId: video.id, image: await readFile(ctx.file(ctx.data.thumbnail)) }); }
      catch (e) { notes.push(`Miniatura no aplicada (${e.message}). Los canales deben estar verificados para miniaturas personalizadas.`); }
    }
    if (await exists(ctx.file('captions.srt'))) {
      try { await yt.insertCaptions(ctx.f, t2.accessToken, { videoId: video.id, srt: await readFile(ctx.file('captions.srt'), 'utf8') }); }
      catch (e) { notes.push(`Subtítulos no aplicados (${e.message}).`); }
    }
    ctx.data.youtube = { videoId: video.id, url: `https://youtu.be/${video.id}`, privacy: 'private', notes };
    await ctx.save();
    return { summary: `Subido en privado: https://youtu.be/${video.id}${notes.length ? ' · ' + notes.join(' ') : ''}` };
  },

  async 'Medición'() {
    return { skipped: true, summary: 'Se medirá cuando el video esté publicado (siguiente etapa).' };
  },

  async 'Personalizado'(ctx) {
    if (!['Claude', 'OpenAI'].includes(ctx.node.tool)) return manualSkip(ctx.node.name);
    const r = await llm(ctx, {
      system: 'Eres parte del equipo de producción de un canal de YouTube en español.',
      prompt: `${brief(ctx)}\n\nContexto de la pieza: ${JSON.stringify({ topic: ctx.production.topic, script: ctx.data.script?.title })}\nResultado esperado: ${ctx.node.output}\n\nDevuelve: {"result": "..."}`
    });
    ctx.data.custom = { ...(ctx.data.custom || {}), [ctx.node.id]: r.result };
    return { summary: String(r.result || '').slice(0, 140) };
  }
};

// ── Escenas ────────────────────────────────────────────────────────────────────
/** Prompt de una escena: tipo de visuales + descripción + personaje + estilo + lo que hay que evitar. */
export function scenePrompt(ctx, sc) {
  const v = visualOf(ctx);
  const parts = [];
  const type = TYPE_EN[v.type];
  if (type) parts.push(`${type}.`);
  parts.push(sc.visual.replace(/\.?$/, '.'));
  if (sc.character && (v.character?.description || v.character?.name)) parts.push(`The recurring character${v.character.name ? ` ${v.character.name}` : ''} looks exactly like this: ${v.character.description}.`);
  const style = v.style || ctx.data.script?.style;
  if (style) parts.push(`Visual style: ${style}.`);
  parts.push(`Avoid: on-screen text, subtitles, logos${v.avoid ? ', ' + v.avoid : ''}.`);
  return parts.join(' ');
}

/** Índices de escenas para Veo: el gancho (2 primeras) y luego las que tienen al personaje, hasta el tope del modo. */
export function pickVeoScenes(scenes, mode) {
  const n = scenes.length;
  const cap = veoCap(n, mode);
  if (cap >= n) return scenes.map((_, i) => i);
  const picks = [];
  const add = (i) => { if (picks.length < cap && i >= 0 && i < n && !picks.includes(i)) picks.push(i); };
  add(0); add(1);
  scenes.forEach((sc, i) => { if (sc.character) add(i); });
  // Lo que quede del tope se reparte a lo largo del video para que no todo el movimiento esté al inicio.
  for (let k = cap; k >= 1; k--) add(Math.round((k * (n - 1)) / cap));
  for (let i = 0; i < n; i++) add(i);
  return picks.sort((a, b) => a - b);
}

async function veoScenes(ctx, scenes, only = null) {
  const key = await ctx.key('google_ai');
  const settings = ctx.production.settings || {};
  const model = await C.veoModel(ctx.f, key, settings.veoModel || 'fast');
  const resolution = settings.resolution === '720p' ? '720p' : '1080p';
  const perScene = SCENE_SECONDS * veoRate({ ...settings, resolution });
  const pollMs = ctx.pollMs ?? 10000;
  // Imágenes de referencia (máximo 3; solo Veo 3.1 y Fast): estilo y escenario en todas las escenas, personaje cuando aparece.
  const refs = /lite/.test(model) ? [] : await ctx.references();
  const refsFor = (sc) => refs.filter((r) => r.kind !== 'Personaje' || sc.character).slice(0, 3);

  async function one(i) {
    const sc = scenes[i];
    const rel = `scenes/scene_${pad(i)}.mp4`;
    if (sc.clip === rel && await exists(ctx.file(rel))) return;
    let tries = sc.veoTries || 0;
    for (;;) {
      await ctx.assertActive?.();
      if (!sc.veoOp) {
        if (tries >= 2) throw new StepError(`Veo no pudo generar la escena ${i + 1}.`);
        await ctx.checkBudget(perScene);
        const safe = tries > 0 ? ' Family-friendly, no close-up faces, no violence.' : '';
        sc.veoOp = await C.veoStart(ctx.f, key, { model, resolution, prompt: scenePrompt(ctx, sc) + safe, references: tries > 0 ? [] : refsFor(sc) });
        sc.veoTries = ++tries;
        await ctx.charge(perScene);
        await ctx.save();
      }
      const started = Date.now();
      try {
        for (;;) {
          const r = await C.veoPoll(ctx.f, key, sc.veoOp);
          if (r.done) {
            await C.veoDownload(ctx.f, key, r.uri, ctx.file(rel));
            sc.clip = rel;
            sc.clipSeconds = await M.duration(ctx.file(rel));
            delete sc.veoOp;
            await ctx.save();
            return;
          }
          if (Date.now() - started > 15 * 60 * 1000) throw new C.ProviderError('Veo tardó más de 15 minutos en una escena.', { retryable: true });
          await wait(pollMs);
          await ctx.assertActive?.();
        }
      } catch (err) {
        if (err instanceof StepError) throw err; // cancelada: se conserva la operación para retomarla si se reintenta
        delete sc.veoOp;
        await ctx.save();
        if (!(err.status === 'filtered' || err.retryable)) throw err;
      }
    }
  }

  // Dos escenas a la vez: más rápido sin chocar con los límites de Veo.
  const queue = only || scenes.map((_, i) => i);
  let next = 0;
  const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
    while (next < queue.length) { const i = queue[next++]; await one(i); }
  });
  await Promise.all(workers);
  const usedRefs = refs.length ? ` · ${refs.length} referencia(s) visual(es)` : (/lite/.test(model) && (await ctx.references()).length ? ' · Veo Lite no admite referencias' : '');
  return { summary: `${queue.length} escenas generadas con ${model.replace('models/', '')} (${resolution})${usedRefs}`, refsNote: usedRefs };
}

async function stockScenes(ctx, scenes) {
  let provider = null, key = null;
  for (const p of ['pixabay', 'pexels']) {
    try { key = await ctx.key(p); provider = p; break; } catch { /* siguiente */ }
  }
  if (!provider) throw new StepError('Conecta Pixabay o Pexels en Conexiones para usar la biblioteca de clips.');
  let found = 0;
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const rel = `scenes/scene_${pad(i)}.mp4`;
    if (!(sc.clip === rel && await exists(ctx.file(rel)))) {
      const query = sc.keywords || sc.visual.split(/[,.]/)[0];
      if (await C.stockClip(ctx.f, { provider, key, query, out: ctx.file(rel), minSeconds: Math.min(8, sc.seconds || 5) })) {
        sc.clip = rel;
        sc.clipSeconds = await M.duration(ctx.file(rel));
      }
      await ctx.save();
    }
    if (sc.clip) found++;
  }
  return { summary: `${found} de ${scenes.length} escenas con clips de ${provider === 'pixabay' ? 'Pixabay' : 'Pexels'}` };
}

async function imageScenes(ctx, scenes, only = null) {
  const key = await ctx.key('google_ai');
  const refs = await ctx.references();
  for (const i of only || scenes.map((_, k) => k)) {
    const sc = scenes[i];
    const rel = `scenes/scene_${pad(i)}.mp4`;
    if (sc.clip === rel && await exists(ctx.file(rel))) continue;
    await ctx.checkBudget(PRICES.geminiImage);
    const img = ctx.file(`scenes/scene_${pad(i)}.png`);
    await C.geminiImage(ctx.f, key, { prompt: `${scenePrompt(ctx, sc)} 16:9 frame.`, out: img, references: refs.filter((r) => r.kind !== 'Personaje' || sc.character) });
    await ctx.charge(PRICES.geminiImage);
    await M.imageToClip({ image: img, seconds: sc.seconds || SCENE_SECONDS, out: ctx.file(rel), resolution: ctx.production.settings?.resolution });
    sc.clip = rel;
    sc.clipSeconds = sc.seconds || SCENE_SECONDS;
    await ctx.save();
  }
  return { summary: `${scenes.length} escenas con imágenes de Gemini animadas${refs.length ? ` · ${refs.length} referencia(s)` : ''}` };
}
