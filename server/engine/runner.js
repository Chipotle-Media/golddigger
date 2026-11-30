import { upgradeNodes } from '../catalog.js';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { EXECUTORS, StepError } from './steps.js';

/**
 * Coordinador del motor de producción. Ejecuta una pieza a la vez, paso por paso según las dependencias del flujo.
 * Todo el avance queda en la base: si el servidor se reinicia (por ejemplo, al desplegar), retoma donde iba
 * sin volver a pagar las escenas de Veo ya generadas o en proceso.
 */
class BudgetError extends Error {}

export function createEngine({ store, vault, fetchImpl = fetch, dataDir, pollMs, retryDelayMs = 5000, log = console }) {
  let busy = false, again = false;
  const dirOf = (id) => path.join(dataDir, 'productions', String(id));

  function order(nodes) {
    const done = new Set(), out = [];
    let left = [...nodes];
    while (left.length) {
      const ready = left.filter((n) => n.deps.every((d) => done.has(d)));
      if (!ready.length) { out.push(...left); break; }
      for (const n of ready) { out.push(n); done.add(n.id); }
      left = left.filter((n) => !done.has(n.id));
    }
    return out;
  }

  async function key(ws, provider) {
    const i = await store.getIntegration(ws, provider);
    if (!i?.secretEnc) throw new StepError(`Falta conectar ${provider} en Conexiones.`);
    try { return vault.decrypt(i.secretEnc); } catch { throw new StepError(`No se pudo leer la llave de ${provider}. Vuelve a capturarla en Conexiones.`); }
  }

  async function runOne(id) {
    let p = await store.getProductionById(id);
    if (!p || !['queued', 'running'].includes(p.status)) return;
    const ws = p.workspaceId;
    const dir = dirOf(id);
    await mkdir(dir, { recursive: true });
    await store.updateProduction(id, { status: 'running', startedAt: p.startedAt || new Date().toISOString(), error: null, waitingReason: null });
    const campaign = p.campaignId ? await store.getCampaign(ws, p.campaignId) : null;
    const channel = p.channelId ? await store.getChannel(ws, p.channelId) : null;
    const data = p.data || {};
    if (!data.previousTitles && campaign) {
      data.previousTitles = (await store.listProductions(ws, { limit: 40 }))
        .filter((x) => x.campaignId === campaign.id && x.id !== id && x.title).map((x) => x.title).slice(0, 20);
    }
    let costTotal = p.costTotal;
    const stepsById = new Map(p.steps.map((s) => [s.nodeId, s]));

    for (const node of order(upgradeNodes(p.nodes))) {
      const step = stepsById.get(node.id);
      if (!step || step.status === 'done' || step.status === 'skipped') continue;
      const fresh = await store.getProductionById(id);
      if (fresh.status === 'canceled') return;
      if (step.status === 'waiting') { await store.updateStep(id, node.id, { status: 'done', finishedAt: new Date().toISOString() }); continue; }
      const exec = EXECUTORS[node.type];
      if (!exec) { await store.updateStep(id, node.id, { status: 'skipped', summary: 'Tipo de paso sin ejecución automática.' }); continue; }

      await store.updateProduction(id, { currentStep: node.name });
      const ctx = {
        node, campaign, channel, data, f: fetchImpl, pollMs,
        get production() { return p; },
        assertActive: async () => {
          if ((await store.getProductionById(id))?.status === 'canceled') throw new StepError('Producción cancelada.');
        },
        file: (rel) => path.join(dir, rel),
        key: (provider) => key(ws, provider),
        save: () => store.updateProduction(id, { data }),
        setProduction: async (patch) => { await store.updateProduction(id, patch); p = { ...p, ...patch }; },
        charge: async (usd) => {
          if (!usd) return;
          const v = Math.round(usd * 10000) / 10000;
          costTotal += v;
          await store.updateProduction(id, { costDelta: v });
          await store.updateStep(id, node.id, { costDelta: v });
        },
        checkBudget: async (usd) => {
          if (costTotal + usd > p.costLimit + 1e-9) {
            throw new BudgetError(`Se alcanzó el límite de costo de la pieza ($${p.costLimit.toFixed(2)} USD; llevaba $${costTotal.toFixed(2)}). Sube el límite y reintenta.`);
          }
        },
        references: async () => {
          const v = p.settings?.visual || campaign?.visual || {};
          const out = [];
          for (const r of (v.refs || []).slice(0, 3)) {
            try {
              const buf = await readFile(path.join(dataDir, 'campaigns', String(p.campaignId), 'refs', r.file));
              out.push({ kind: r.kind, mime: r.mime, data: buf.toString('base64') });
            } catch { /* referencia borrada: se omite */ }
          }
          return out;
        },
        youtube: async () => {
          if (!p.channelId) throw new StepError('La campaña no tiene canal.');
          const oauth = await store.getChannelOAuth(ws, p.channelId);
          if (!oauth?.oauthEnc) throw new StepError(`El canal «${channel?.name}» no está conectado con YouTube.`);
          const g = await store.getIntegration(ws, 'google_oauth');
          if (!g?.secretEnc) throw new StepError('Falta el cliente de Google Cloud en Conexiones.');
          return {
            tokens: JSON.parse(vault.decrypt(oauth.oauthEnc)),
            client: { clientId: g.config.clientId, clientSecret: vault.decrypt(g.secretEnc) },
            save: (t) => store.updateChannelSync(ws, p.channelId, { oauthEnc: vault.encrypt(JSON.stringify(t)) })
          };
        }
      };

      const maxAttempts = (Number(node.retries) || 0) + 1;
      let attempt = 0, result = null, error = null;
      while (attempt < maxAttempts) {
        attempt++;
        await store.updateStep(id, node.id, { status: 'running', attempts: (step.attempts || 0) + attempt, startedAt: new Date().toISOString(), error: null });
        try {
          result = await exec(ctx);
          error = null;
          break;
        } catch (err) {
          error = err;
          log.error?.(`Producción ${id} · ${node.name} (intento ${attempt}):`, err.message);
          const permanent = err instanceof BudgetError || (err instanceof StepError && !err.retryable) || (err.status && [400, 401, 403, 404].includes(err.status));
          if (permanent) break;
          if (attempt < maxAttempts) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        }
      }
      await store.updateProduction(id, { data });

      if (error) {
        if ((await store.getProductionById(id))?.status === 'canceled') {
          await store.updateStep(id, node.id, { status: 'failed', error: 'Cancelado', finishedAt: new Date().toISOString() });
          return;
        }
        await store.updateStep(id, node.id, { status: 'failed', error: error.message, finishedAt: new Date().toISOString() });
        if (node.onfail === 'Solicitar revisión manual' && !(error instanceof BudgetError)) {
          await store.updateProduction(id, { status: 'awaiting_approval', waitingReason: `Falló «${node.name}»: ${error.message} Puedes reintentar o continuar sin este paso.` });
        } else {
          await store.updateProduction(id, { status: 'failed', error: `«${node.name}»: ${error.message}`, finishedAt: new Date().toISOString(), currentStep: node.name });
        }
        return;
      }

      const now = new Date().toISOString();
      if (node.approval && !result.skipped) {
        await store.updateStep(id, node.id, { status: 'waiting', summary: result.summary, finishedAt: now });
        await store.updateProduction(id, { status: 'awaiting_approval', waitingReason: `Revisa el resultado de «${node.name}» y aprueba para continuar.` });
        return;
      }
      await store.updateStep(id, node.id, { status: result.skipped ? 'skipped' : 'done', summary: result.summary, finishedAt: now });
    }
    await store.updateProduction(id, { status: 'done', currentStep: null, waitingReason: null, finishedAt: new Date().toISOString() });
  }

  async function loop() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        for (const id of await store.listActiveProductions()) {
          try { await runOne(id); } catch (err) {
            log.error?.(`Producción ${id}:`, err);
            await store.updateProduction(id, { status: 'failed', error: 'Error interno: ' + err.message, finishedAt: new Date().toISOString() }).catch(() => {});
          }
        }
      } while (again);
    } finally { busy = false; }
  }

  const engine = {
    dirOf,
    kick() { setImmediate(() => { loop().catch((e) => log.error?.('Motor de producción:', e)); }); },
    /** Al arrancar: las piezas que estaban corriendo vuelven a la cola y sus pasos interrumpidos se repiten. */
    async resume() {
      for (const id of await store.listActiveProductions()) {
        const p = await store.getProductionById(id);
        for (const s of p.steps.filter((x) => x.status === 'running')) await store.updateStep(id, s.nodeId, { status: 'pending' });
        await store.updateProduction(id, { status: 'queued' });
      }
      engine.kick();
    },
    async approve(ws, id, userId) {
      const p = await store.getProduction(ws, id);
      if (!p || p.status !== 'awaiting_approval') return null;
      for (const s of p.steps.filter((x) => x.status === 'failed')) await store.updateStep(id, s.nodeId, { status: 'skipped', summary: 'Omitido al continuar sin este paso.' });
      await store.updateProduction(id, { status: 'queued', approvedBy: userId, waitingReason: null });
      engine.kick();
      return store.getProduction(ws, id);
    },
    async retry(ws, id, { costLimit } = {}) {
      const p = await store.getProduction(ws, id);
      if (!p || !['failed', 'awaiting_approval', 'canceled'].includes(p.status)) return null;
      for (const s of p.steps.filter((x) => ['failed', 'running'].includes(x.status))) await store.updateStep(id, s.nodeId, { status: 'pending', error: null });
      await store.updateProduction(id, { status: 'queued', error: null, waitingReason: null, finishedAt: null, ...(costLimit ? { costLimit } : {}) });
      engine.kick();
      return store.getProduction(ws, id);
    },
    async cancel(ws, id) {
      const p = await store.getProduction(ws, id);
      if (!p || ['done', 'canceled'].includes(p.status)) return null;
      await store.updateProduction(id, { status: 'canceled', finishedAt: new Date().toISOString(), waitingReason: null });
      return store.getProduction(ws, id);
    },
    idle: () => !busy
  };
  return engine;
}
