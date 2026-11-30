import { estimate } from './engine/pricing.js';

/**
 * Piloto automático: cada campaña con el piloto encendido produce sola sus piezas según sus días y hora.
 * La pieza se crea LEAD_MINUTES antes de la hora para que esté lista a tiempo. Respeta el presupuesto mensual
 * y el máximo por pieza; si la campaña tiene «Publicar automáticamente», no espera aprobación en Control de calidad.
 */
export const LEAD_MINUTES = 120;
export const DEFAULT_TZ = process.env.GD_TZ || 'America/Mexico_City';
const DAYS = {
  'Todos los días': [0, 1, 2, 3, 4, 5, 6],
  'Lunes a viernes': [1, 2, 3, 4, 5],
  'Lunes, miércoles y viernes': [1, 3, 5],
  'Una vez por semana': [1]
};
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function local(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, wd: WD[p.weekday], h: +p.hour, min: +p.minute };
}
/** Instante UTC de una hora local (y-m-d hh:mm) en la zona dada. */
function utcOf(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const l = local(new Date(guess), tz);
  const offset = Date.UTC(l.y, l.m - 1, l.d, l.h, l.min) - guess;
  return guess - offset;
}

/** Próximas horas de publicación de la campaña (las que aún no pasan), en orden. */
export function upcomingSlots(campaign, now = new Date(), tz = DEFAULT_TZ, count = 3) {
  const days = DAYS[campaign.days] || DAYS['Todos los días'];
  const [hh, mm] = String(campaign.time || '18:00').split(':').map(Number);
  const out = [];
  for (let k = -1; k < 15 && out.length < count + 1; k++) {
    const l = local(new Date(now.getTime() + k * 864e5), tz);
    if (!days.includes(l.wd)) continue;
    const at = utcOf(l.y, l.m, l.d, hh, mm, tz);
    const key = `${l.y}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')}`;
    if (!out.some((s) => s.key === key)) out.push({ key, at: new Date(at), startAt: new Date(at - LEAD_MINUTES * 60000) });
  }
  return out.filter((s) => s.at > now).slice(0, count);
}

/** Horario que toca producir ahora: ya pasó su hora de inicio y faltan menos de 6 h para su hora de publicación (o pasó hace poco). */
export function dueSlot(campaign, now = new Date(), tz = DEFAULT_TZ) {
  const days = DAYS[campaign.days] || DAYS['Todos los días'];
  const [hh, mm] = String(campaign.time || '18:00').split(':').map(Number);
  for (const k of [0, 1]) {
    const l = local(new Date(now.getTime() + k * 864e5), tz);
    if (!days.includes(l.wd)) continue;
    const at = utcOf(l.y, l.m, l.d, hh, mm, tz);
    const startAt = at - LEAD_MINUTES * 60000;
    if (now.getTime() >= startAt && now.getTime() < at + 4 * 3600e3) return { key: `${l.y}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')}`, at: new Date(at) };
  }
  return null;
}

const monthKey = (date, tz) => { const l = local(date, tz); return `${l.y}-${l.m}`; };

/** Gasto del mes (zona local) de la campaña. */
export function monthSpend(productions, campaignId, now = new Date(), tz = DEFAULT_TZ) {
  const mk = monthKey(now, tz);
  return productions.filter((p) => p.campaignId === campaignId && monthKey(new Date(p.createdAt), tz) === mk).reduce((a, p) => a + (Number(p.costTotal) || 0), 0);
}

/**
 * Una pasada del piloto. Devuelve la lista de acciones (para pruebas y registro).
 * `starter` = productionStarter(...) de production-routes.js.
 */
export async function autopilotTick({ store, starter, now = new Date(), tz = DEFAULT_TZ, log = console }) {
  const actions = [];
  for (const w of await store.listWorkspaces()) {
    const campaigns = (await store.listCampaigns(w.id)).filter((c) => c.autopilot?.enabled && c.status === 'active' && !c.isDemo);
    if (!campaigns.length) continue;
    const productions = await store.listProductions(w.id, { limit: 500 });
    for (const c of campaigns) {
      const slot = dueSlot(c, now, tz);
      if (!slot) continue;
      const ap = c.autopilot;
      if (productions.some((p) => p.campaignId === c.id && p.settings?.slot === slot.key)) continue;
      if (ap.last?.slot === slot.key && ap.last.status !== 'busy') continue; // ya se intentó este horario
      const note = async (status, message) => {
        actions.push({ campaignId: c.id, slot: slot.key, status, message });
        await store.updateCampaign(w.id, c.id, { autopilot: { ...ap, last: { slot: slot.key, status, message, at: now.toISOString() } } });
      };
      try {
        const { nodes } = await starter.flowFor(w.id, c.id);
        const body = { targetSeconds: ap.targetSeconds || 180, sceneMode: ap.sceneMode || 'imagenes', resolution: ap.resolution || '1080p', veoModel: ap.veoModel || 'fast' };
        const { targetSeconds, settings } = starter.readSettings(body);
        const est = estimate({ nodes, targetSeconds, settings }).total;
        const remaining = Math.max(0, (Number(c.budgetMonthly) || 0) - monthSpend(productions, c.id, now, tz));
        if (remaining < est) { await note('skipped', `Presupuesto del mes insuficiente: quedan $${remaining.toFixed(2)} y la pieza cuesta ~$${est.toFixed(2)}.`); continue; }
        if (c.maxPerPiece && c.maxPerPiece < est) { await note('skipped', `El máximo por pieza ($${c.maxPerPiece}) es menor que el costo estimado ($${est.toFixed(2)}). Súbelo o baja la duración.`); continue; }
        const costLimit = Math.min(remaining, Math.max(Number(c.maxPerPiece) || 0, Math.ceil(est * 1.25)));
        const p = await starter.start(w.id, c.id, { ...body, costLimit }, { extra: { slot: slot.key, autopilot: true }, skipApproval: c.autoPublish === true });
        productions.unshift(p);
        await note('started', `Pieza #${p.id} creada para publicar el ${slot.key} a las ${c.time}.`);
      } catch (err) {
        const busy = err.status === 409 && /en cola/.test(err.message);
        await note(busy ? 'busy' : 'error', err.message);
        if (!busy) log.error?.(`Piloto automático · campaña ${c.id}:`, err.message);
      }
    }
  }
  return actions;
}
