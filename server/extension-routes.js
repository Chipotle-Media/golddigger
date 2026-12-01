import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Extensión de Chrome «Golddigger · Flow»: toma los prompts pendientes, los genera en Google Flow
 * (con la sesión y los puntos gratis del usuario) y regresa cada imagen. Se autentica con una llave
 * propia (Bearer), no con la cookie del panel, así que sus rutas aceptan el origen chrome-extension://.
 */
const EXT_DIR = new URL('../extension/', import.meta.url);
const hash = (t) => createHash('sha256').update(t).digest('hex');

export function registerExtensionRoutes(route, { store, dataDir, studio, HttpError, readJson, publicUrl }) {
  const intId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No encontrado.'); return n; };

  async function auth(req) {
    const m = /^Bearer (gdx_[A-Za-z0-9_-]{20,80})$/.exec(req.headers.authorization || '');
    if (!m) throw new HttpError(401, 'Falta la llave de la extensión.');
    const t = await store.findExtensionToken(hash(m[1]));
    if (!t) throw new HttpError(401, 'La llave de la extensión no es válida o fue revocada. Crea una nueva en Golddigger.');
    return t;
  }

  // ── Desde el panel ──
  route('GET', '/api/extension/tokens', async ({ session }) => ({ tokens: await store.listExtensionTokens(session.workspace.id) }));
  route('POST', '/api/extension/tokens', async ({ req, res, session }) => {
    const body = await readJson(req);
    const token = 'gdx_' + randomBytes(24).toString('base64url');
    await store.createExtensionToken(session.workspace.id, { userId: session.user.id, tokenHash: hash(token), label: String(body.label || 'Chrome').slice(0, 60) });
    res.statusCode = 201;
    return { token, tokens: await store.listExtensionTokens(session.workspace.id) };
  });
  route('DELETE', '/api/extension/tokens/:id', async ({ params, session }) => {
    await store.revokeExtensionToken(session.workspace.id, intId(params.id));
    return { tokens: await store.listExtensionTokens(session.workspace.id) };
  });
  route('GET', '/api/extension/download', async ({ res }) => {
    const zip = await buildZip(publicUrl);
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="golddigger-flow.zip"', 'Content-Length': zip.length, 'Cache-Control': 'no-store' });
    res.end(zip);
    return { stream: true };
  });

  // Registro reciente de la extensión (en memoria, por espacio de trabajo) para ver desde el panel qué hace en Flow.
  const logs = new Map();
  route('GET', '/api/extension/log', async ({ session }) => ({ lines: logs.get(session.workspace.id) || [] }));

  // ── Desde la extensión ──
  const ext = { auth: false, anyOrigin: true };
  route('POST', '/api/extension/log', async ({ req }) => {
    const t = await auth(req);
    const body = await readJson(req);
    const list = logs.get(t.workspaceId) || [];
    for (const line of [].concat(body.lines || body.line || []).slice(0, 20)) list.unshift({ at: new Date().toISOString(), text: String(line).slice(0, 500) });
    logs.set(t.workspaceId, list.slice(0, 150));
    return { ok: true };
  }, ext);
  // Versión publicada de la extensión: si la instalada es más vieja y sus archivos ya se actualizaron en disco, se recarga sola.
  route('GET', '/api/extension/version', async ({ req }) => {
    await auth(req);
    const m = JSON.parse(await readFile(new URL('manifest.json', EXT_DIR), 'utf8'));
    return { version: m.version };
  }, ext);
  route('GET', '/api/extension/ping', async ({ req }) => {
    const t = await auth(req);
    const ws = (await store.listWorkspaces()).find((w) => w.id === t.workspaceId);
    return { ok: true, workspace: ws?.name || '', label: t.label };
  }, ext);

  route('POST', '/api/extension/next', async ({ req }) => {
    const t = await auth(req);
    const job = await store.claimFlowJob(t.workspaceId);
    if (!job) return { job: null };
    let p = await store.getProject(t.workspaceId, job.projectId);
    if (!p) { await store.finishFlowJob(t.workspaceId, job.id, { status: 'canceled' }); return { job: null }; }
    // Una escena con el personaje espera a que el diseño del personaje (escena 0) esté listo, salvo que haya fallado.
    if (job.scene > 0 && studio.usesCharacter(p.data, p.data.scenes?.[job.scene - 1]) && !p.data.settings?.character) {
      const charJobs = (await store.listFlowJobs(t.workspaceId, p.id)).filter((j) => j.scene === 0);
      if (charJobs.some((j) => ['pending', 'claimed'].includes(j.status))) { await store.releaseFlowJob(t.workspaceId, job.id, { refund: true }); return { job: null, waiting: 'personaje' }; }
    }
    // El prompt se arma al momento con lo último del proyecto (estilo descrito, ediciones de la escena).
    if (p.data?.settings?.styleRef && !p.data.settings.styleRef.description && await studio.describeStyleSafe(t.workspaceId, p.id)) p = await store.getProject(t.workspaceId, p.id);
    const refs = await studio.refsFor(p.id, p.data, job.scene);
    const sc = p.data?.scenes?.[job.scene - 1];
    const prompt = job.scene === 0 ? studio.characterPrompt(p.data) : sc?.prompt ? studio.fullPrompt(p.data, sc) : job.prompt;
    return { job: { id: job.id, scene: job.scene, total: p.data?.scenes?.length || 0, prompt, aspect: p.data?.settings?.aspect || '16:9', hasCharacter: refs.some((r) => r.kind === 'character'), refs: refs.length, kind: job.scene === 0 ? 'personaje' : 'escena', aspect: job.scene === 0 ? '1:1' : (p.data?.settings?.aspect || '16:9'), project: p.title, projectId: p.id, attempt: job.attempts } };
  }, ext);

  route('GET', '/api/extension/jobs/:id/character', async ({ req, params }) => {
    const t = await auth(req);
    const job = await store.getFlowJob(t.workspaceId, intId(params.id));
    if (!job) throw new HttpError(404, 'Trabajo no encontrado.');
    const p = await store.getProject(t.workspaceId, job.projectId);
    const c = p?.data?.settings?.character;
    if (!c) throw new HttpError(404, 'El video no tiene personaje de referencia.');
    const buf = await readFile(path.join(dataDir, 'studio', String(p.id), c.file));
    return { mime: c.mime, name: `personaje-${p.id}.${c.file.split('.').pop()}`, data: buf.toString('base64') };
  }, ext);

  // Referencias (estilo y personaje) que la extensión adjunta en Flow antes de generar.
  route('GET', '/api/extension/jobs/:id/refs', async ({ req, params }) => {
    const t = await auth(req);
    const job = await store.getFlowJob(t.workspaceId, intId(params.id));
    if (!job) throw new HttpError(404, 'Trabajo no encontrado.');
    const p = await store.getProject(t.workspaceId, job.projectId);
    return { refs: p ? await studio.refsFor(p.id, p.data, job.scene) : [] };
  }, ext);

  route('POST', '/api/extension/jobs/:id/result', async ({ req, params }) => {
    const t = await auth(req);
    const job = await store.getFlowJob(t.workspaceId, intId(params.id));
    if (!job) throw new HttpError(404, 'Trabajo no encontrado.');
    const body = await readJson(req, { max: 16 * 1024 * 1024 });
    if (job.status !== 'claimed') return { ok: true, ignored: true };
    if (body.error) {
      const msg = String(body.error).slice(0, 400);
      // «Límite de uso» de Flow: no es culpa del trabajo; vuelve a la cola sin gastar intento.
      if (body.limit) { await store.releaseFlowJob(t.workspaceId, job.id, { refund: true }); return { ok: true, retry: true }; }
      if (body.retry && job.attempts < 3) { await store.releaseFlowJob(t.workspaceId, job.id); return { ok: true, retry: true }; }
      await store.finishFlowJob(t.workspaceId, job.id, { status: 'failed', error: msg });
      return { ok: true };
    }
    const buf = Buffer.from(String(body.image || '').replace(/^data:[^,]+,/, ''), 'base64');
    if (buf.length < 1000) throw new HttpError(400, 'La imagen llegó vacía.');
    await studio.saveSceneImage(t.workspaceId, job.projectId, job.scene, buf, 'flow');
    await store.finishFlowJob(t.workspaceId, job.id, { status: 'done' });
    return { ok: true };
  }, ext);
}

// ── ZIP sin dependencias (método «store» + deflate de zlib) ──
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function zipFiles(files) {
  const local = [], central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(0, 10); head.writeUInt32LE(crc, 14); head.writeUInt32LE(deflated.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    local.push(head, nameBuf, deflated);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(0, 12); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(deflated.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += head.length + nameBuf.length + deflated.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cenBuf, end]);
}

async function buildZip(publicUrl) {
  const names = (await readdir(EXT_DIR)).filter((n) => /\.(js|json|html|css|png|md)$/.test(n));
  const files = [];
  for (const n of names) {
    let data = await readFile(new URL(n, EXT_DIR));
    if (n === 'config.js' && publicUrl) data = Buffer.from(data.toString('utf8').replace('https://golddigger.click', publicUrl.replace(/\/$/, '')));
    files.push({ name: `golddigger-flow/${n}`, data });
  }
  return zipFiles(files);
}
