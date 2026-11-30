-- Piloto automático por campaña: produce piezas solas según días y hora, con la estrategia de canales de referencia.
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS autopilot jsonb NOT NULL DEFAULT '{}'::jsonb;
