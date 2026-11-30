import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRefs, isoSeconds, findOutliers } from '../server/engine/inspiration.js';
import { dueSlot, upcomingSlots, autopilotTick, monthSpend } from '../server/autopilot.js';
import { productionStarter } from '../server/production-routes.js';
import { createMemoryStore } from '../server/store/memory.js';
import { hashPassword } from '../server/auth.js';
import { defaultFlow } from '../server/catalog.js';

test('canales de referencia: se reconocen handles, enlaces y videos', () => {
  const r = parseRefs('Mira @HistoriaViva y https://www.youtube.com/@misterios.mx, también youtube.com/channel/UCabcdefghijklmnopqrstuv y https://youtu.be/dQw4w9WgXcQ. Contacto: ana@correo.com');
  assert.deepEqual(r.map((x) => `${x.kind}:${x.value}`).sort(), ['handle:HistoriaViva', 'handle:misterios.mx', 'id:UCabcdefghijklmnopqrstuv', 'video:dQw4w9WgXcQ'].sort());
  assert.equal(isoSeconds('PT12M5S'), 725);
  assert.equal(isoSeconds('PT1H2M'), 3720);
});

function fakeYouTube({ now }) {
  const day = 864e5;
  const vids = Array.from({ length: 10 }, (_, i) => ({
    id: `vid${String(i).padStart(8, '0')}`, snippet: { title: i === 3 ? 'Los 4 animales que cazan humanos' : `Video normal ${i}`, publishedAt: new Date(now - (i + 5) * day).toISOString(), description: 'desc' },
    statistics: { viewCount: String(i === 3 ? 900000 : 20000 + i * 1000) }, contentDetails: { duration: i === 9 ? 'PT40S' : 'PT9M30S' }
  }));
  vids.push({ id: 'vidrecent01', snippet: { title: 'Recién subido', publishedAt: new Date(now - day).toISOString() }, statistics: { viewCount: '5000000' }, contentDetails: { duration: 'PT8M' } });
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    assert.equal(opts.headers.Authorization, 'Bearer at-1');
    const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/channels')) {
      if (u.searchParams.get('forHandle') === '@nadie') return json({ items: [] });
      return json({ items: [{ id: 'UCref', snippet: { title: 'Animales Animados' }, contentDetails: { relatedPlaylists: { uploads: 'UUref' } }, statistics: { subscriberCount: '120000' } }] });
    }
    if (u.pathname.endsWith('/playlistItems')) return json({ items: vids.map((v) => ({ contentDetails: { videoId: v.id } })) });
    if (u.pathname.endsWith('/videos')) return json({ items: vids.filter((v) => u.searchParams.get('id').split(',').includes(v.id)) });
    throw new Error('no simulado ' + url);
  };
  return { f, calls };
}

test('referencias: encuentra el video que destaca frente a lo normal del canal', async () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const { f } = fakeYouTube({ now });
  const r = await findOutliers(f, 'at-1', parseRefs('@animales @nadie'), { now });
  assert.equal(r.channels.length, 1);
  assert.equal(r.outliers[0].title, 'Los 4 animales que cazan humanos');
  assert.ok(r.outliers[0].score > 30, String(r.outliers[0].score));
  assert.ok(!r.outliers.some((o) => o.title === 'Recién subido'), 'los videos de menos de 3 días no cuentan');
  assert.ok(!r.outliers.some((o) => o.title === 'Video normal 9'), 'los Shorts no cuentan en formato largo');
  assert.match(r.errors.join(' '), /@nadie/);
});

test('calendario del piloto en hora de la Ciudad de México', () => {
  const c = { days: 'Lunes, miércoles y viernes', time: '18:00' };
  // Martes 1 de diciembre de 2026, 16:30 en CDMX (22:30 UTC): no toca (martes).
  assert.equal(dueSlot(c, new Date('2026-12-01T22:30:00Z')), null);
  // Miércoles 2, 16:30 CDMX: dentro de las 2 h previas a las 18:00.
  const wed = dueSlot(c, new Date('2026-12-02T22:30:00Z'));
  assert.equal(wed.key, '2026-12-02');
  assert.equal(wed.at.toISOString(), '2026-12-03T00:00:00.000Z');
  assert.equal(dueSlot(c, new Date('2026-12-02T21:00:00Z')), null, 'antes de las 16:00 todavía no');
  const next = upcomingSlots(c, new Date('2026-12-01T12:00:00Z'));
  assert.deepEqual(next.map((s) => s.key), ['2026-12-02', '2026-12-04', '2026-12-07']);
});

test('piloto automático: crea una pieza por horario, respeta presupuesto y publicación automática', async () => {
  const store = createMemoryStore();
  await store.createUser({ email: 'ana@example.com', name: 'Ana', passwordHash: await hashPassword('contrasena-segura'), workspaceName: 'Panel' });
  const ws = (await store.listWorkspaces())[0].id;
  const channel = await store.connectChannel(ws, { externalId: 'UC-x', name: 'Archivo Innombrable', handle: '@archivo', thumbnailUrl: null, metrics: {}, userId: 1, oauthEnc: 'x' });
  const base = { channelId: channel.id, niche: 'Animales', references: '@animales', format: 'Video largo · 16:9 · 6–8 min', days: 'Todos los días', time: '18:00', budgetMonthly: 100, maxPerPiece: 12, scriptTool: 'Claude', clipsTool: 'Google Veo', instructions: '', autoPublish: false, status: 'active' };
  const a = await store.createCampaign(ws, { ...base, name: 'Con aprobación' });
  const b = await store.createCampaign(ws, { ...base, name: 'Publica sola', autoPublish: true });
  const poor = await store.createCampaign(ws, { ...base, name: 'Sin presupuesto', budgetMonthly: 1 });
  const off = await store.createCampaign(ws, { ...base, name: 'Apagada' });
  const ap = { enabled: true, targetSeconds: 180, sceneMode: 'imagenes', resolution: '1080p', veoModel: 'fast' };
  for (const c of [a, b, poor]) await store.updateCampaign(ws, c.id, { autopilot: ap });
  await store.updateCampaign(ws, off.id, { autopilot: { ...ap, enabled: false } });
  for (const c of [a, b, poor, off]) await store.saveWorkflow(ws, c.id, { nodes: defaultFlow(), userId: 1 });
  let kicks = 0;
  class E extends Error { constructor(status, message) { super(message); this.status = status; } }
  const starter = productionStarter({ store, engine: { kick: () => kicks++ }, HttpError: E });
  const now = new Date('2026-12-02T22:30:00Z');
  const log = { error() {} };

  const first = await autopilotTick({ store, starter, now, log });
  assert.deepEqual(first.map((x) => [x.campaignId, x.status]).sort(), [[a.id, 'started'], [b.id, 'started'], [poor.id, 'skipped']].sort());
  const list = await store.listProductions(ws);
  assert.equal(list.length, 2);
  assert.ok(list.every((p) => p.settings.slot === '2026-12-02' && p.settings.autopilot && p.settings.sceneMode === 'imagenes'));
  const pa = await store.getProduction(ws, list.find((p) => p.campaignId === a.id).id);
  const pb = await store.getProduction(ws, list.find((p) => p.campaignId === b.id).id);
  assert.equal(pa.nodes.find((n) => n.type === 'Control de calidad').approval, true);
  assert.equal(pb.nodes.find((n) => n.type === 'Control de calidad').approval, false, 'con publicación automática no espera aprobación');
  assert.ok(pa.costLimit >= 4 && pa.costLimit <= 12, String(pa.costLimit));
  assert.equal(kicks, 2);
  assert.match((await store.getCampaign(ws, poor.id)).autopilot.last.message, /Presupuesto del mes insuficiente/);

  // Misma ventana: no repite.
  assert.deepEqual(await autopilotTick({ store, starter, now: new Date('2026-12-02T23:10:00Z'), log }), []);
  // Al día siguiente sí.
  const next = await autopilotTick({ store, starter, now: new Date('2026-12-03T22:45:00Z'), log });
  assert.equal(next.filter((x) => x.status === 'started').length, 1, 'la tercera pieza espera: máximo 3 en cola');
  assert.equal(next.filter((x) => x.status === 'busy').length, 1);
  assert.equal(monthSpend(await store.listProductions(ws), a.id, now), 0);
});
