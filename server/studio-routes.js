import { mkdir, writeFile, readFile, stat, rm, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import * as C from './engine/clients.js';
import * as M from './engine/media.js';
import * as yt from './youtube.js';
import { tokenCost, PRICES } from './engine/pricing.js';
import { parseOwnScript } from './engine/script.js';
import { overlap, MAX_OVERLAP } from './engine/steps.js';

/**
 * Estudio: el método del video de referencia, paso a paso y sin salir de Golddigger.
 *   1 Referencia (link + transcripción) → 2 Guion nuevo (Claude) → 3 Prompts de imágenes (Claude)
 *   → 4 Imágenes (Google Flow con la extensión, o Gemini) con personaje de referencia
 *   → 5 Voz (ElevenLabs, de corrido) → 6 Video (imágenes + voz a 1080p) → 7 YouTube.
 */
export const STUDIO_STYLES = [
  'Caricatura 3D estilo Pixar', 'Caricatura 2D colorida', 'Anime', 'Realista cinematográfico', 'Documental histórico', 'Acuarela', 'Personalizado'
];
const STYLE_EN = {
  'Caricatura 3D estilo Pixar': '3D animated cartoon, Pixar-like style, soft lighting, vibrant colors',
  'Caricatura 2D colorida': 'colorful 2D cartoon illustration, clean lines, flat shading',
  'Anime': 'anime style illustration, detailed backgrounds',
  'Realista cinematográfico': 'photorealistic cinematic still, dramatic lighting, shallow depth of field',
  'Documental histórico': 'historical documentary photograph style, natural light, film grain',
  'Acuarela': 'watercolor painting illustration, soft textures'
};
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const sniff = (b) => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : null);
const FILES = /^(character\.(png|jpg|webp)|style\.(png|jpg|webp)|images\/scene_\d{2}\.(png|jpg|webp)|voice\.mp3|video\.mp4|thumb\.jpg|captions\.srt|clips\/clip_\d{1,2}\.(mp4|jpg))$/;
const pad = (n) => String(n).padStart(2, '0');

export function registerStudioRoutes(route, { store, vault, fetchImpl, dataDir, HttpError, readJson, log = console }) {
  const f = fetchImpl;
  const intId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No encontrado.'); return n; };
  const dirOf = (id) => path.join(dataDir, 'studio', String(id));
  const fileOf = (id, rel) => path.join(dirOf(id), rel);
  const exists = async (p) => stat(p).then(() => true, () => false);

  async function projectOf(ws, id) {
    const p = await store.getProject(ws, intId(id));
    if (!p) throw new HttpError(404, 'Video no encontrado.');
    return p;
  }
  async function key(ws, provider, label) {
    const it = await store.getIntegration(ws, provider);
    if (!it?.secretEnc || !vault) throw new HttpError(409, `Conecta ${label} en Conexiones.`);
    return vault.decrypt(it.secretEnc);
  }
  /**
   * Etiqueta de YouTube «contenido alterado o sintético». YouTube la exige cuando lo generado parece real (foto, documental);
   * no hace falta en caricatura, anime o acuarela. Por defecto se decide por el estilo; el equipo puede cambiarla en el paso 7.
   */
  const realisticLook = (d) => {
    const st = d?.settings?.style;
    if (['Realista cinematográfico', 'Documental histórico'].includes(st)) return true;
    const txt = `${d?.settings?.styleRef?.description || ''} ${st === 'Personalizado' ? d?.settings?.customStyle || '' : ''}`;
    return /photo|realis|cinematic|documentary|film grain|footage|live[- ]action|fotogr|realista|documental/i.test(txt);
  };
  const aiLabelOf = (d) => (typeof d?.settings?.aiLabel === 'boolean' ? d.settings.aiLabel : realisticLook(d));
  async function view(ws, p) {
    const jobs = await store.listFlowJobs(ws, p.id);
    const tokens = await store.listExtensionTokens(ws);
    const seen = tokens.map((t) => t.lastSeen).filter(Boolean).sort().at(-1) || null;
    return { project: { ...p, data: publicData(p.data) }, jobs: jobs.map((j) => ({ id: j.id, scene: j.scene, status: j.status, error: j.error, attempts: j.attempts })), extension: { paired: tokens.length > 0, lastSeen: seen } };
  }
  // «Flow asistido»: la página copia el prompt completo de cada escena (con estilo e indicaciones) y el del personaje.
  const publicData = (d) => ({ ...d, scenes: d.scenes?.map((sc) => ({ ...sc, full: fullPrompt(d, sc), withCharacter: usesCharacter(d, sc) })),
    characterFull: d.character?.needed || d.settings?.character ? characterPrompt(d) : null, aiLabel: aiLabelOf(d), aiLabelAuto: realisticLook(d), reference: d.reference ? { ...d.reference, transcript: d.reference.transcript } : null });

  /** Tarea en segundo plano: el video queda «trabajando» y la pantalla consulta el avance. */
  async function task(ws, p, name, fn) {
    if (p.status === 'working') throw new HttpError(409, `Espera: ${p.task || 'hay una tarea en curso'}.`);
    await store.updateProject(ws, p.id, { status: 'working', task: name, error: null });
    (async () => {
      try {
        await fn();
        await store.updateProject(ws, p.id, { status: 'idle', task: null, error: null });
      } catch (err) {
        log.error?.(`Estudio ${p.id} · ${name}:`, err.message);
        await store.updateProject(ws, p.id, { status: 'error', task: null, error: err.message || 'Error desconocido.' }).catch(() => {});
      }
    })();
    return view(ws, await store.getProject(ws, p.id));
  }
  async function patchData(ws, id, fn, extra = {}) {
    const cur = await store.getProject(ws, id);
    const data = fn(structuredClone(cur.data || {}));
    return store.updateProject(ws, id, { data, ...extra });
  }
  /** Texto con Claude; si Claude no tiene saldo o no está conectado, con Gemini (misma llave de Google AI). */
  async function claude(ws, id, { system, prompt, maxTokens = 8000 }) {
    const sys = `${system}\nResponde únicamente con un objeto JSON válido, sin texto adicional.`;
    const has = async (prov) => Boolean((await store.getIntegration(ws, prov))?.secretEnc);
    let claudeError = null;
    if (await has('anthropic')) {
      try {
        const r = await C.claudeJson(f, await key(ws, 'anthropic', 'Claude'), { system: sys, prompt, maxTokens });
        await store.updateProject(ws, id, { costDelta: tokenCost('anthropic', r.usage) });
        await noteText(ws, id, 'Claude');
        return r.data;
      } catch (err) {
        if (!/credit|saldo|billing|balance|401|403|invalid x-api-key|overloaded/i.test(`${err.message} ${err.status}`)) throw err;
        claudeError = err.message;
      }
    }
    if (!(await has('google_ai'))) throw new HttpError(409, claudeError ? `${claudeError} Recarga saldo en console.anthropic.com o conecta Google AI.` : 'Conecta Claude o Google AI en Conexiones.');
    let r;
    try { r = await C.geminiJson(f, await key(ws, 'google_ai', 'Google AI'), { system: sys, prompt, maxTokens }); }
    catch (err) {
      if (err.retryable) throw new Error('Google Gemini está saturado en este momento (no es falla de Golddigger) y no respondió después de varios intentos. Vuelve a pulsar el botón en unos minutos.' + (claudeError ? ' Con saldo en Claude (console.anthropic.com) no dependerías de Gemini.' : ''));
      throw err;
    }
    await store.updateProject(ws, id, { costDelta: tokenCost('gemini', r.usage) });
    await noteText(ws, id, claudeError ? 'Gemini (Claude sin saldo)' : 'Gemini');
    return r.data;
  }
  const noteText = (ws, id, who) => patchData(ws, id, (d) => { d.textModel = who; return d; });
  /** El personaje solo se adjunta en las escenas donde aparece («the main character»); así no se «disfraza» a otros sujetos. */
  const usesCharacter = (d, sc) => Boolean(d.settings?.character || d.character?.needed) && /main character/i.test(sc?.prompt || '');
  const needsCharacterImage = (d) => Boolean(d.character?.needed && !d.settings?.character);
  const characterPrompt = (d) => [...styleParts(d),
    `Character design: ${d.character?.description || 'the main character of the story'}`, 'full body, standing, front three-quarter view, friendly expression, plain light background, centered, no text, no logos'].filter(Boolean).join('. ');
  /** Imágenes que acompañan a cada generación: estilo (siempre) y personaje (solo donde aparece). Escena 0 = diseño del personaje. */
  async function refsFor(id, d, n) {
    const out = [];
    const add = async (kind, ref) => { try { out.push({ kind, name: `${kind === 'style' ? 'estilo' : 'personaje'}-${id}-${ref.v || 0}.${ref.file.split('.').pop()}`, mime: ref.mime, data: (await readFile(fileOf(id, ref.file))).toString('base64') }); } catch { /* borrada */ } };
    if (d.settings?.styleRef && !d.settings.styleRef.description) await add('style', d.settings.styleRef);
    if (n > 0 && d.settings?.character && usesCharacter(d, d.scenes?.[n - 1])) await add('character', d.settings.character);
    return out;
  }
  const styleOf = (d) => (d.settings?.style === 'Personalizado' ? (d.settings?.customStyle || '') : STYLE_EN[d.settings?.style] || STYLE_EN['Caricatura 3D estilo Pixar']);
  /**
   * Estilo de la imagen. Si hay referencia de estilo, Gemini la describe una vez con palabras y solo se usa ese texto:
   * adjuntar la imagen a cada escena hacía que Flow la copiara. Si no se pudo describir, se adjunta como antes.
   */
  const REF_ONLY = 'Use the attached style reference image ONLY for its art style, color palette, lighting and texture; do not copy its subject, composition, people or objects';
  const styleParts = (d, sc) => {
    const desc = d.settings?.styleRef?.description;
    if (desc) return [`Art style: ${desc}`];
    const base = sc && sc.prompt.toLowerCase().includes(styleOf(d).toLowerCase().slice(0, 18)) ? '' : (sc ? `Art style: ${styleOf(d)}` : styleOf(d));
    return [base, d.settings?.styleRef ? REF_ONLY : ''];
  };
  async function describeStyle(ws, id) {
    const p = await store.getProject(ws, id);
    const ref = p.data?.settings?.styleRef;
    if (!ref || ref.description) return ref?.description || null;
    if (!(await store.getIntegration(ws, 'google_ai'))?.secretEnc) return null;
    const r = await C.geminiJson(f, await key(ws, 'google_ai', 'Google AI'), {
      system: 'Eres experto en estética visual. Describes estilos visuales para generadores de imágenes.\nResponde únicamente con un objeto JSON válido, sin texto adicional.',
      prompt: 'Describe SOLO el estilo visual de esta imagen, en INGLÉS, de 30 a 60 palabras: técnica o medio (foto, 3D, acuarela, anime…), tipo de render, paleta de color, iluminación, textura, grano, contraste y época si se nota. NO describas lo que aparece (personas, objetos, lugar ni composición). Devuelve {"style": "..."}',
      images: [{ mime: ref.mime, data: (await readFile(fileOf(id, ref.file))).toString('base64') }], maxTokens: 1000
    });
    const desc = String(r.data?.style || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (desc.length < 15) return null;
    await store.updateProject(ws, id, { costDelta: tokenCost('gemini', r.usage) });
    await patchData(ws, id, (d) => { if (d.settings?.styleRef?.v === ref.v) d.settings.styleRef.description = desc; return d; });
    return desc;
  }
  const describeStyleSafe = (ws, id) => describeStyle(ws, id).catch((err) => { log.warn?.(`Estudio ${id} · estilo sin describir: ${err.message}`); return null; });
  // La escena va primero (el generador le da más peso a lo primero); el estilo y la referencia solo aportan el «look».
  const fullPrompt = (d, sc) => [sc.prompt, ...styleParts(d, sc), usesCharacter(d, sc) ? 'The main character must look exactly like the character in the reference image.' : '', `Aspect ratio ${d.settings?.aspect || '16:9'}. No text, no letters, no logos, no watermarks.`]
    .filter(Boolean).join('. ').replace(/\.\./g, '.');

  // ── Proyectos ───────────────────────────────────────────────────────────────
  route('GET', '/api/studio/projects', async ({ session }) => ({
    projects: (await store.listProjects(session.workspace.id)).map((p) => ({ id: p.id, title: p.title, status: p.status, task: p.task, error: p.error, channelId: p.channelId, costTotal: p.costTotal, updatedAt: p.updatedAt, step: stepOf(p.data), thumb: p.data?.video?.thumb || p.data?.scenes?.find((x) => x.image)?.image || null })),
    styles: STUDIO_STYLES
  }));

  route('POST', '/api/studio/projects', async ({ req, res, session }) => {
    const body = await readJson(req);
    const ws = session.workspace.id;
    const channelId = Number(body.channelId) || null;
    if (channelId && !(await store.getChannel(ws, channelId))) throw new HttpError(400, 'Canal no encontrado.');
    const p = await store.createProject(ws, { channelId, title: String(body.title || '').trim().slice(0, 120) || 'Video nuevo', createdBy: session.user.id,
      data: { settings: { style: STUDIO_STYLES[0], aspect: '16:9', minutes: 3, imageEngine: 'manual' } } });
    res.statusCode = 201;
    return view(ws, p);
  });

  route('GET', '/api/studio/projects/:id', async ({ params, session }) => view(session.workspace.id, await projectOf(session.workspace.id, params.id)));

  route('PATCH', '/api/studio/projects/:id', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const b = await readJson(req);
    const patch = {};
    if (typeof b.title === 'string') patch.title = b.title.trim().slice(0, 120) || p.title;
    if (b.channelId !== undefined) patch.channelId = Number(b.channelId) || null;
    const data = structuredClone(p.data || {});
    if (b.settings && typeof b.settings === 'object') {
      const s = data.settings || {};
      if (STUDIO_STYLES.includes(b.settings.style)) s.style = b.settings.style;
      if (typeof b.settings.customStyle === 'string') s.customStyle = b.settings.customStyle.slice(0, 500);
      if (['16:9', '9:16'].includes(b.settings.aspect)) s.aspect = b.settings.aspect;
      if ([1, 2, 3, 4, 5, 6, 8, 10].includes(Number(b.settings.minutes))) s.minutes = Number(b.settings.minutes);
      if (['flow', 'gemini', 'manual'].includes(b.settings.imageEngine)) s.imageEngine = b.settings.imageEngine;
      if (typeof b.settings.voiceId === 'string' && /^[\w-]{5,40}$/.test(b.settings.voiceId)) s.voiceId = b.settings.voiceId;
      if (typeof b.settings.music === 'boolean') s.music = b.settings.music;
      data.settings = s;
    }
    if (b.reference && typeof b.reference === 'object') {
      const url = String(b.reference.url || '').trim().slice(0, 300);
      if (url && !/^https:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|tiktok\.com)\//i.test(url)) throw new HttpError(400, 'El enlace debe ser de YouTube o TikTok.', { field: 'url' });
      data.reference = { url, transcript: String(b.reference.transcript || '').slice(0, 40000), notes: String(b.reference.notes || '').slice(0, 1000) };
    }
    if (b.script && typeof b.script === 'object') data.script = { ...(data.script || {}), title: String(b.script.title || '').slice(0, 120), text: String(b.script.text || '').slice(0, 30000), edited: true };
    if (Array.isArray(b.prompts) && data.scenes) b.prompts.forEach((pr, i) => { if (data.scenes[i] && typeof pr === 'string') data.scenes[i].prompt = pr.slice(0, 1500); });
    patch.data = data;
    return view(ws, await store.updateProject(ws, p.id, patch));
  });

  route('DELETE', '/api/studio/projects/:id', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    await store.deleteProject(ws, p.id);
    await rm(dirOf(p.id), { recursive: true, force: true });
    return { ok: true };
  });

  route('POST', '/api/studio/projects/:id/cancel', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    await store.cancelFlowJobs(ws, p.id);
    return view(ws, await store.updateProject(ws, p.id, { status: 'idle', task: null }));
  });

  // ── Personaje de referencia ─────────────────────────────────────────────────
  /** Guarda una imagen de referencia: «style» (estilo visual del video) o «character» (personaje). */
  async function saveRef(ws, id, kind, buf, extra = {}) {
    const mime = sniff(buf);
    if (!mime) throw new HttpError(400, 'Sube una imagen PNG, JPG o WEBP.');
    if (buf.length > 8 * 1024 * 1024) throw new HttpError(400, 'La imagen pesa más de 8 MB.');
    await mkdir(dirOf(id), { recursive: true });
    const base = kind === 'style' ? 'style' : 'character';
    for (const e of Object.values(IMG_EXT)) await rm(fileOf(id, `${base}.${e}`), { force: true });
    const rel = `${base}.${IMG_EXT[mime]}`;
    await writeFile(fileOf(id, rel), buf);
    return patchData(ws, id, (d) => {
      d.settings = { ...(d.settings || {}), [kind === 'style' ? 'styleRef' : 'character']: { file: rel, mime, v: Date.now(), ...extra } };
      if (kind === 'character') delete d.video;
      return d;
    });
  }
  for (const kind of ['character', 'style']) {
    route('POST', `/api/studio/projects/:id/${kind}`, async ({ req, params, session }) => {
      const ws = session.workspace.id;
      const p = await projectOf(ws, params.id);
      const body = await readJson(req, { max: 12 * 1024 * 1024 });
      if (body.remove) return view(ws, await patchData(ws, p.id, (d) => { delete d.settings[kind === 'style' ? 'styleRef' : 'character']; return d; }));
      const buf = Buffer.from(String(body.data || '').replace(/^data:[^,]+,/, ''), 'base64');
      const saved = await saveRef(ws, p.id, kind, buf, kind === 'character' ? { name: String(body.name || p.data?.character?.name || '').slice(0, 60), source: 'manual' } : {});
      if (kind === 'style') describeStyleSafe(ws, p.id); // en segundo plano: se convierte en texto para no copiar la imagen
      return view(ws, saved);
    });
  }
  // Datos del personaje automático (nombre y descripción) editables por el equipo.
  route('PUT', '/api/studio/projects/:id/character-info', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const b = await readJson(req);
    return view(ws, await patchData(ws, p.id, (d) => {
      const prev = d.character || {};
      const description = String(b.description ?? prev.description ?? '').slice(0, 800);
      d.character = { needed: b.needed !== undefined ? Boolean(b.needed) : prev.needed !== false && Boolean(description), name: String(b.name ?? prev.name ?? '').slice(0, 60), description };
      // Si cambió la descripción, el personaje automático se vuelve a diseñar.
      if (description !== prev.description && d.settings?.character?.source === 'auto') delete d.settings.character;
      return d;
    }));
  });

  // ── 2. Guion nuevo a partir de la referencia ────────────────────────────────
  route('POST', '/api/studio/projects/:id/script', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const ref = p.data?.reference;
    if (!ref?.transcript || ref.transcript.split(/\s+/).length < 40) throw new HttpError(400, 'Pega la transcripción del video de referencia (paso 1).');
    const minutes = p.data?.settings?.minutes || 3;
    return task(ws, p, 'Escribiendo el guion nuevo', async () => {
      let feedback = '';
      for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await claude(ws, p.id, {
          maxTokens: 10000,
          system: 'Eres guionista de videos de YouTube en español neutro de México. Te pasan la transcripción de un video que funcionó y escribes un guion NUEVO basado en ese: mismo tema y misma estructura, con algunos ajustes, información nueva y tus propias palabras.',
          prompt: `Transcripción del video de referencia${ref.url ? ` (${ref.url})` : ''}:\n<<<\n${ref.transcript.slice(0, 30000)}\n>>>\n` +
            (ref.notes ? `\nIndicaciones del equipo: ${ref.notes}\n` : '') +
            `\nEscribe el guion nuevo para narrar en voz en off, de unas ${minutes * 150} palabras (${minutes} min).\n` +
            '- Mismo tema, mismo tipo de gancho y mismo orden de ideas, pero mejorado.\n- Agrega al menos 3 datos que la referencia no menciona (verificables).\n' +
            '- No copies frases de la transcripción ni menciones al otro canal.\n- Solo el texto que dice la voz: sin acotaciones, sin títulos de escena, sin emojis.\n- Empieza con un gancho fuerte y cierra con una pregunta al público.\n' + feedback +
            '\nDevuelve: {"title": "título atractivo para YouTube (máx. 90 caracteres)", "text": "guion completo en párrafos separados por línea en blanco", "newFacts": ["dato nuevo"]}'
        });
        const text = String(r.text || '').trim();
        if (text.split(/\s+/).length < 60) throw new Error('Claude devolvió un guion muy corto. Intenta de nuevo.');
        const sim = overlap(text, ref.transcript);
        if (sim > MAX_OVERLAP && attempt === 1) { feedback = `\nIMPORTANTE: el intento anterior repitió ${Math.round(sim * 100)} % de frases de la referencia. Reescribe con palabras propias.\n`; continue; }
        if (sim > MAX_OVERLAP) throw new Error(`El guion quedó muy parecido a la referencia (${Math.round(sim * 100)} % de frases iguales). Intenta de nuevo o ajusta las indicaciones.`);
        const title = String(r.title || '').trim().slice(0, 120);
        await patchData(ws, p.id, (d) => { d.script = { title, text, newFacts: (r.newFacts || []).slice(0, 10).map(String), similarity: Math.round(sim * 1000) / 10 }; delete d.scenes; delete d.voice; delete d.video; return d; }, title ? { title } : {});
        return;
      }
    });
  });

  // ── 3. Prompts de imágenes (una imagen por fragmento del guion) ─────────────
  route('POST', '/api/studio/projects/:id/prompts', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const script = p.data?.script;
    if (!script?.text) throw new HttpError(400, 'Primero genera o escribe el guion (paso 2).');
    return task(ws, p, 'Escribiendo los prompts de las imágenes', async () => {
      const parts = parseOwnScript(script.text).scenes.map((s) => s.narration);
      if (parts.length < 2) throw new Error('El guion es muy corto para dividirlo en escenas.');
      if (p.data?.settings?.styleRef) await describeStyleSafe(ws, p.id);
      const d0 = (await store.getProject(ws, p.id)).data;
      const manualChar = d0.settings?.character?.source === 'manual';
      const look = d0.settings?.styleRef?.description || styleOf(d0);
      // a) Personaje: una llamada corta con el guion completo.
      await store.updateProject(ws, p.id, { task: 'Decidiendo el personaje' });
      const rc = await claude(ws, p.id, {
        maxTokens: 1500,
        system: 'Eres director de arte. Decides si una historia necesita un personaje recurrente (un narrador, explorador o protagonista que aparezca en varias escenas, como en los canales de caricaturas).',
        prompt: `Estilo visual: ${look}.\nTítulo: ${script.title || ''}\nGuion:\n${script.text.slice(0, 9000)}\n\n` +
          (manualChar ? `El equipo ya subió un personaje principal${d0.character?.name ? ` llamado ${d0.character.name}` : ''}: needed=true.\n` : '') +
          'Si un personaje recurrente hace la historia más atractiva y coherente: needed=true, un nombre corto en español y su descripción visual en INGLÉS (edad, complexión, cara, pelo, ropa, colores, accesorios), coherente con el estilo. Si funciona mejor sin personaje (solo animales, lugares, hechos u objetos): needed=false.\n' +
          'Devuelve: {"character": {"needed": true, "name": "...", "description": "..."}}'
      });
      const ch = rc.character && typeof rc.character === 'object' ? rc.character : {};
      const character = { needed: manualChar || (ch.needed === true && Boolean(String(ch.description || '').trim())), name: String(ch.name || d0.character?.name || '').slice(0, 60), description: String(ch.description || '').slice(0, 800) };
      // b) Prompts en tandas de 15 escenas: peticiones chicas fallan mucho menos cuando la IA está saturada.
      const BATCH = 15;
      const prompts = [];
      const batches = Math.ceil(parts.length / BATCH);
      for (let b = 0; b < batches; b++) {
        const from = b * BATCH, chunk = parts.slice(from, from + BATCH);
        await store.updateProject(ws, p.id, { task: `Escribiendo los prompts (${b + 1} de ${batches})` });
        let got = null;
        for (let tryN = 0; tryN < 3 && !got; tryN++) {
          const r = await claude(ws, p.id, {
            maxTokens: 6000,
            system: 'Eres director de arte. Escribes el prompt de UNA imagen por cada fragmento de un guion, para un generador de imágenes (Nano Banana / Gemini).',
            prompt: `Estilo visual de todo el video: ${look}.\nTítulo: ${script.title || ''}\n` +
              (character.needed ? `La historia tiene un personaje recurrente${character.name ? ` (${character.name})` : ''}; cuando aparezca escribe literalmente "the main character" (sin describir su físico).\n` : 'No hay personaje recurrente.\n') +
              (prompts.length ? `Prompt de la escena anterior (no repitas su plano ni su sujeto): ${prompts.at(-1)}\n` : '') +
              `\nFragmentos ${from + 1} a ${from + chunk.length} (${chunk.length}):\n${chunk.map((t, i) => `${from + i + 1}. ${t}`).join('\n')}\n\n` +
              `Para CADA fragmento, en el mismo orden y exactamente ${chunk.length}, un prompt en INGLÉS de 25 a 60 palabras: sujeto, acción, entorno, encuadre e iluminación. Que cada imagen se vea claramente distinta a la anterior: cambia el sujeto, el lugar, el plano (gran plano general, plano medio, primer plano, detalle, vista aérea, contrapicado, por encima del hombro…), la hora del día y la paleta de color. Empieza directamente por el sujeto (nunca con «photograph of», «illustration of» ni con el estilo). No pongas el estilo en cada prompt. Sin texto en la imagen.\n` +
              'Devuelve: {"prompts": ["..."]}'
          });
          const list = Array.isArray(r.prompts) ? r.prompts.map((x) => String(x || '').trim()) : [];
          if (list.length === chunk.length && list.every(Boolean)) got = list;
        }
        if (!got) throw new Error(`La IA no devolvió bien los prompts de las escenas ${from + 1} a ${from + chunk.length}. Intenta de nuevo.`);
        prompts.push(...got);
      }
      await store.cancelFlowJobs(ws, p.id);
      await patchData(ws, p.id, (d) => {
        d.scenes = parts.map((text, i) => ({ n: i + 1, text, prompt: prompts[i], image: null }));
        d.character = character;
        if (d.settings?.character?.source === 'auto' || (!character.needed && !manualChar)) delete d.settings.character; // se diseña de nuevo para esta historia
        delete d.voice; delete d.video;
        return d;
      });
    });
  });

  // ── 4. Imágenes ─────────────────────────────────────────────────────────────
  route('POST', '/api/studio/projects/:id/images', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const b = await readJson(req);
    const scenes = p.data?.scenes || [];
    if (!scenes.length) throw new HttpError(400, 'Primero genera los prompts (paso 3).');
    if (p.data?.settings?.styleRef && !p.data.settings.styleRef.description && await describeStyleSafe(ws, p.id)) p.data = (await store.getProject(ws, p.id)).data;
    const only = Array.isArray(b.scenes) ? b.scenes.map(Number).filter((n) => scenes[n - 1]) : null;
    const targets = (only || scenes.map((s) => s.n)).filter((n) => b.all || only || !scenes[n - 1].image);
    if (b.redoCharacter) {
      if (!p.data?.character?.needed && !p.data?.settings?.character) throw new HttpError(400, 'Este video no tiene personaje.');
      await patchData(ws, p.id, (d) => { if (d.settings?.character) delete d.settings.character; d.character = { ...(d.character || {}), needed: true }; return d; });
      p.data = (await store.getProject(ws, p.id)).data;
    }
    if (!targets.length && !b.redoCharacter) throw new HttpError(400, 'Todas las escenas ya tienen imagen. Elige «Rehacer» en la que quieras cambiar.');
    const engine = b.engine === 'gemini' ? 'gemini' : (p.data?.settings?.imageEngine || 'flow');
    if (engine === 'manual') throw new HttpError(400, 'En «Flow asistido» las imágenes las generas tú en Flow: copia el prompt de la escena y pega aquí la imagen (Cmd+V). Para que se generen solas, elige Gemini API en Ajustes.');
    const needChar = needsCharacterImage(p.data) || b.redoCharacter === true;
    if (engine === 'flow') {
      if (!(await store.listExtensionTokens(ws)).length) throw new HttpError(409, 'Conecta la extensión de Chrome (botón «Extensión de Flow») para generar en Google Flow.');
      // El personaje (escena 0) va primero: las escenas donde aparece esperan a que exista su imagen.
      const items = [...(needChar ? [{ scene: 0, prompt: characterPrompt(p.data) }] : []), ...targets.map((n) => ({ scene: n, prompt: fullPrompt(p.data, scenes[n - 1]) }))];
      await store.queueFlowJobs(ws, p.id, items);
      return view(ws, await store.getProject(ws, p.id));
    }
    const gkey = await key(ws, 'google_ai', 'Google AI (Gemini)');
    return task(ws, p, `Generando ${targets.length} imágenes con Gemini`, async () => {
      await mkdir(path.join(dirOf(p.id), 'images'), { recursive: true });
      let d = (await store.getProject(ws, p.id)).data;
      if (needChar) {
        const raw = fileOf(p.id, 'character_raw.png');
        await C.geminiImage(f, gkey, { prompt: characterPrompt(d), out: raw, references: await refsFor(p.id, d, 0), aspectRatio: '1:1' });
        await store.updateProject(ws, p.id, { costDelta: PRICES.geminiImage });
        await saveRef(ws, p.id, 'character', await readFile(raw), { name: d.character?.name || '', source: 'auto' });
        await rm(raw, { force: true });
        d = (await store.getProject(ws, p.id)).data;
      }
      for (const n of targets) {
        const raw = fileOf(p.id, `images/scene_${pad(n)}.png`);
        await C.geminiImage(f, gkey, { prompt: fullPrompt(d, d.scenes[n - 1]), out: raw, references: await refsFor(p.id, d, n), aspectRatio: d.settings?.aspect || '16:9' });
        await store.updateProject(ws, p.id, { costDelta: PRICES.geminiImage });
        await saveSceneImage(ws, p.id, n, await readFile(raw), 'gemini');
      }
    });
  });

  async function saveSceneImage(ws, id, n, buf, source) {
    if (n === 0) { const pr = await store.getProject(ws, id); return saveRef(ws, id, 'character', buf, { name: pr.data?.character?.name || '', source: 'auto' }); }
    const mime = sniff(buf);
    if (!mime) throw new HttpError(400, 'La imagen no es PNG, JPG ni WEBP.');
    await mkdir(path.join(dirOf(id), 'images'), { recursive: true });
    for (const e of Object.values(IMG_EXT)) if (e !== IMG_EXT[mime]) await rm(fileOf(id, `images/scene_${pad(n)}.${e}`), { force: true });
    const rel = `images/scene_${pad(n)}.${IMG_EXT[mime]}`;
    await writeFile(fileOf(id, rel), buf);
    return patchData(ws, id, (d) => { if (d.scenes?.[n - 1]) { d.scenes[n - 1].image = rel; d.scenes[n - 1].source = source; d.scenes[n - 1].v = Date.now(); } delete d.video; return d; });
  }

  route('POST', '/api/studio/projects/:id/images/:n/upload', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const n = intId(params.n);
    if (!p.data?.scenes?.[n - 1]) throw new HttpError(404, 'Escena no encontrada.');
    const body = await readJson(req, { max: 12 * 1024 * 1024 });
    const buf = Buffer.from(String(body.data || '').replace(/^data:[^,]+,/, ''), 'base64');
    if (buf.length > 8 * 1024 * 1024) throw new HttpError(400, 'La imagen pesa más de 8 MB.');
    return view(ws, await saveSceneImage(ws, p.id, n, buf, 'manual'));
  });

  // ── 5. Voz (ElevenLabs, de corrido) ─────────────────────────────────────────
  route('GET', '/api/studio/voices', async ({ session }) => {
    const k = await key(session.workspace.id, 'elevenlabs', 'ElevenLabs');
    const res = await f('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': k }, signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, `ElevenLabs: ${body.detail?.message || body.detail?.status || res.status}. Si tu llave tiene permisos limitados, activa «Voices: lectura».`);
    return { voices: (body.voices || []).map((v) => ({ id: v.voice_id, name: v.name, category: v.category, labels: v.labels || {}, preview: v.preview_url || null })).slice(0, 200), defaultVoice: C.DEFAULT_VOICE };
  });

  route('POST', '/api/studio/projects/:id/voice', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const scenes = p.data?.scenes || [];
    if (!scenes.length) throw new HttpError(400, 'Primero genera los prompts (paso 3): la voz se reparte entre esas escenas.');
    const k = await key(ws, 'elevenlabs', 'ElevenLabs');
    return task(ws, p, 'Narrando con ElevenLabs', async () => {
      const voiceId = p.data?.settings?.voiceId || C.DEFAULT_VOICE;
      const dir = dirOf(p.id);
      await mkdir(path.join(dir, 'tmp'), { recursive: true });
      // Bloques de hasta ~4,500 caracteres (límite cómodo por llamada), con contexto para que la entonación siga.
      const groups = [];
      let cur = [];
      scenes.forEach((s, i) => { const len = cur.reduce((a, k2) => a + scenes[k2].text.length + 1, 0); if (cur.length && len + s.text.length > 4500) { groups.push(cur); cur = []; } cur.push(i); });
      if (cur.length) groups.push(cur);
      const takes = [], times = new Array(scenes.length);
      let offset = 0;
      for (let g = 0; g < groups.length; g++) {
        const idx = groups[g];
        const text = idx.map((i) => scenes[i].text).join(' ');
        const out = path.join(dir, 'tmp', `take_${pad(g)}.mp3`);
        const al = await C.elevenSpeechTimed(f, k, { text, voiceId, out,
          previousText: g ? groups[g - 1].map((i) => scenes[i].text).join(' ') : undefined,
          nextText: g < groups.length - 1 ? groups[g + 1].map((i) => scenes[i].text).join(' ') : undefined });
        await store.updateProject(ws, p.id, { costDelta: text.length * PRICES.elevenSpeechPerChar });
        const dur = await M.duration(out);
        let pos = 0;
        const starts = idx.map((i) => { const s = pos; pos += scenes[i].text.length + 1; return s; });
        const at = (c) => Math.min(dur, al.starts[Math.max(0, Math.min(c, al.starts.length - 1))] || 0);
        idx.forEach((i, j) => {
          const a = j === 0 ? 0 : (at(starts[j] - 2) + at(starts[j])) / 2;
          const b = j === idx.length - 1 ? dur : (at(starts[j + 1] - 2) + at(starts[j + 1])) / 2;
          times[i] = { start: offset + a, end: offset + b };
        });
        offset += dur;
        takes.push(out);
      }
      const voice = path.join(dir, 'voice.mp3');
      if (takes.length === 1) await writeFile(voice, await readFile(takes[0]));
      else {
        const list = path.join(dir, 'tmp', 'takes.txt');
        await writeFile(list, takes.map((t) => `file '${t.replace(/'/g, "'\\''")}'`).join('\n'));
        await M.ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c:a', 'libmp3lame', '-b:a', '160k', voice]);
      }
      const total = await M.duration(voice);
      await rm(path.join(dir, 'tmp'), { recursive: true, force: true });
      await patchData(ws, p.id, (d) => { d.voice = { file: 'voice.mp3', seconds: Math.round(total * 10) / 10, voiceId, v: Date.now() }; d.scenes.forEach((s, i) => { s.start = Math.round(times[i].start * 1000) / 1000; s.seconds = Math.round((times[i].end - times[i].start) * 1000) / 1000; }); delete d.video; return d; });
    });
  });

  // ── 6. Video: cada imagen dura lo que su parte de la voz, con movimiento suave ──
  route('POST', '/api/studio/projects/:id/render', async ({ params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const d = p.data || {};
    const missing = (d.scenes || []).filter((s) => !s.image).map((s) => s.n);
    if (!d.scenes?.length) throw new HttpError(400, 'Faltan las escenas (paso 3).');
    if (missing.length) throw new HttpError(400, `Faltan imágenes en las escenas ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''} (paso 4).`);
    if (!d.voice?.file) throw new HttpError(400, 'Falta la voz (paso 5).');
    return task(ws, p, 'Armando el video', async () => {
      const dir = dirOf(p.id);
      const work = path.join(dir, 'render');
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      const resolution = d.settings?.aspect === '9:16' ? '1080x1920' : '1080p';
      const segs = [];
      for (const s of d.scenes) {
        const out = path.join(work, `seg_${pad(s.n)}.mp4`);
        await M.imageToClip({ image: fileOf(p.id, s.image), seconds: Math.max(1, s.seconds || 4), out, resolution, variant: s.n });
        segs.push(out);
      }
      const total = await M.duration(fileOf(p.id, 'voice.mp3'));
      let music = null;
      const kept = fileOf(p.id, 'music.mp3');
      // La música se genera una sola vez por video (si cambia la voz se vuelve a generar) para no gastar créditos en cada armado.
      if (d.settings?.music && d.music?.voiceV === d.voice.v && await exists(kept)) music = kept;
      else if (d.settings?.music) {
        try {
          const k = await key(ws, 'elevenlabs', 'ElevenLabs');
          music = kept;
          await C.elevenMusic(f, k, { prompt: `Soft instrumental background music for a YouTube video titled "${d.script?.title || p.title}". No vocals.`, seconds: Math.min(total + 2, 600), out: music });
          await store.updateProject(ws, p.id, { costDelta: (total / 60) * PRICES.elevenMusicPerMinute });
          await patchData(ws, p.id, (x) => { x.music = { voiceV: d.voice.v }; return x; });
        } catch (err) { music = null; log.error?.('Música:', err.message); }
      }
      await M.assemble({ segments: segs, narrations: [fileOf(p.id, 'voice.mp3')], durations: [d.scenes.reduce((a, s) => a + Math.max(1, s.seconds || 4), 0)], music, out: fileOf(p.id, 'video.mp4'), workDir: work });
      await M.thumbnail({ input: fileOf(p.id, d.scenes[0].image), out: fileOf(p.id, 'thumb.jpg') });
      await writeFile(fileOf(p.id, 'captions.srt'), M.buildSrt(d.scenes.map((s) => ({ narration: s.text, seconds: s.seconds || 4 }))));
      await rm(work, { recursive: true, force: true });
      const secs = await M.duration(fileOf(p.id, 'video.mp4'));
      await patchData(ws, p.id, (x) => { x.video = { file: 'video.mp4', thumb: 'thumb.jpg', captions: 'captions.srt', seconds: Math.round(secs * 10) / 10, v: Date.now() }; delete x.clips; return x; });
    });
  });

  // ── 6b. Clips verticales (Shorts) con los mejores momentos del video ────────
  /** Inicio y duración de cada escena dentro de video.mp4 (igual que al montarlo). */
  const sceneTimes = (scenes) => { let t = 0; return scenes.map((s) => { const sec = Math.max(1, s.seconds || 4); const r = { n: s.n, text: s.text, start: t, seconds: sec }; t += sec; return r; }); };
  /** Ajusta un tramo de escenas a 15–60 s (lo ideal para Shorts). */
  function fitClip(times, from, to) {
    from = Math.max(1, Math.min(from, times.length)); to = Math.max(from, Math.min(to, times.length));
    const len = () => times[to - 1].start + times[to - 1].seconds - times[from - 1].start;
    while (len() > 60 && to > from) to--;
    while (len() < 15 && to < times.length) to++;
    while (len() < 15 && from > 1) from--;
    return { from, to, start: times[from - 1].start, end: times[to - 1].start + times[to - 1].seconds };
  }
  route('POST', '/api/studio/projects/:id/clips', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    if (!p.data?.video?.file) throw new HttpError(400, 'Primero arma el video (paso 6).');
    const b = await readJson(req).catch(() => ({}));
    const want = [1, 2, 3].includes(Number(b.count)) ? Number(b.count) : 0; // 0 = que la IA decida
    return task(ws, p, 'Creando clips verticales', async () => {
      const d = (await store.getProject(ws, p.id)).data;
      const times = sceneTimes(d.scenes || []);
      const total = times.length ? times.at(-1).start + times.at(-1).seconds : 0;
      if (total < 8) throw new Error('El video es muy corto para sacar clips.');
      const r = await claude(ws, p.id, {
        maxTokens: 3000,
        system: 'Eres editor de YouTube Shorts y TikTok en español. Eliges los momentos de un video largo que funcionan solos como clip vertical: empiezan con un gancho fuerte, se entienden sin el resto del video y terminan en un punto natural o con intriga.',
        prompt: `Título del video: ${d.script?.title || p.title}\nEscenas (número · segundos · narración):\n${times.map((t) => `${t.n} · ${t.start.toFixed(1)}–${(t.start + t.seconds).toFixed(1)} s · ${t.text}`).join('\n')}\n\n` +
          `Elige ${want ? `exactamente ${want}` : 'de 1 a 3 (solo los que valgan la pena; mejor pocos y buenos)'} clips. Cada clip es un tramo de escenas SEGUIDAS de 20 a 60 segundos; que la primera escena del tramo enganche desde la primera frase (un dato sorprendente, una pregunta o una promesa). No repitas tramos.\n` +
          'Para cada uno: "from" y "to" (números de escena), "hook": texto en pantalla de 3 a 8 palabras en español que provoque quedarse (sin emojis), "title": título para Shorts de máximo 70 caracteres, "why": por qué funciona (una frase).\n' +
          'Devuelve: {"clips": [{"from": 1, "to": 4, "hook": "...", "title": "...", "why": "..."}]}'
      });
      let picks = (Array.isArray(r.clips) ? r.clips : []).map((c) => ({ ...fitClip(times, Number(c.from) || 1, Number(c.to) || Number(c.from) || 1), hook: String(c.hook || '').slice(0, 80), title: String(c.title || '').replace(/[<>]/g, '').slice(0, 90), why: String(c.why || '').slice(0, 200) }));
      picks = picks.filter((c, i) => !picks.slice(0, i).some((o) => c.from <= o.to && o.from <= c.to)).slice(0, want || 3);
      if (!picks.length) picks = [{ ...fitClip(times, 1, times.length), hook: d.script?.title || p.title, title: d.script?.title || p.title, why: 'El inicio del video.' }];
      const dir = path.join(dirOf(p.id), 'clips');
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      const clips = [];
      for (const [i, c] of picks.entries()) {
        const n = i + 1;
        const ass = path.join(dir, `clip_${n}.ass`);
        await writeFile(ass, M.buildClipAss({ hook: c.hook, scenes: times.slice(c.from - 1, c.to).map((t) => ({ text: t.text, start: t.start - c.start, seconds: t.seconds })) }));
        const res = await M.verticalClip({ input: fileOf(p.id, 'video.mp4'), start: c.start, end: c.end, out: path.join(dir, `clip_${n}.mp4`), ass });
        await M.ffmpeg(['-ss', '1', '-i', path.join(dir, `clip_${n}.mp4`), '-frames:v', '1', '-q:v', '3', path.join(dir, `clip_${n}.jpg`)]).catch(() => {});
        await rm(ass, { force: true });
        clips.push({ n, from: c.from, to: c.to, seconds: Math.round((c.end - c.start) * 10) / 10, hook: c.hook, title: c.title, why: c.why, captions: res.captions, file: `clips/clip_${n}.mp4`, thumb: `clips/clip_${n}.jpg`, v: Date.now() });
      }
      await patchData(ws, p.id, (x) => { x.clips = clips; return x; });
    });
  });

  // ── 7. YouTube (privado) ────────────────────────────────────────────────────
  route('POST', '/api/studio/projects/:id/publish', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    let p = await projectOf(ws, params.id);
    const pb = await readJson(req).catch(() => ({}));
    if (typeof pb.aiLabel === 'boolean') p = await patchData(ws, p.id, (d) => { d.settings = { ...(d.settings || {}), aiLabel: pb.aiLabel }; return d; });
    if (!p.data?.video?.file) throw new HttpError(400, 'Primero arma el video (paso 6).');
    if (!p.channelId) throw new HttpError(400, 'Elige el canal de YouTube del video.');
    const oauth = await store.getChannelOAuth(ws, p.channelId);
    const g = await store.getIntegration(ws, 'google_oauth');
    if (!oauth?.oauthEnc || !g?.secretEnc) throw new HttpError(409, 'Conecta el canal con YouTube en Conexiones.');
    return task(ws, p, 'Subiendo a YouTube', async () => {
      const d = (await store.getProject(ws, p.id)).data;
      let meta = d.meta;
      if (!meta) {
        const r = await claude(ws, p.id, {
          system: 'Eres especialista en YouTube en español. Escribes título, descripción y etiquetas fieles al contenido, sin promesas engañosas.',
          prompt: `Guion del video:\n${d.script?.text?.slice(0, 12000)}\n\nDevuelve: {"title": "máx. 90 caracteres", "description": "2 o 3 párrafos y una pregunta al final", "tags": ["8 a 15 etiquetas"]}`
        });
        meta = { title: String(r.title || d.script?.title || p.title).replace(/[<>]/g, '').slice(0, 100), description: String(r.description || '').replace(/[<>]/g, '').slice(0, 4800), tags: (r.tags || []).map(String).slice(0, 15) };
        await patchData(ws, p.id, (x) => { x.meta = meta; return x; });
      }
      const client = { clientId: g.config.clientId, clientSecret: vault.decrypt(g.secretEnc) };
      const { tokens, rotated } = await yt.ensureAccess(f, client, JSON.parse(vault.decrypt(oauth.oauthEnc)));
      if (rotated) await store.updateChannelSync(ws, p.channelId, { oauthEnc: vault.encrypt(JSON.stringify(tokens)) });
      const buf = await readFile(fileOf(p.id, 'video.mp4'));
      const video = await yt.uploadVideo(f, tokens.accessToken, { file: buf, size: buf.length, metadata: {
        snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: '27', defaultLanguage: 'es', defaultAudioLanguage: 'es' },
        status: { privacyStatus: 'private', selfDeclaredMadeForKids: false, containsSyntheticMedia: aiLabelOf(d), embeddable: true }
      } });
      const notes = [];
      try { await yt.setThumbnail(f, tokens.accessToken, { videoId: video.id, image: await readFile(fileOf(p.id, 'thumb.jpg')) }); } catch (e) { notes.push(`Miniatura: ${e.message}`); }
      try { await yt.insertCaptions(f, tokens.accessToken, { videoId: video.id, srt: await readFile(fileOf(p.id, 'captions.srt'), 'utf8') }); } catch (e) { notes.push(`Subtítulos: ${e.message}`); }
      await patchData(ws, p.id, (x) => { x.youtube = { videoId: video.id, url: `https://youtu.be/${video.id}`, privacy: 'private', notes, at: new Date().toISOString() }; return x; });
    });
  });

  // ── Archivos ────────────────────────────────────────────────────────────────
  route('GET', '/api/studio/projects/:id/file', async ({ req, res, params, session }) => {
    const ws = session.workspace.id;
    const p = await projectOf(ws, params.id);
    const name = new URL(req.url, 'http://x').searchParams.get('f') || '';
    if (!FILES.test(name)) throw new HttpError(404, 'Archivo no encontrado.');
    const file = fileOf(p.id, name);
    let st;
    try { st = await stat(file); } catch { throw new HttpError(404, 'Archivo no encontrado.'); }
    const ext = path.extname(name).slice(1);
    const type = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', mp3: 'audio/mpeg', mp4: 'video/mp4', srt: 'application/x-subrip' }[ext];
    const headers = { 'Content-Type': type, 'Cache-Control': 'private, max-age=60', 'Accept-Ranges': 'bytes' };
    if (new URL(req.url, 'http://x').searchParams.has('descargar')) headers['Content-Disposition'] = `attachment; filename="golddigger-${p.id}-${path.basename(name)}"`;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return { stream: true }; }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      createReadStream(file).pipe(res);
    }
    return { stream: true };
  });

  return { saveSceneImage, fullPrompt, characterPrompt, describeStyleSafe, usesCharacter, refsFor, needsCharacterImage, dirOf, fileOf, readdir };
}

/** Paso en el que va el video (para la lista). */
export function stepOf(d = {}) {
  if (d.youtube) return 7;
  if (d.video) return 6;
  if (d.voice) return 5;
  if (d.scenes?.length && d.scenes.every((s) => s.image)) return 5;
  if (d.scenes?.length) return 4;
  if (d.script?.text) return 3;
  if (d.reference?.transcript) return 2;
  return 1;
}
