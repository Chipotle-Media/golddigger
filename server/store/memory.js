import { DEMO_CHANNELS, DEMO_CAMPAIGNS } from './seed.js';
import { ConflictError, NotFoundError } from './errors.js';

/**
 * Almacén en memoria con la misma interfaz que el de PostgreSQL.
 * Se usa en las pruebas y en desarrollo local sin base de datos. Los datos se pierden al reiniciar.
 */
export function createMemoryStore() {
  let seq = 0;
  const id = () => ++seq;
  const now = () => new Date().toISOString();
  const db = { users: [], workspaces: [], memberships: [], sessions: new Map(), channels: [], campaigns: [], workflows: [], integrations: [], productions: [], steps: [], projects: [], jobs: [], extTokens: [] };
  const clone = (x) => structuredClone(x);
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name });
  const channelOut = (c) => {
    const { workspaceId, oauthEnc, ...rest } = c;
    return clone({ externalId: null, handle: null, thumbnailUrl: null, connectedAt: null, lastSyncedAt: null, lastError: null, ...rest, connected: Boolean(oauthEnc) });
  };
  const integrationOut = (i) => {
    const { workspaceId, secretEnc, updatedById, ...rest } = i;
    return clone({ ...rest, updatedBy: db.users.find((u) => u.id === updatedById)?.name || null });
  };
  const campaignOut = (c) => {
    const versions = db.workflows.filter((w) => w.campaignId === c.id);
    const { workspaceId, ...rest } = c;
    return clone({ ...rest, workflowVersion: versions.length ? Math.max(...versions.map((w) => w.version)) : 0 });
  };

  function seedWorkspace(workspaceId) {
    const chIds = DEMO_CHANNELS.map((ch) => {
      const row = { id: id(), workspaceId, provider: 'youtube', isDemo: true, createdAt: now(), ...clone(ch) };
      db.channels.push(row);
      return row.id;
    });
    for (const { channel, ...c } of DEMO_CAMPAIGNS) {
      db.campaigns.push({ id: id(), workspaceId, channelId: chIds[channel], isDemo: true, visual: {}, autopilot: {}, createdAt: now(), updatedAt: now(), ...clone(c) });
    }
  }

  return {
    kind: 'memory',
    async migrate() {},
    async close() {},

    // ── Estudio ──
    async createProject(ws, { channelId = null, title = '', data = {}, createdBy = null }) {
      const p = { id: id(), workspaceId: ws, channelId, title, data: clone(data), status: 'idle', task: null, error: null, costTotal: 0, createdBy, createdAt: now(), updatedAt: now() };
      db.projects.push(p);
      return this.getProject(ws, p.id);
    },
    async listProjects(ws) {
      return db.projects.filter((p) => p.workspaceId === ws).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map((p) => this._projOut(p));
    },
    _projOut(p) { const { workspaceId, ...rest } = p; return clone({ ...rest, createdByName: db.users.find((u) => u.id === p.createdBy)?.name || null }); },
    async getProject(ws, pid) { const p = db.projects.find((x) => x.workspaceId === ws && x.id === pid); return p ? this._projOut(p) : null; },
    async updateProject(ws, pid, patch) {
      const p = db.projects.find((x) => x.workspaceId === ws && x.id === pid);
      if (!p) return null;
      for (const k of ['channelId', 'title', 'data', 'status', 'task', 'error']) if (patch[k] !== undefined) p[k] = clone(patch[k]);
      if (patch.costDelta) p.costTotal += patch.costDelta;
      p.updatedAt = now();
      return this._projOut(p);
    },
    async deleteProject(ws, pid) { const n = db.projects.length; db.projects = db.projects.filter((x) => !(x.workspaceId === ws && x.id === pid)); db.jobs = db.jobs.filter((j) => j.projectId !== pid); return db.projects.length < n; },
    async resetWorkingProjects() { for (const p of db.projects) if (p.status === 'working') Object.assign(p, { status: 'error', task: null, error: 'Se interrumpió por un reinicio del servidor. Vuelve a intentarlo.' }); },

    async queueFlowJobs(ws, projectId, items) {
      const scenes = new Set(items.map((i) => i.scene));
      for (const j of db.jobs) if (j.projectId === projectId && scenes.has(j.scene) && ['pending', 'claimed'].includes(j.status)) j.status = 'canceled';
      for (const it of items) db.jobs.push({ id: id(), workspaceId: ws, projectId, scene: it.scene, prompt: it.prompt, status: 'pending', attempts: 0, error: null, claimedAt: null, createdAt: now(), updatedAt: now() });
    },
    async cancelFlowJobs(ws, projectId) { for (const j of db.jobs) if (j.workspaceId === ws && j.projectId === projectId && ['pending', 'claimed'].includes(j.status)) j.status = 'canceled'; },
    async claimFlowJob(ws, { staleMs = 10 * 60 * 1000 } = {}) {
      const j = db.jobs.filter((x) => x.workspaceId === ws && (x.status === 'pending' || (x.status === 'claimed' && Date.now() - Date.parse(x.claimedAt) > staleMs))).sort((a, b) => a.id - b.id)[0];
      if (!j) return null;
      Object.assign(j, { status: 'claimed', claimedAt: now(), attempts: j.attempts + 1, updatedAt: now() });
      const { workspaceId, ...rest } = j; return clone(rest);
    },
    async getFlowJob(ws, jid) { const j = db.jobs.find((x) => x.workspaceId === ws && x.id === jid); if (!j) return null; const { workspaceId, ...rest } = j; return clone(rest); },
    async finishFlowJob(ws, jid, { status, error = null }) {
      const j = db.jobs.find((x) => x.workspaceId === ws && x.id === jid);
      if (!j) return null;
      Object.assign(j, { status, error, updatedAt: now() });
      const { workspaceId, ...rest } = j; return clone(rest);
    },
    async releaseFlowJob(ws, jid, { refund = false } = {}) { const j = db.jobs.find((x) => x.workspaceId === ws && x.id === jid && x.status === 'claimed'); if (j) { j.status = 'pending'; if (refund) j.attempts = Math.max(0, (j.attempts || 0) - 1); } },
    async listFlowJobs(ws, projectId) { return db.jobs.filter((j) => j.workspaceId === ws && j.projectId === projectId && j.status !== 'canceled').map(({ workspaceId, ...r }) => clone(r)); },

    async createExtensionToken(ws, { userId, tokenHash, label }) { db.extTokens.push({ id: id(), workspaceId: ws, userId, tokenHash, label, lastSeen: null, createdAt: now(), revokedAt: null }); },
    async findExtensionToken(tokenHash) {
      const t = db.extTokens.find((x) => x.tokenHash === tokenHash && !x.revokedAt);
      if (!t) return null;
      t.lastSeen = now();
      return { id: t.id, workspaceId: t.workspaceId, userId: t.userId, label: t.label };
    },
    async listExtensionTokens(ws) { return db.extTokens.filter((t) => t.workspaceId === ws && !t.revokedAt).map((t) => ({ id: t.id, label: t.label, lastSeen: t.lastSeen, createdAt: t.createdAt })).reverse(); },
    async revokeExtensionToken(ws, tid) { const t = db.extTokens.find((x) => x.workspaceId === ws && x.id === tid && !x.revokedAt); if (!t) return false; t.revokedAt = now(); return true; },
    async health() { return true; },
    async countUsers() { return db.users.length; },

    async createUser({ email, name, passwordHash, workspaceName, joinWorkspaceId, role: wantedRole }) {
      if (db.users.some((u) => u.email === email)) throw new ConflictError('Ya existe un usuario con ese correo.');
      const user = { id: id(), email, name, passwordHash, createdAt: now(), lastLoginAt: null };
      let workspace = joinWorkspaceId ? db.workspaces.find((w) => w.id === joinWorkspaceId) : null;
      if (joinWorkspaceId && !workspace) throw new NotFoundError('Espacio de trabajo no encontrado.');
      db.users.push(user);
      if (!workspace) {
        workspace = { id: id(), name: workspaceName || 'Mi espacio de trabajo', createdAt: now() };
        db.workspaces.push(workspace);
        seedWorkspace(workspace.id);
      }
      const hasMembers = db.memberships.some((m) => m.workspaceId === workspace.id);
      const role = !hasMembers ? 'owner' : wantedRole || 'editor';
      db.memberships.push({ userId: user.id, workspaceId: workspace.id, role, createdAt: now() });
      return { user: publicUser(user), workspace: { id: workspace.id, name: workspace.name, role } };
    },
    async findUserByEmail(email) { const u = db.users.find((x) => x.email === email); return u ? clone(u) : null; },
    async setPassword(userId, passwordHash) {
      const u = db.users.find((x) => x.id === userId);
      if (!u) throw new NotFoundError('Usuario no encontrado.');
      u.passwordHash = passwordHash;
      for (const [k, s] of db.sessions) if (s.userId === userId) db.sessions.delete(k);
    },
    async touchLogin(userId) { const u = db.users.find((x) => x.id === userId); if (u) u.lastLoginAt = now(); },
    async listWorkspaces() {
      return db.workspaces.map((w) => ({ id: w.id, name: w.name, members: db.memberships.filter((m) => m.workspaceId === w.id).length }));
    },
    async defaultWorkspaceFor(userId) {
      const m = db.memberships.find((x) => x.userId === userId);
      if (!m) return null;
      const w = db.workspaces.find((x) => x.id === m.workspaceId);
      return { id: w.id, name: w.name, role: m.role };
    },

    async listMembers(ws) {
      return db.memberships.filter((m) => m.workspaceId === ws).map((m) => {
        const u = db.users.find((x) => x.id === m.userId);
        return { id: u.id, name: u.name, email: u.email, role: m.role, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt };
      }).sort((a, b) => a.id - b.id);
    },
    async setMemberRole(ws, userId, role) {
      const m = db.memberships.find((x) => x.workspaceId === ws && x.userId === userId);
      if (!m) return null;
      if (m.role === 'owner' && role !== 'owner' && db.memberships.filter((x) => x.workspaceId === ws && x.role === 'owner').length === 1) {
        throw new ConflictError('El espacio debe conservar al menos un propietario.');
      }
      m.role = role;
      return (await this.listMembers(ws)).find((x) => x.id === userId);
    },
    async removeMember(ws, userId) {
      const m = db.memberships.find((x) => x.workspaceId === ws && x.userId === userId);
      if (!m) return false;
      if (m.role === 'owner' && db.memberships.filter((x) => x.workspaceId === ws && x.role === 'owner').length === 1) {
        throw new ConflictError('El espacio debe conservar al menos un propietario.');
      }
      db.memberships.splice(db.memberships.indexOf(m), 1);
      for (const [k, sess] of db.sessions) if (sess.userId === userId && sess.workspaceId === ws) db.sessions.delete(k);
      if (!db.memberships.some((x) => x.userId === userId)) db.users = db.users.filter((u) => u.id !== userId);
      return true;
    },

    async createSession(s) { db.sessions.set(s.tokenHash, { ...s, expiresAt: new Date(s.expiresAt).toISOString() }); },
    async getSession(tokenHash) {
      const s = db.sessions.get(tokenHash);
      if (!s || new Date(s.expiresAt) <= new Date()) return null;
      const u = db.users.find((x) => x.id === s.userId);
      const m = db.memberships.find((x) => x.userId === s.userId && x.workspaceId === s.workspaceId);
      const w = db.workspaces.find((x) => x.id === s.workspaceId);
      if (!u || !m || !w) return null;
      return { user: publicUser(u), workspace: { id: w.id, name: w.name, role: m.role }, expiresAt: s.expiresAt };
    },
    async deleteSession(tokenHash) { db.sessions.delete(tokenHash); },
    async purgeExpiredSessions() { for (const [k, s] of db.sessions) if (new Date(s.expiresAt) <= new Date()) db.sessions.delete(k); },

    async listChannels(ws) { return db.channels.filter((c) => c.workspaceId === ws).map(channelOut); },
    async getChannel(ws, chId) { const c = db.channels.find((x) => x.workspaceId === ws && x.id === chId); return c ? channelOut(c) : null; },

    async createChannel(ws, { name, niche, mark, theme }) {
      const row = { id: id(), workspaceId: ws, name, niche, mark, theme, provider: 'youtube', isDemo: false, metrics: {}, createdAt: now() };
      db.channels.push(row);
      return channelOut(row);
    },
    async clearDemoData(ws) {
      const demoCamps = db.campaigns.filter((c) => c.workspaceId === ws && c.isDemo).map((c) => c.id);
      db.campaigns = db.campaigns.filter((c) => !demoCamps.includes(c.id));
      db.workflows = db.workflows.filter((w) => !demoCamps.includes(w.campaignId));
      const before = db.channels.length;
      db.channels = db.channels.filter((ch) => !(ch.workspaceId === ws && ch.isDemo && !db.campaigns.some((c) => c.channelId === ch.id)));
      let keptChannels = 0;
      for (const ch of db.channels) if (ch.workspaceId === ws && ch.isDemo) { ch.isDemo = false; ch.metrics = {}; keptChannels++; }
      return { campaigns: demoCamps.length, channels: before - db.channels.length, keptChannels };
    },

    async listIntegrations(ws) { return db.integrations.filter((i) => i.workspaceId === ws).map(integrationOut).sort((a, b) => a.provider.localeCompare(b.provider)); },
    async getIntegration(ws, provider) { const i = db.integrations.find((x) => x.workspaceId === ws && x.provider === provider); return i ? { ...integrationOut(i), secretEnc: i.secretEnc } : null; },
    async saveIntegration(ws, provider, { config = {}, secretEnc, secretHint, status = 'connected', lastError = null, accountLabel = null, userId }) {
      let i = db.integrations.find((x) => x.workspaceId === ws && x.provider === provider);
      if (!i) { i = { workspaceId: ws, provider }; db.integrations.push(i); }
      Object.assign(i, { config: clone(config), status, lastError, accountLabel, updatedById: userId || null, lastCheckedAt: now(), updatedAt: now() });
      if (secretEnc) { i.secretEnc = secretEnc; i.secretHint = secretHint; }
      return integrationOut(i);
    },
    async markIntegration(ws, provider, { status, lastError = null, accountLabel }) {
      const i = db.integrations.find((x) => x.workspaceId === ws && x.provider === provider);
      if (!i) return null;
      Object.assign(i, { status, lastError, lastCheckedAt: now() });
      if (accountLabel) i.accountLabel = accountLabel;
      return integrationOut(i);
    },
    async deleteIntegration(ws, provider) {
      const n = db.integrations.length;
      db.integrations = db.integrations.filter((x) => !(x.workspaceId === ws && x.provider === provider));
      return db.integrations.length < n;
    },
    async connectChannel(ws, { channelId, externalId, name, handle, thumbnailUrl, metrics, oauthEnc, userId }) {
      const byExternal = db.channels.find((c) => c.workspaceId === ws && c.provider === 'youtube' && c.externalId === externalId);
      let ch;
      if (channelId) {
        ch = db.channels.find((c) => c.workspaceId === ws && c.id === channelId);
        if (!ch) throw new NotFoundError('Canal no encontrado.');
        if (byExternal && byExternal.id !== channelId) throw new ConflictError(`Ese canal de YouTube ya está conectado como «${byExternal.name}».`);
      } else ch = byExternal;
      if (!ch) {
        ch = { id: id(), workspaceId: ws, niche: '', theme: '', provider: 'youtube', isDemo: false, createdAt: now(), name,
          mark: name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'YT' };
        db.channels.push(ch);
      } else if (ch.isDemo || ch.externalId) ch.name = name;
      Object.assign(ch, { externalId, handle, thumbnailUrl, metrics: clone(metrics), oauthEnc, connectedAt: now(), connectedBy: userId, lastSyncedAt: now(), lastError: null, isDemo: false });
      return channelOut(ch);
    },
    async getChannelOAuth(ws, chId) { const c = db.channels.find((x) => x.workspaceId === ws && x.id === chId); return c ? { oauthEnc: c.oauthEnc || null, externalId: c.externalId || null } : null; },
    async updateChannelSync(ws, chId, { name, handle, thumbnailUrl, metrics, lastError = null, oauthEnc }) {
      const c = db.channels.find((x) => x.workspaceId === ws && x.id === chId);
      if (!c) return null;
      if (name) c.name = name; if (handle) c.handle = handle; if (thumbnailUrl) c.thumbnailUrl = thumbnailUrl;
      if (metrics) c.metrics = clone(metrics); if (oauthEnc) c.oauthEnc = oauthEnc;
      c.lastError = lastError;
      if (!lastError) c.lastSyncedAt = now();
      return channelOut(c);
    },
    async disconnectChannel(ws, chId) {
      const c = db.channels.find((x) => x.workspaceId === ws && x.id === chId);
      if (!c) return null;
      Object.assign(c, { oauthEnc: null, externalId: null, connectedAt: null, connectedBy: null, lastError: null, metrics: {} });
      return channelOut(c);
    },

    // ── Producción ──
    async createProduction(ws, { campaignId, channelId, workflowVersion, nodes, topic = '', targetSeconds, settings = {}, costLimit, createdBy }) {
      const p = { id: id(), workspaceId: ws, campaignId, channelId, workflowVersion, nodes: clone(nodes), topic, title: '', status: 'queued', targetSeconds,
        settings: clone(settings), costLimit, costTotal: 0, currentStep: null, waitingReason: null, error: null, data: {}, youtubeVideoId: null,
        createdBy, approvedBy: null, createdAt: now(), updatedAt: now(), startedAt: null, finishedAt: null };
      db.productions.push(p);
      nodes.forEach((n, i) => db.steps.push({ productionId: p.id, nodeId: n.id, position: i, name: n.name, type: n.type, tool: n.tool, status: 'pending',
        attempts: 0, cost: 0, summary: null, error: null, startedAt: null, finishedAt: null }));
      return this.getProduction(ws, p.id);
    },
    _prodOut(p) {
      const steps = db.steps.filter((s) => s.productionId === p.id).sort((a, b) => a.position - b.position);
      const { workspaceId, ...rest } = p;
      return clone({ ...rest, workspaceId, createdByName: db.users.find((u) => u.id === p.createdBy)?.name || null,
        campaignName: db.campaigns.find((c) => c.id === p.campaignId)?.name || null, channelName: db.channels.find((c) => c.id === p.channelId)?.name || null,
        stepsDone: steps.filter((s) => s.status === 'done' || s.status === 'skipped').length, stepsTotal: steps.length,
        steps: steps.map(({ productionId, ...st }) => st) });
    },
    async listProductions(ws, { limit = 50 } = {}) {
      return db.productions.filter((p) => p.workspaceId === ws).sort((a, b) => b.id - a.id).slice(0, limit)
        .map((p) => { const o = this._prodOut(p); delete o.data; delete o.nodes; delete o.steps; return o; });
    },
    async getProduction(ws, pid) { const p = db.productions.find((x) => x.workspaceId === ws && x.id === pid); return p ? this._prodOut(p) : null; },
    async getProductionById(pid) { const p = db.productions.find((x) => x.id === pid); return p ? this._prodOut(p) : null; },
    async listActiveProductions() { return db.productions.filter((p) => ['queued', 'running'].includes(p.status)).map((p) => p.id); },
    async updateProduction(pid, patch) {
      const p = db.productions.find((x) => x.id === pid);
      if (!p) return;
      for (const k of ['status', 'title', 'topic', 'currentStep', 'waitingReason', 'error', 'data', 'youtubeVideoId', 'approvedBy', 'startedAt', 'finishedAt', 'costLimit']) {
        if (patch[k] !== undefined) p[k] = clone(patch[k]);
      }
      if (patch.costDelta) p.costTotal = Math.round((p.costTotal + patch.costDelta) * 10000) / 10000;
      p.updatedAt = now();
    },
    async updateStep(pid, nodeId, patch) {
      const st = db.steps.find((x) => x.productionId === pid && x.nodeId === nodeId);
      if (!st) return;
      for (const k of ['status', 'attempts', 'summary', 'error', 'startedAt', 'finishedAt']) if (patch[k] !== undefined) st[k] = patch[k];
      if (patch.costDelta) st.cost = Math.round((st.cost + patch.costDelta) * 10000) / 10000;
    },

    async listCampaigns(ws) { return db.campaigns.filter((c) => c.workspaceId === ws).map(campaignOut); },
    async getCampaign(ws, cId) { const c = db.campaigns.find((x) => x.workspaceId === ws && x.id === cId); return c ? campaignOut(c) : null; },
    async createCampaign(ws, data) {
      const row = { id: id(), workspaceId: ws, metrics: {}, isDemo: false, visual: {}, autopilot: {}, createdAt: now(), updatedAt: now(), ...clone(data) };
      db.campaigns.push(row);
      return campaignOut(row);
    },
    async updateCampaign(ws, cId, patch) {
      const c = db.campaigns.find((x) => x.workspaceId === ws && x.id === cId);
      if (!c) return null;
      Object.assign(c, clone(patch), { updatedAt: now() });
      return campaignOut(c);
    },

    async getWorkflow(ws, cId) {
      if (!db.campaigns.some((x) => x.workspaceId === ws && x.id === cId)) return null;
      const versions = db.workflows.filter((w) => w.campaignId === cId).sort((a, b) => b.version - a.version);
      if (!versions.length) return { version: 0, nodes: null, savedAt: null, savedBy: null };
      const v = versions[0];
      return { version: v.version, nodes: clone(v.nodes), savedAt: v.createdAt, savedBy: db.users.find((u) => u.id === v.createdBy)?.name || null };
    },
    async saveWorkflow(ws, cId, { nodes, userId, baseVersion }) {
      const current = await this.getWorkflow(ws, cId);
      if (!current) throw new NotFoundError('Campaña no encontrada.');
      if (baseVersion !== undefined && baseVersion !== current.version) {
        throw new ConflictError('Alguien guardó una versión más reciente de este flujo. Recarga para ver los cambios.', { currentVersion: current.version });
      }
      if (current.nodes && JSON.stringify(current.nodes) === JSON.stringify(nodes)) return { ...current, unchanged: true };
      const row = { campaignId: cId, version: current.version + 1, nodes: clone(nodes), createdBy: userId, createdAt: now() };
      db.workflows.push(row);
      return this.getWorkflow(ws, cId);
    }
  };
}
