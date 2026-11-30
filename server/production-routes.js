import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { estimate, SCENE_MODES } from './engine/pricing.js';
import { upgradeNodes } from './catalog.js';
import { parseOwnScript, MAX_SCRIPT_CHARS } from './engine/script.js';

const FILES = { 'final.mp4': 'video/mp4', 'thumb.jpg': 'image/jpeg', 'captions.srt': 'application/x-subrip' };
const SCENE_FILE = /^scenes\/scene_\d{2}\.mp4$/;

/**
 * Crear piezas: lo usan la ruta de «Nueva pieza» y el piloto automático, con las mismas validaciones.
 * `HttpError(status, message, extra)` es la clase de error del que llama.
 */
export function productionStarter({ store, engine, HttpError }) {

  function readSettings(body) {
    let targetSeconds = Math.round(Number(body.targetSeconds) || 180);
    let own = null;
    if (typeof body.ownScript === 'string' && body.ownScript.trim()) {
      if (body.ownScript.length > MAX_SCRIPT_CHARS) throw new HttpError(400, `El guion es demasiado largo (máximo ${MAX_SCRIPT_CHARS.toLocaleString('es-MX')} caracteres).`, { field: 'ownScript' });
      own = parseOwnScript(body.ownScript);
      if (own.scenes.length < 2) throw new HttpError(400, 'El guion es muy corto: escribe al menos dos o tres oraciones de narración.', { field: 'ownScript' });
      targetSeconds = own.seconds;
      if (targetSeconds > 900) throw new HttpError(400, `Tu guion dura unos ${Math.round(targetSeconds / 60)} min; el máximo por pieza es 15 min.`, { field: 'ownScript' });
      targetSeconds = Math.max(30, targetSeconds);
    }
    let ref = null;
    if (!own && typeof body.refTranscript === 'string' && body.refTranscript.trim()) {
      const transcript = body.refTranscript.trim();
      if (transcript.length > MAX_SCRIPT_CHARS) throw new HttpError(400, `La transcripción es demasiado larga (máximo ${MAX_SCRIPT_CHARS.toLocaleString('es-MX')} caracteres).`, { field: 'refTranscript' });
      if (transcript.split(/\s+/).length < 40) throw new HttpError(400, 'La transcripción es muy corta: pega el texto completo del video de referencia.', { field: 'refTranscript' });
      const url = typeof body.refUrl === 'string' ? body.refUrl.trim() : '';
      if (url && !/^https:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|tiktok\.com)\//i.test(url)) throw new HttpError(400, 'El enlace debe ser de YouTube o TikTok.', { field: 'refUrl' });
      ref = { url: url.slice(0, 300), transcript };
    }
    if (targetSeconds < 30 || targetSeconds > 900) throw new HttpError(400, 'La duración debe estar entre 30 segundos y 15 minutos.', { field: 'targetSeconds' });
    const resolution = body.resolution === '720p' ? '720p' : '1080p';
    const veoModel = ['lite', 'fast', 'standard'].includes(body.veoModel) ? body.veoModel : 'fast';
    const sceneMode = SCENE_MODES.includes(body.sceneMode) ? body.sceneMode : 'mixto';
    const settings = { resolution, veoModel, sceneMode };
    if (own) Object.assign(settings, { ownScript: body.ownScript.trim(), scenes: own.scenes.length });
    if (ref) settings.refScript = ref;
    return { targetSeconds, settings, own };
  }

  async function flowFor(ws, campaignId) {
    const campaign = await store.getCampaign(ws, campaignId);
    if (!campaign) throw new HttpError(404, 'Campaña no encontrada.');
    const wf = await store.getWorkflow(ws, campaignId);
    let nodes = wf?.nodes ? upgradeNodes(wf.nodes) : null;
    if (!nodes) { const { defaultFlow } = await import('./catalog.js'); nodes = defaultFlow(); }
    return { campaign, nodes, version: wf?.version || 0 };
  }


  async function start(ws, campaignId, body, { createdBy = null, extra = {}, skipApproval = false } = {}) {
    const { campaign, nodes, version } = await flowFor(ws, campaignId);
    // Con publicación automática, el control de calidad no se detiene a esperar aprobación.
    const runNodes = skipApproval ? nodes.map((n) => ({ ...n, approval: false })) : nodes;
    const { targetSeconds, settings, own } = readSettings(body);
    const costLimit = Math.round(Number(body.costLimit) * 100) / 100;
    if (!Number.isFinite(costLimit) || costLimit <= 0 || costLimit > 2000) throw new HttpError(400, 'Define un límite de costo entre $0.01 y $2,000 USD.', { field: 'costLimit' });
    const est = estimate({ nodes, targetSeconds, settings });
    if (costLimit < est.total) throw new HttpError(400, `El límite ($${costLimit}) es menor que el costo estimado ($${est.total}). Súbelo para que la pieza pueda terminarse.`, { field: 'costLimit' });
    const channel = campaign.channelId ? await store.getChannel(ws, campaign.channelId) : null;
    if (nodes.some((n) => n.type === 'Publicación' && n.tool === 'YouTube API') && !channel?.connected) {
      throw new HttpError(409, `El canal «${channel?.name || 'de la campaña'}» no está conectado con YouTube. Conéctalo en Conexiones o cambia la Publicación a «Manual» en el flujo.`);
    }
    const active = (await store.listProductions(ws, { limit: 100 })).filter((p) => ['queued', 'running'].includes(p.status)).length;
    if (active >= 3) throw new HttpError(409, 'Ya hay 3 piezas en cola. Espera a que avancen.');
    const topic = own?.title || (typeof body.topic === 'string' ? body.topic.trim().slice(0, 200) : '') || (own ? own.scenes[0].narration.slice(0, 120) : '');
    const p = await store.createProduction(ws, {
      campaignId: campaign.id, channelId: campaign.channelId, workflowVersion: version, nodes: runNodes, topic, targetSeconds,
      settings: { ...settings, ...extra, visual: campaign.visual || {} }, costLimit, createdBy
    });
    engine.kick();
    return p;
  }

  return { readSettings, flowFor, start };
}

/** Rutas del motor de producción: estimar, iniciar, seguir, aprobar, reintentar, cancelar y descargar archivos. */
export function registerProductionRoutes(route, { store, engine, HttpError, readJson }) {
  const intId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No encontrado.'); return n; };
  const starter = productionStarter({ store, engine, HttpError });
  const { readSettings, flowFor } = starter;

  route('POST', '/api/productions/estimate', async ({ req, session }) => {
    const body = await readJson(req);
    const { campaign, nodes } = await flowFor(session.workspace.id, intId(body.campaignId));
    const { targetSeconds, settings, own } = readSettings(body);
    const channel = campaign.channelId ? await store.getChannel(session.workspace.id, campaign.channelId) : null;
    const publishes = nodes.some((n) => n.type === 'Publicación' && n.tool === 'YouTube API');
    return {
      estimate: estimate({ nodes, targetSeconds, settings }),
      usesVeo: nodes.some((n) => n.type === 'Escenas' && n.tool === 'Google Veo (API)'),
      channel: channel ? { id: channel.id, name: channel.name, connected: channel.connected } : null,
      publishes, suggestedLimit: Math.max(campaign.maxPerPiece || 0, 1),
      visual: { type: campaign.visual?.type || null, refs: (campaign.visual?.refs || []).length, character: campaign.visual?.character?.name || null },
      ownScript: own ? { title: own.title, scenes: own.scenes.length, words: own.words, seconds: targetSeconds, notes: own.scenes.filter((s) => s.note && !s.continues).length } : null
    };
  });

  route('POST', '/api/productions', async ({ req, res, session }) => {
    const body = await readJson(req);
    const p = await starter.start(session.workspace.id, intId(body.campaignId), body, { createdBy: session.user.id });
    res.statusCode = 201;
    return { production: p };
  });

  route('GET', '/api/productions', async ({ session }) => ({ productions: await store.listProductions(session.workspace.id) }));

  route('GET', '/api/productions/:id', async ({ params, session }) => {
    const p = await store.getProduction(session.workspace.id, intId(params.id));
    if (!p) throw new HttpError(404, 'Pieza no encontrada.');
    const { nodes, data, ...rest } = p;
    return {
      production: {
        ...rest,
        script: data.script || null, review: data.review || null, research: data.research || null, meta: data.meta || null,
        final: data.final || null, thumbnail: Boolean(data.thumbnail), youtube: data.youtube || null, qc: data.qc || null,
        scenes: (data.scenes || []).map((s, i) => ({ n: i + 1, narration: s.narration, seconds: s.seconds || null, hasClip: Boolean(s.clip), pending: Boolean(s.veoOp) }))
      }
    };
  });

  const act = (name, fn) => route('POST', `/api/productions/:id/${name}`, async ({ req, params, session }) => {
    const body = await readJson(req);
    const p = await fn(session.workspace.id, intId(params.id), session, body);
    if (!p) throw new HttpError(409, 'Esta acción no aplica en el estado actual de la pieza.');
    return { production: p };
  });
  act('approve', (ws, id, session) => engine.approve(ws, id, session.user.id));
  act('cancel', (ws, id) => engine.cancel(ws, id));
  act('retry', (ws, id, _s, body) => {
    const costLimit = body.costLimit !== undefined ? Math.round(Number(body.costLimit) * 100) / 100 : undefined;
    if (costLimit !== undefined && (!Number.isFinite(costLimit) || costLimit <= 0 || costLimit > 2000)) throw new HttpError(400, 'Límite de costo inválido.');
    return engine.retry(ws, id, { costLimit });
  });

  /** Archivos de una pieza (video, miniatura, subtítulos y escenas). Admite Range para adelantar en el reproductor. */
  route('GET', '/api/productions/:id/files/:name', async ({ req, res, params, session }) => {
    const id = intId(params.id);
    if (!(await store.getProduction(session.workspace.id, id))) throw new HttpError(404, 'Pieza no encontrada.');
    const name = params.name;
    if (!FILES[name] && !SCENE_FILE.test(name)) throw new HttpError(404, 'Archivo no disponible.');
    const file = path.join(engine.dirOf(id), name);
    let info;
    try { info = await stat(file); } catch { throw new HttpError(404, 'Todavía no existe ese archivo.'); }
    const type = FILES[name] || 'video/mp4';
    const download = new URL(req.url, 'http://x').searchParams.has('descargar');
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache' };
    if (download) headers['Content-Disposition'] = `attachment; filename="golddigger-${id}-${path.basename(name)}"`;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : info.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : info.size - 1;
      start = Math.max(0, start); end = Math.min(end, info.size - 1);
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return { stream: true }; }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${info.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') { res.end(); return { stream: true }; }
      createReadStream(file, { start, end }).pipe(res);
      return { stream: true };
    }
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
    if (req.method === 'HEAD') { res.end(); return { stream: true }; }
    createReadStream(file).pipe(res);
    return { stream: true };
  });
}
