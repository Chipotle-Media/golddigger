import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { catalog } from './catalog.js';
import { validateVisual } from './validate.js';

const MAX_BYTES = 4 * 1024 * 1024;
const sniff = (buf) => (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 ? 'image/png'
  : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'image/jpeg' : null);

export const refsDir = (dataDir, campaignId) => path.join(dataDir, 'campaigns', String(campaignId), 'refs');

/** Dirección visual de cada campaña e imágenes de referencia (las usa Veo para mantener personaje y estilo). */
export function registerVisualRoutes(route, { store, dataDir, HttpError, readJson }) {
  const intId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No encontrado.'); return n; };
  const campaignOf = async (ws, id) => {
    const c = await store.getCampaign(ws, intId(id));
    if (!c) throw new HttpError(404, 'Campaña no encontrada.');
    return c;
  };

  route('PUT', '/api/campaigns/:id/visual', async ({ req, params, session }) => {
    const c = await campaignOf(session.workspace.id, params.id);
    const v = validateVisual(await readJson(req));
    const campaign = await store.updateCampaign(session.workspace.id, c.id, { visual: { ...v, refs: c.visual?.refs || [] } });
    return { campaign };
  });

  route('POST', '/api/campaigns/:id/references', async ({ req, params, session }) => {
    const c = await campaignOf(session.workspace.id, params.id);
    const refs = c.visual?.refs || [];
    if (refs.length >= catalog.limits.maxReferences) throw new HttpError(400, `Máximo ${catalog.limits.maxReferences} imágenes de referencia por campaña (es el límite de Veo).`);
    const body = await readJson(req, { max: Math.ceil(MAX_BYTES * 1.4) + 4096 });
    const kind = catalog.campaign.referenceKinds.includes(body.kind) ? body.kind : 'Personaje';
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 60) : '';
    const buf = Buffer.from(String(body.data || '').replace(/^data:[^,]+,/, ''), 'base64');
    if (!buf.length) throw new HttpError(400, 'Falta la imagen.');
    if (buf.length > MAX_BYTES) throw new HttpError(400, 'La imagen pesa más de 4 MB. Redúcela e inténtalo de nuevo.');
    const mime = sniff(buf);
    if (!mime) throw new HttpError(400, 'Solo se aceptan imágenes PNG o JPG.');
    const id = randomBytes(8).toString('hex');
    const file = `${id}.${mime === 'image/png' ? 'png' : 'jpg'}`;
    await mkdir(refsDir(dataDir, c.id), { recursive: true });
    await writeFile(path.join(refsDir(dataDir, c.id), file), buf);
    const visual = { ...(c.visual || {}), refs: [...refs, { id, kind, label, file, mime }] };
    const campaign = await store.updateCampaign(session.workspace.id, c.id, { visual });
    return { campaign };
  });

  route('DELETE', '/api/campaigns/:id/references/:ref', async ({ params, session }) => {
    const c = await campaignOf(session.workspace.id, params.id);
    const ref = (c.visual?.refs || []).find((r) => r.id === params.ref);
    if (!ref) throw new HttpError(404, 'Referencia no encontrada.');
    await unlink(path.join(refsDir(dataDir, c.id), ref.file)).catch(() => {});
    const campaign = await store.updateCampaign(session.workspace.id, c.id, { visual: { ...c.visual, refs: c.visual.refs.filter((r) => r.id !== ref.id) } });
    return { campaign };
  });

  route('GET', '/api/campaigns/:id/references/:ref', async ({ res, params, session }) => {
    const c = await campaignOf(session.workspace.id, params.id);
    const ref = (c.visual?.refs || []).find((r) => r.id === params.ref);
    if (!ref) throw new HttpError(404, 'Referencia no encontrada.');
    let buf;
    try { buf = await readFile(path.join(refsDir(dataDir, c.id), ref.file)); } catch { throw new HttpError(404, 'El archivo ya no existe.'); }
    res.writeHead(200, { 'Content-Type': ref.mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
    res.end(buf);
    return { stream: true };
  });
}
