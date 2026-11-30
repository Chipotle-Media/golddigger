import { validateAutopilot } from './validate.js';
import { upcomingSlots, monthSpend, DEFAULT_TZ, LEAD_MINUTES } from './autopilot.js';
import { parseRefs, findOutliers } from './engine/inspiration.js';
import { estimate } from './engine/pricing.js';
import * as yt from './youtube.js';

/** Piloto automático por campaña y vista previa de lo que funciona en sus canales de referencia. */
export function registerAutopilotRoutes(route, { store, vault, fetchImpl, starter, HttpError, readJson }) {
  const intId = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No encontrado.'); return n; };
  const campaignOf = async (ws, id) => {
    const c = await store.getCampaign(ws, intId(id));
    if (!c) throw new HttpError(404, 'Campaña no encontrada.');
    return c;
  };

  async function status(ws, c) {
    const ap = c.autopilot || {};
    const productions = await store.listProductions(ws, { limit: 500 });
    let est = null;
    try {
      const { nodes } = await starter.flowFor(ws, c.id);
      const { targetSeconds, settings } = starter.readSettings({ targetSeconds: ap.targetSeconds || 180, sceneMode: ap.sceneMode || 'imagenes', resolution: ap.resolution, veoModel: ap.veoModel });
      est = estimate({ nodes, targetSeconds, settings });
    } catch { /* sin flujo válido */ }
    const perMonth = { 'Todos los días': 30, 'Lunes a viernes': 22, 'Lunes, miércoles y viernes': 13, 'Una vez por semana': 4 }[c.days] || 30;
    const channel = c.channelId ? await store.getChannel(ws, c.channelId) : null;
    return {
      autopilot: { enabled: false, targetSeconds: 180, sceneMode: 'imagenes', resolution: '1080p', veoModel: 'fast', ...ap },
      next: upcomingSlots(c, new Date(), DEFAULT_TZ, 3).map((s) => ({ key: s.key, at: s.at.toISOString(), startAt: s.startAt.toISOString() })),
      leadMinutes: LEAD_MINUTES, timeZone: DEFAULT_TZ,
      spentThisMonth: Math.round(monthSpend(productions, c.id) * 100) / 100,
      budgetMonthly: c.budgetMonthly, maxPerPiece: c.maxPerPiece, autoPublish: c.autoPublish,
      estimate: est, perMonth, monthlyEstimate: est ? Math.round(est.total * perMonth * 100) / 100 : null,
      refs: parseRefs(c.references).map((r) => (r.kind === 'handle' ? '@' + r.value : r.kind === 'video' ? `video ${r.value}` : r.value)),
      channelConnected: Boolean(channel?.connected),
      recent: productions.filter((p) => p.campaignId === c.id && p.settings?.autopilot).slice(0, 5).map((p) => ({ id: p.id, status: p.status, title: p.title || p.topic, slot: p.settings.slot, costTotal: p.costTotal }))
    };
  }

  route('GET', '/api/campaigns/:id/autopilot', async ({ params, session }) => status(session.workspace.id, await campaignOf(session.workspace.id, params.id)));

  route('PUT', '/api/campaigns/:id/autopilot', async ({ req, params, session }) => {
    const ws = session.workspace.id;
    const c = await campaignOf(ws, params.id);
    const ap = validateAutopilot(await readJson(req));
    if (ap.enabled) {
      if (c.isDemo) throw new HttpError(400, 'Las campañas de ejemplo no pueden usar el piloto automático.');
      const channel = c.channelId ? await store.getChannel(ws, c.channelId) : null;
      if (!channel?.connected) throw new HttpError(409, `Conecta el canal «${channel?.name || 'de la campaña'}» con YouTube antes de encender el piloto.`);
    }
    const campaign = await store.updateCampaign(ws, c.id, { autopilot: { ...ap, last: c.autopilot?.last || null } });
    return { campaign, ...(await status(ws, campaign)) };
  });

  // Lo que más destaca ahora en los canales de referencia (los mismos datos que usa la investigación).
  route('GET', '/api/campaigns/:id/inspiration', async ({ params, session }) => {
    const ws = session.workspace.id;
    const c = await campaignOf(ws, params.id);
    const refs = parseRefs(c.references);
    if (!refs.length) return { refs: [], channels: [], outliers: [], errors: ['Agrega canales de referencia en la campaña (por ejemplo @canal o el enlace del canal).'] };
    const oauth = c.channelId ? await store.getChannelOAuth(ws, c.channelId) : null;
    const g = await store.getIntegration(ws, 'google_oauth');
    if (!oauth?.oauthEnc || !g?.secretEnc || !vault) throw new HttpError(409, 'Conecta el canal de la campaña con YouTube para leer los canales de referencia.');
    const client = { clientId: g.config.clientId, clientSecret: vault.decrypt(g.secretEnc) };
    const { tokens, rotated } = await yt.ensureAccess(fetchImpl, client, JSON.parse(vault.decrypt(oauth.oauthEnc)));
    if (rotated) await store.updateChannelSync(ws, c.channelId, { oauthEnc: vault.encrypt(JSON.stringify(tokens)) });
    const r = await findOutliers(fetchImpl, tokens.accessToken, refs, { short: /9:16|short/i.test(c.format || '') });
    return { refs: refs.length, ...r };
  });
}
