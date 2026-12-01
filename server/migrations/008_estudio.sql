-- Estudio: cada video se arma paso a paso (referencia → guion → prompts → imágenes → voz → video → YouTube).
CREATE TABLE studio_projects (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id   bigint REFERENCES channels(id) ON DELETE SET NULL,
  title        text NOT NULL DEFAULT '',
  data         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status       text NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'error')),
  task         text,
  error        text,
  cost_total   numeric(12,4) NOT NULL DEFAULT 0,
  created_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studio_projects_ws_idx ON studio_projects (workspace_id, updated_at DESC);

-- Trabajos de imagen que hace la extensión de Chrome en Google Flow.
CREATE TABLE flow_jobs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id   bigint NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  scene        integer NOT NULL,
  prompt       text NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed', 'canceled')),
  attempts     integer NOT NULL DEFAULT 0,
  error        text,
  claimed_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flow_jobs_queue_idx ON flow_jobs (workspace_id, status, id);

-- Llaves de la extensión de Chrome (se guarda solo el hash).
CREATE TABLE extension_tokens (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      bigint REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  label        text NOT NULL DEFAULT '',
  last_seen    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
