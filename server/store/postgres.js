import { readdir, readFile } from 'node:fs/promises';
import { DEMO_CHANNELS, DEMO_CAMPAIGNS } from './seed.js';
import { ConflictError, NotFoundError } from './errors.js';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

const toProject = (r) => ({
  id: Number(r.id), channelId: r.channel_id ? Number(r.channel_id) : null, title: r.title, data: r.data || {}, status: r.status, task: r.task, error: r.error,
  costTotal: Number(r.cost_total), createdBy: r.created_by ? Number(r.created_by) : null, createdByName: r.created_by_name || null,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString()
});
const toJob = (r) => ({
  id: Number(r.id), projectId: Number(r.project_id), scene: r.scene, prompt: r.prompt, status: r.status, attempts: r.attempts, error: r.error,
  claimedAt: r.claimed_at?.toISOString() || null, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString()
});

const CAMPAIGN_COLUMNS = {
  channelId: 'channel_id', name: 'name', niche: 'niche', references: '"references"', format: 'format', days: 'days', time: 'time',
  budgetMonthly: 'budget_monthly', maxPerPiece: 'max_per_piece', scriptTool: 'script_tool', clipsTool: 'clips_tool',
  instructions: 'instructions', autoPublish: 'auto_publish', status: 'status', metrics: 'metrics', visual: 'visual', autopilot: 'autopilot'
};

const CAMPAIGN_SELECT = `
  SELECT c.id, c.channel_id, c.name, c.niche, c."references", c.format, c.days, c.time, c.budget_monthly, c.max_per_piece,
         c.script_tool, c.clips_tool, c.instructions, c.auto_publish, c.status, c.metrics, c.is_demo, c.visual, c.autopilot, c.created_at, c.updated_at,
         COALESCE((SELECT max(version) FROM workflow_versions w WHERE w.campaign_id = c.id), 0) AS workflow_version
  FROM campaigns c`;

const toCampaign = (r) => ({
  id: Number(r.id), channelId: Number(r.channel_id), name: r.name, niche: r.niche, references: r.references, format: r.format,
  days: r.days, time: r.time, budgetMonthly: Number(r.budget_monthly), maxPerPiece: Number(r.max_per_piece),
  scriptTool: r.script_tool, clipsTool: r.clips_tool, instructions: r.instructions, autoPublish: r.auto_publish,
  status: r.status, metrics: r.metrics, isDemo: r.is_demo, visual: r.visual || {}, autopilot: r.autopilot || {}, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  workflowVersion: Number(r.workflow_version)
});
const iso = (d) => (d ? d.toISOString() : null);
const toChannel = (r) => ({
  id: Number(r.id), name: r.name, niche: r.niche, mark: r.mark, theme: r.theme, provider: r.provider,
  isDemo: r.is_demo, metrics: r.metrics, createdAt: iso(r.created_at),
  externalId: r.external_id || null, handle: r.handle || null, thumbnailUrl: r.thumbnail_url || null,
  connected: Boolean(r.oauth_enc), connectedAt: iso(r.connected_at), lastSyncedAt: iso(r.last_synced_at), lastError: r.last_error || null
});
const toIntegration = (r) => ({
  provider: r.provider, config: r.config, secretHint: r.secret_hint, status: r.status, lastCheckedAt: iso(r.last_checked_at),
  lastError: r.last_error, accountLabel: r.account_label, updatedAt: iso(r.updated_at), updatedBy: r.updated_by_name || null
});


const PROD_COLUMNS = {
  status: 'status', title: 'title', topic: 'topic', currentStep: 'current_step', waitingReason: 'waiting_reason', error: 'error',
  data: 'data', youtubeVideoId: 'youtube_video_id', approvedBy: 'approved_by', startedAt: 'started_at', finishedAt: 'finished_at', costLimit: 'cost_limit'
};
const STEP_COLUMNS = { status: 'status', attempts: 'attempts', summary: 'summary', error: 'error', startedAt: 'started_at', finishedAt: 'finished_at' };
const toStep = (r) => ({
  nodeId: r.node_id, position: r.position, name: r.name, type: r.type, tool: r.tool, status: r.status, attempts: r.attempts,
  cost: Number(r.cost), summary: r.summary, error: r.error, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at)
});
const toProduction = (r) => ({
  id: Number(r.id), workspaceId: Number(r.workspace_id), campaignId: r.campaign_id ? Number(r.campaign_id) : null,
  channelId: r.channel_id ? Number(r.channel_id) : null, workflowVersion: r.workflow_version, nodes: r.nodes, topic: r.topic, title: r.title,
  status: r.status, targetSeconds: r.target_seconds, settings: r.settings, costLimit: Number(r.cost_limit), costTotal: Number(r.cost_total),
  currentStep: r.current_step, waitingReason: r.waiting_reason, error: r.error, data: r.data, youtubeVideoId: r.youtube_video_id,
  createdBy: r.created_by ? Number(r.created_by) : null, createdByName: r.created_by_name || null, campaignName: r.campaign_name || null,
  channelName: r.channel_name || null, stepsDone: r.steps_done !== undefined ? Number(r.steps_done) : undefined,
  stepsTotal: r.steps_total !== undefined ? Number(r.steps_total) : undefined,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), startedAt: iso(r.started_at), finishedAt: iso(r.finished_at)
});
const PROD_SELECT = `
  SELECT p.*, u.name AS created_by_name, c.name AS campaign_name, ch.name AS channel_name,
         (SELECT count(*) FROM production_steps s WHERE s.production_id = p.id AND s.status IN ('done', 'skipped')) AS steps_done,
         (SELECT count(*) FROM production_steps s WHERE s.production_id = p.id) AS steps_total
  FROM productions p LEFT JOIN users u ON u.id = p.created_by LEFT JOIN campaigns c ON c.id = p.campaign_id LEFT JOIN channels ch ON ch.id = p.channel_id`;

/** Almacén en PostgreSQL. El controlador `pg` se carga solo aquí, para que pruebas y modo demo no lo necesiten. */
export async function createPostgresStore(connectionString) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
  pool.on('error', (err) => console.error('PostgreSQL:', err.message));
  const q = (text, params) => pool.query(text, params);

  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedWorkspace(client, workspaceId) {
    const chIds = [];
    for (const ch of DEMO_CHANNELS) {
      const { rows } = await client.query(
        `INSERT INTO channels (workspace_id, name, niche, mark, theme, is_demo, metrics) VALUES ($1,$2,$3,$4,$5,true,$6) RETURNING id`,
        [workspaceId, ch.name, ch.niche, ch.mark, ch.theme, ch.metrics]);
      chIds.push(rows[0].id);
    }
    for (const c of DEMO_CAMPAIGNS) {
      await client.query(
        `INSERT INTO campaigns (workspace_id, channel_id, name, niche, "references", format, days, time, budget_monthly, max_per_piece,
           script_tool, clips_tool, instructions, auto_publish, status, metrics, is_demo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true)`,
        [workspaceId, chIds[c.channel], c.name, c.niche, c.references, c.format, c.days, c.time, c.budgetMonthly, c.maxPerPiece,
          c.scriptTool, c.clipsTool, c.instructions, c.autoPublish, c.status, c.metrics]);
    }
  }

  return {
    kind: 'postgres',

    /** Aplica en orden las migraciones nuevas de server/migrations, cada una en su transacción, con bloqueo para no correr dos veces. */
    async migrate() {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
      await tx(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(727274)');
        await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
        const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
        for (const f of files) {
          if (done.has(f)) continue;
          await c.query(await readFile(new URL(f, MIGRATIONS_DIR), 'utf8'));
          await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
          console.log(`Migración aplicada: ${f}`);
        }
      });
    },
    async close() { await pool.end(); },

    // ── Estudio ──
    async createProject(ws, { channelId = null, title = '', data = {}, createdBy = null }) {
      const r = await q('INSERT INTO studio_projects (workspace_id, channel_id, title, data, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ws, channelId, title, data, createdBy]);
      return this.getProject(ws, Number(r.rows[0].id));
    },
    async listProjects(ws, { limit = 100 } = {}) {
      return (await q(`SELECT p.*, u.name AS created_by_name FROM studio_projects p LEFT JOIN users u ON u.id = p.created_by
                       WHERE p.workspace_id = $1 ORDER BY p.updated_at DESC LIMIT $2`, [ws, limit])).rows.map(toProject);
    },
    async getProject(ws, id) {
      const r = (await q(`SELECT p.*, u.name AS created_by_name FROM studio_projects p LEFT JOIN users u ON u.id = p.created_by
                          WHERE p.workspace_id = $1 AND p.id = $2`, [ws, id])).rows[0];
      return r ? toProject(r) : null;
    },
    async updateProject(ws, id, patch) {
      const cols = { channelId: 'channel_id', title: 'title', data: 'data', status: 'status', task: 'task', error: 'error' };
      const keys = Object.keys(cols).filter((k) => patch[k] !== undefined);
      const sets = keys.map((k, i) => `${cols[k]} = $${i + 3}`);
      const vals = keys.map((k) => patch[k]);
      if (patch.costDelta) { sets.push(`cost_total = cost_total + $${keys.length + 3}`); vals.push(patch.costDelta); }
      if (!sets.length) return this.getProject(ws, id);
      await q(`UPDATE studio_projects SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [ws, id, ...vals]);
      return this.getProject(ws, id);
    },
    async deleteProject(ws, id) { return (await q('DELETE FROM studio_projects WHERE workspace_id = $1 AND id = $2', [ws, id])).rowCount > 0; },
    async resetWorkingProjects() {
      await q(`UPDATE studio_projects SET status = 'error', error = 'Se interrumpió por un reinicio del servidor. Vuelve a intentarlo.', task = NULL WHERE status = 'working'`);
    },

    async queueFlowJobs(ws, projectId, items) {
      await tx(async (c) => {
        await c.query(`UPDATE flow_jobs SET status = 'canceled', updated_at = now() WHERE project_id = $1 AND status IN ('pending', 'claimed') AND scene = ANY($2)`, [projectId, items.map((i) => i.scene)]);
        for (const it of items) await c.query('INSERT INTO flow_jobs (workspace_id, project_id, scene, prompt) VALUES ($1,$2,$3,$4)', [ws, projectId, it.scene, it.prompt]);
      });
    },
    async cancelFlowJobs(ws, projectId) {
      await q(`UPDATE flow_jobs SET status = 'canceled', updated_at = now() WHERE workspace_id = $1 AND project_id = $2 AND status IN ('pending', 'claimed')`, [ws, projectId]);
    },
    async claimFlowJob(ws, { staleMs = 10 * 60 * 1000 } = {}) {
      const r = (await q(`UPDATE flow_jobs SET status = 'claimed', claimed_at = now(), attempts = attempts + 1, updated_at = now()
                          WHERE id = (SELECT id FROM flow_jobs WHERE workspace_id = $1 AND (status = 'pending' OR (status = 'claimed' AND claimed_at < now() - ($2 || ' milliseconds')::interval))
                                      ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
                          RETURNING *`, [ws, String(staleMs)])).rows[0];
      return r ? toJob(r) : null;
    },
    async getFlowJob(ws, id) { const r = (await q('SELECT * FROM flow_jobs WHERE workspace_id = $1 AND id = $2', [ws, id])).rows[0]; return r ? toJob(r) : null; },
    async finishFlowJob(ws, id, { status, error = null }) {
      const r = (await q('UPDATE flow_jobs SET status = $3, error = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING *', [ws, id, status, error])).rows[0];
      return r ? toJob(r) : null;
    },
    async releaseFlowJob(ws, id, { refund = false } = {}) { await q(`UPDATE flow_jobs SET status = 'pending', attempts = GREATEST(0, attempts - $3), updated_at = now() WHERE workspace_id = $1 AND id = $2 AND status = 'claimed'`, [ws, id, refund ? 1 : 0]); },
    async listFlowJobs(ws, projectId) {
      return (await q(`SELECT * FROM flow_jobs WHERE workspace_id = $1 AND project_id = $2 AND status <> 'canceled' ORDER BY id`, [ws, projectId])).rows.map(toJob);
    },

    async createExtensionToken(ws, { userId, tokenHash, label }) {
      await q('INSERT INTO extension_tokens (workspace_id, user_id, token_hash, label) VALUES ($1,$2,$3,$4)', [ws, userId, tokenHash, label]);
    },
    async findExtensionToken(tokenHash) {
      const r = (await q('UPDATE extension_tokens SET last_seen = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id, workspace_id, user_id, label', [tokenHash])).rows[0];
      return r ? { id: Number(r.id), workspaceId: Number(r.workspace_id), userId: r.user_id ? Number(r.user_id) : null, label: r.label } : null;
    },
    async listExtensionTokens(ws) {
      return (await q('SELECT id, label, last_seen, created_at FROM extension_tokens WHERE workspace_id = $1 AND revoked_at IS NULL ORDER BY id DESC', [ws])).rows
        .map((r) => ({ id: Number(r.id), label: r.label, lastSeen: r.last_seen?.toISOString() || null, createdAt: r.created_at.toISOString() }));
    },
    async revokeExtensionToken(ws, id) { return (await q('UPDATE extension_tokens SET revoked_at = now() WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL', [ws, id])).rowCount > 0; },
    async health() { await q('SELECT 1'); return true; },
    async countUsers() { return Number((await q('SELECT count(*) FROM users')).rows[0].count); },

    async createUser({ email, name, passwordHash, workspaceName, joinWorkspaceId, role: wantedRole }) {
      return tx(async (c) => {
        if ((await c.query('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email])).rowCount) {
          throw new ConflictError('Ya existe un usuario con ese correo.');
        }
        const user = (await c.query('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id, email, name',
          [email, name, passwordHash])).rows[0];
        let workspace;
        if (joinWorkspaceId) {
          workspace = (await c.query('SELECT id, name FROM workspaces WHERE id = $1', [joinWorkspaceId])).rows[0];
          if (!workspace) throw new NotFoundError('Espacio de trabajo no encontrado.');
        } else {
          workspace = (await c.query('INSERT INTO workspaces (name) VALUES ($1) RETURNING id, name', [workspaceName || 'Mi espacio de trabajo'])).rows[0];
          await seedWorkspace(c, workspace.id);
        }
        const hasMembers = (await c.query('SELECT 1 FROM memberships WHERE workspace_id = $1', [workspace.id])).rowCount > 0;
        const role = !hasMembers ? 'owner' : wantedRole || 'editor';
        await c.query('INSERT INTO memberships (user_id, workspace_id, role) VALUES ($1,$2,$3)', [user.id, workspace.id, role]);
        return { user: { id: Number(user.id), email: user.email, name: user.name }, workspace: { id: Number(workspace.id), name: workspace.name, role } };
      });
    },
    async findUserByEmail(email) {
      const r = (await q('SELECT id, email, name, password_hash FROM users WHERE lower(email) = lower($1)', [email])).rows[0];
      return r ? { id: Number(r.id), email: r.email, name: r.name, passwordHash: r.password_hash } : null;
    },
    async setPassword(userId, passwordHash) {
      await tx(async (c) => {
        const r = await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
        if (!r.rowCount) throw new NotFoundError('Usuario no encontrado.');
        await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      });
    },
    async touchLogin(userId) { await q('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]); },
    async listWorkspaces() {
      return (await q(`SELECT w.id, w.name, count(m.user_id)::int AS members FROM workspaces w
                       LEFT JOIN memberships m ON m.workspace_id = w.id GROUP BY w.id ORDER BY w.id`)).rows
        .map((r) => ({ id: Number(r.id), name: r.name, members: r.members }));
    },
    async defaultWorkspaceFor(userId) {
      const r = (await q(`SELECT w.id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
                          WHERE m.user_id = $1 ORDER BY m.created_at LIMIT 1`, [userId])).rows[0];
      return r ? { id: Number(r.id), name: r.name, role: r.role } : null;
    },

    async listMembers(ws) {
      return (await q(`SELECT u.id, u.name, u.email, m.role, u.created_at, u.last_login_at FROM memberships m
                       JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 ORDER BY u.id`, [ws])).rows
        .map((r) => ({ id: Number(r.id), name: r.name, email: r.email, role: r.role, createdAt: r.created_at.toISOString(), lastLoginAt: r.last_login_at?.toISOString() || null }));
    },
    async setMemberRole(ws, userId, role) {
      const ok = await tx(async (c) => {
        const owners = (await c.query(`SELECT user_id FROM memberships WHERE workspace_id = $1 AND role = 'owner' FOR UPDATE`, [ws])).rows.map((r) => Number(r.user_id));
        const m = (await c.query('SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2', [ws, userId])).rows[0];
        if (!m) return false;
        if (m.role === 'owner' && role !== 'owner' && owners.length === 1) throw new ConflictError('El espacio debe conservar al menos un propietario.');
        await c.query('UPDATE memberships SET role = $3 WHERE workspace_id = $1 AND user_id = $2', [ws, userId, role]);
        return true;
      });
      return ok ? (await this.listMembers(ws)).find((x) => x.id === userId) : null;
    },
    async removeMember(ws, userId) {
      return tx(async (c) => {
        const owners = (await c.query(`SELECT user_id FROM memberships WHERE workspace_id = $1 AND role = 'owner' FOR UPDATE`, [ws])).rows.map((r) => Number(r.user_id));
        const m = (await c.query('SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2', [ws, userId])).rows[0];
        if (!m) return false;
        if (m.role === 'owner' && owners.length === 1) throw new ConflictError('El espacio debe conservar al menos un propietario.');
        await c.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [ws, userId]);
        await c.query('DELETE FROM sessions WHERE workspace_id = $1 AND user_id = $2', [ws, userId]);
        await c.query('DELETE FROM users WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1)', [userId]);
        return true;
      });
    },

    async createSession({ tokenHash, userId, workspaceId, expiresAt, userAgent, ip }) {
      await q('INSERT INTO sessions (token_hash, user_id, workspace_id, expires_at, user_agent, ip) VALUES ($1,$2,$3,$4,$5,$6)',
        [tokenHash, userId, workspaceId, expiresAt, userAgent?.slice(0, 300) || null, ip || null]);
    },
    async getSession(tokenHash) {
      const r = (await q(`SELECT s.expires_at, u.id AS user_id, u.email, u.name, w.id AS workspace_id, w.name AS workspace_name, m.role
                          FROM sessions s JOIN users u ON u.id = s.user_id JOIN workspaces w ON w.id = s.workspace_id
                          JOIN memberships m ON m.user_id = s.user_id AND m.workspace_id = s.workspace_id
                          WHERE s.token_hash = $1 AND s.expires_at > now()`, [tokenHash])).rows[0];
      if (!r) return null;
      return {
        user: { id: Number(r.user_id), email: r.email, name: r.name },
        workspace: { id: Number(r.workspace_id), name: r.workspace_name, role: r.role },
        expiresAt: r.expires_at.toISOString()
      };
    },
    async deleteSession(tokenHash) { await q('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]); },
    async purgeExpiredSessions() { await q('DELETE FROM sessions WHERE expires_at <= now()'); },

    async listChannels(ws) { return (await q('SELECT * FROM channels WHERE workspace_id = $1 ORDER BY id', [ws])).rows.map(toChannel); },
    async getChannel(ws, id) { const r = (await q('SELECT * FROM channels WHERE workspace_id = $1 AND id = $2', [ws, id])).rows[0]; return r ? toChannel(r) : null; },

    async createChannel(ws, { name, niche, mark, theme }) {
      const r = (await q('INSERT INTO channels (workspace_id, name, niche, mark, theme) VALUES ($1,$2,$3,$4,$5) RETURNING *', [ws, name, niche, mark, theme])).rows[0];
      return toChannel(r);
    },
    /** Borra campañas de ejemplo (y sus flujos) y canales de ejemplo vacíos; los que tienen campañas del equipo se conservan sin métricas simuladas. */
    async clearDemoData(ws) {
      return tx(async (c) => {
        const campaigns = (await c.query('DELETE FROM campaigns WHERE workspace_id = $1 AND is_demo', [ws])).rowCount;
        const channels = (await c.query(`DELETE FROM channels ch WHERE ch.workspace_id = $1 AND ch.is_demo
                                         AND NOT EXISTS (SELECT 1 FROM campaigns x WHERE x.channel_id = ch.id)`, [ws])).rowCount;
        const keptChannels = (await c.query(`UPDATE channels SET is_demo = false, metrics = '{}'::jsonb WHERE workspace_id = $1 AND is_demo`, [ws])).rowCount;
        return { campaigns, channels, keptChannels };
      });
    },

    // ── Conexiones ──
    async listIntegrations(ws) {
      return (await q(`SELECT i.*, u.name AS updated_by_name FROM integrations i LEFT JOIN users u ON u.id = i.updated_by
                       WHERE i.workspace_id = $1 ORDER BY i.provider`, [ws])).rows.map(toIntegration);
    },
    async getIntegration(ws, provider) {
      const r = (await q('SELECT * FROM integrations WHERE workspace_id = $1 AND provider = $2', [ws, provider])).rows[0];
      return r ? { ...toIntegration(r), secretEnc: r.secret_enc } : null;
    },
    async saveIntegration(ws, provider, { config = {}, secretEnc, secretHint, status = 'connected', lastError = null, accountLabel = null, userId }) {
      await q(`INSERT INTO integrations (workspace_id, provider, config, secret_enc, secret_hint, status, last_error, account_label, updated_by, last_checked_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), now())
               ON CONFLICT (workspace_id, provider) DO UPDATE SET config = EXCLUDED.config,
                 secret_enc = COALESCE(EXCLUDED.secret_enc, integrations.secret_enc), secret_hint = COALESCE(EXCLUDED.secret_hint, integrations.secret_hint),
                 status = EXCLUDED.status, last_error = EXCLUDED.last_error, account_label = EXCLUDED.account_label,
                 updated_by = EXCLUDED.updated_by, last_checked_at = now(), updated_at = now()`,
        [ws, provider, config, secretEnc || null, secretHint || null, status, lastError, accountLabel, userId || null]);
      return (await this.listIntegrations(ws)).find((i) => i.provider === provider);
    },
    async markIntegration(ws, provider, { status, lastError = null, accountLabel }) {
      await q(`UPDATE integrations SET status = $3, last_error = $4, account_label = COALESCE($5, account_label), last_checked_at = now()
               WHERE workspace_id = $1 AND provider = $2`, [ws, provider, status, lastError, accountLabel ?? null]);
      return (await this.listIntegrations(ws)).find((i) => i.provider === provider) || null;
    },
    async deleteIntegration(ws, provider) {
      return (await q('DELETE FROM integrations WHERE workspace_id = $1 AND provider = $2', [ws, provider])).rowCount > 0;
    },

    /** Vincula un canal de YouTube autorizado: al canal indicado, al que ya tenga ese ID externo o a uno nuevo. */
    async connectChannel(ws, { channelId, externalId, name, handle, thumbnailUrl, metrics, oauthEnc, userId }) {
      return tx(async (c) => {
        const byExternal = (await c.query(`SELECT id, name FROM channels WHERE workspace_id = $1 AND provider = 'youtube' AND external_id = $2`, [ws, externalId])).rows[0];
        let id = channelId;
        if (id) {
          const target = (await c.query('SELECT id FROM channels WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, id])).rows[0];
          if (!target) throw new NotFoundError('Canal no encontrado.');
          if (byExternal && Number(byExternal.id) !== id) throw new ConflictError(`Ese canal de YouTube ya está conectado como «${byExternal.name}».`);
        } else {
          id = byExternal ? Number(byExternal.id) : null;
        }
        const mark = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'YT';
        if (id) {
          await c.query(`UPDATE channels SET external_id = $3, handle = $4, thumbnail_url = $5, metrics = $6, oauth_enc = $7, connected_at = now(),
                           connected_by = $8, last_synced_at = now(), last_error = NULL, is_demo = false,
                           name = CASE WHEN is_demo OR external_id IS NOT NULL THEN $9 ELSE name END
                         WHERE workspace_id = $1 AND id = $2`, [ws, id, externalId, handle, thumbnailUrl, metrics, oauthEnc, userId, name]);
        } else {
          id = Number((await c.query(`INSERT INTO channels (workspace_id, name, mark, provider, external_id, handle, thumbnail_url, metrics, oauth_enc, connected_at, connected_by, last_synced_at)
                                      VALUES ($1,$2,$3,'youtube',$4,$5,$6,$7,$8, now(), $9, now()) RETURNING id`,
            [ws, name, mark, externalId, handle, thumbnailUrl, metrics, oauthEnc, userId])).rows[0].id);
        }
        return toChannel((await c.query('SELECT * FROM channels WHERE id = $1', [id])).rows[0]);
      });
    },
    async getChannelOAuth(ws, channelId) {
      const r = (await q('SELECT oauth_enc, external_id FROM channels WHERE workspace_id = $1 AND id = $2', [ws, channelId])).rows[0];
      return r ? { oauthEnc: r.oauth_enc, externalId: r.external_id } : null;
    },
    async updateChannelSync(ws, channelId, { name, handle, thumbnailUrl, metrics, lastError = null, oauthEnc }) {
      const r = (await q(`UPDATE channels SET name = COALESCE($3, name), handle = COALESCE($4, handle), thumbnail_url = COALESCE($5, thumbnail_url),
                            metrics = COALESCE($6, metrics), last_error = $7, oauth_enc = COALESCE($8, oauth_enc),
                            last_synced_at = CASE WHEN $7::text IS NULL THEN now() ELSE last_synced_at END
                          WHERE workspace_id = $1 AND id = $2 RETURNING *`,
        [ws, channelId, name ?? null, handle ?? null, thumbnailUrl ?? null, metrics ?? null, lastError, oauthEnc ?? null])).rows[0];
      return r ? toChannel(r) : null;
    },
    async disconnectChannel(ws, channelId) {
      const r = (await q(`UPDATE channels SET oauth_enc = NULL, external_id = NULL, connected_at = NULL, connected_by = NULL, last_error = NULL, metrics = '{}'::jsonb
                          WHERE workspace_id = $1 AND id = $2 RETURNING *`, [ws, channelId])).rows[0];
      return r ? toChannel(r) : null;
    },

    // ── Producción ──
    async createProduction(ws, { campaignId, channelId, workflowVersion, nodes, topic = '', targetSeconds, settings = {}, costLimit, createdBy }) {
      const id = await tx(async (c) => {
        const pid = Number((await c.query(`INSERT INTO productions (workspace_id, campaign_id, channel_id, workflow_version, nodes, topic, target_seconds, settings, cost_limit, created_by)
                                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [ws, campaignId, channelId, workflowVersion, JSON.stringify(nodes), topic, targetSeconds, settings, costLimit, createdBy])).rows[0].id);
        let i = 0;
        for (const n of nodes) {
          await c.query('INSERT INTO production_steps (production_id, node_id, position, name, type, tool) VALUES ($1,$2,$3,$4,$5,$6)', [pid, n.id, i++, n.name, n.type, n.tool]);
        }
        return pid;
      });
      return this.getProduction(ws, id);
    },
    async listProductions(ws, { limit = 50 } = {}) {
      return (await q(`${PROD_SELECT} WHERE p.workspace_id = $1 ORDER BY p.created_at DESC LIMIT $2`, [ws, limit])).rows
        .map((r) => { const p = toProduction(r); delete p.data; delete p.nodes; return p; });
    },
    async getProduction(ws, id) {
      const r = (await q(`${PROD_SELECT} WHERE p.workspace_id = $1 AND p.id = $2`, [ws, id])).rows[0];
      if (!r) return null;
      const steps = (await q('SELECT * FROM production_steps WHERE production_id = $1 ORDER BY position', [id])).rows.map(toStep);
      return { ...toProduction(r), steps };
    },
    async getProductionById(id) {
      const r = (await q(`${PROD_SELECT} WHERE p.id = $1`, [id])).rows[0];
      return r ? this.getProduction(Number(r.workspace_id), id) : null;
    },
    async listActiveProductions() {
      return (await q(`SELECT id FROM productions WHERE status IN ('queued', 'running') ORDER BY created_at`)).rows.map((r) => Number(r.id));
    },
    async updateProduction(id, patch) {
      const keys = Object.keys(PROD_COLUMNS).filter((k) => patch[k] !== undefined);
      const sets = keys.map((k, i) => `${PROD_COLUMNS[k]} = $${i + 2}`);
      const vals = keys.map((k) => (k === 'data' ? JSON.stringify(patch[k]) : patch[k]));
      if (patch.costDelta) { sets.push(`cost_total = cost_total + $${vals.length + 2}`); vals.push(patch.costDelta); }
      if (!sets.length) return;
      await q(`UPDATE productions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [id, ...vals]);
    },
    async updateStep(productionId, nodeId, patch) {
      const keys = Object.keys(STEP_COLUMNS).filter((k) => patch[k] !== undefined);
      const sets = keys.map((k, i) => `${STEP_COLUMNS[k]} = $${i + 3}`);
      const vals = keys.map((k) => patch[k]);
      if (patch.costDelta) { sets.push(`cost = cost + $${vals.length + 3}`); vals.push(patch.costDelta); }
      if (!sets.length) return;
      await q(`UPDATE production_steps SET ${sets.join(', ')} WHERE production_id = $1 AND node_id = $2`, [productionId, nodeId, ...vals]);
    },

    async listCampaigns(ws) { return (await q(`${CAMPAIGN_SELECT} WHERE c.workspace_id = $1 ORDER BY c.id`, [ws])).rows.map(toCampaign); },
    async getCampaign(ws, id) { const r = (await q(`${CAMPAIGN_SELECT} WHERE c.workspace_id = $1 AND c.id = $2`, [ws, id])).rows[0]; return r ? toCampaign(r) : null; },
    async createCampaign(ws, data) {
      const keys = Object.keys(CAMPAIGN_COLUMNS).filter((k) => data[k] !== undefined);
      const cols = keys.map((k) => CAMPAIGN_COLUMNS[k]);
      const { rows } = await q(`INSERT INTO campaigns (workspace_id, ${cols.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
        [ws, ...keys.map((k) => data[k])]);
      return this.getCampaign(ws, Number(rows[0].id));
    },
    async updateCampaign(ws, id, patch) {
      const keys = Object.keys(CAMPAIGN_COLUMNS).filter((k) => patch[k] !== undefined);
      if (!keys.length) return this.getCampaign(ws, id);
      const sets = keys.map((k, i) => `${CAMPAIGN_COLUMNS[k]} = $${i + 3}`);
      const r = await q(`UPDATE campaigns SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`,
        [ws, id, ...keys.map((k) => patch[k])]);
      return r.rowCount ? this.getCampaign(ws, id) : null;
    },

    async getWorkflow(ws, campaignId) {
      if (!(await q('SELECT 1 FROM campaigns WHERE workspace_id = $1 AND id = $2', [ws, campaignId])).rowCount) return null;
      const r = (await q(`SELECT v.version, v.nodes, v.created_at, u.name AS saved_by FROM workflow_versions v
                          LEFT JOIN users u ON u.id = v.created_by WHERE v.campaign_id = $1 ORDER BY v.version DESC LIMIT 1`, [campaignId])).rows[0];
      if (!r) return { version: 0, nodes: null, savedAt: null, savedBy: null };
      return { version: r.version, nodes: r.nodes, savedAt: r.created_at.toISOString(), savedBy: r.saved_by };
    },
    async saveWorkflow(ws, campaignId, { nodes, userId, baseVersion }) {
      const result = await tx(async (c) => {
        const camp = await c.query('SELECT id FROM campaigns WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [ws, campaignId]);
        if (!camp.rowCount) throw new NotFoundError('Campaña no encontrada.');
        // jsonb reordena las claves: la comparación se hace en la base, no como texto.
        const last = (await c.query('SELECT version, nodes = $2::jsonb AS same FROM workflow_versions WHERE campaign_id = $1 ORDER BY version DESC LIMIT 1',
          [campaignId, JSON.stringify(nodes)])).rows[0];
        const current = last ? last.version : 0;
        if (baseVersion !== undefined && baseVersion !== current) {
          throw new ConflictError('Alguien guardó una versión más reciente de este flujo. Recarga para ver los cambios.', { currentVersion: current });
        }
        if (last?.same) return { unchanged: true };
        await c.query('INSERT INTO workflow_versions (campaign_id, version, nodes, created_by) VALUES ($1,$2,$3,$4)',
          [campaignId, current + 1, JSON.stringify(nodes), userId]);
        return { unchanged: false };
      });
      const wf = await this.getWorkflow(ws, campaignId);
      return result.unchanged ? { ...wf, unchanged: true } : wf;
    }
  };
}
