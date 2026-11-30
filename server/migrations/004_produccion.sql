-- Motor de producción: cada pieza (video) y el avance de cada paso de su flujo.
CREATE TABLE productions (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id     bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id      bigint REFERENCES campaigns(id) ON DELETE SET NULL,
  channel_id       bigint REFERENCES channels(id) ON DELETE SET NULL,
  workflow_version integer NOT NULL DEFAULT 0,
  nodes            jsonb NOT NULL,                      -- copia del flujo usado (no cambia aunque se edite la campaña)
  topic            text NOT NULL DEFAULT '',
  title            text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'running', 'awaiting_approval', 'done', 'failed', 'canceled')),
  target_seconds   integer NOT NULL DEFAULT 180,
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_limit       numeric(12,2) NOT NULL DEFAULT 0,
  cost_total       numeric(12,4) NOT NULL DEFAULT 0,
  current_step     text,
  waiting_reason   text,
  error            text,
  data             jsonb NOT NULL DEFAULT '{}'::jsonb,  -- guion, escenas, archivos y metadatos generados
  youtube_video_id text,
  created_by       bigint REFERENCES users(id) ON DELETE SET NULL,
  approved_by      bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz
);
CREATE INDEX productions_workspace_idx ON productions (workspace_id, created_at DESC);
CREATE INDEX productions_status_idx ON productions (status);

CREATE TABLE production_steps (
  production_id bigint NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  node_id       text NOT NULL,
  position      integer NOT NULL DEFAULT 0,
  name          text NOT NULL,
  type          text NOT NULL,
  tool          text NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped', 'waiting')),
  attempts      integer NOT NULL DEFAULT 0,
  cost          numeric(12,4) NOT NULL DEFAULT 0,
  summary       text,
  error         text,
  started_at    timestamptz,
  finished_at   timestamptz,
  PRIMARY KEY (production_id, node_id)
);
