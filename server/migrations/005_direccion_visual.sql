-- Dirección visual por campaña: tipo de visuales, estilo, personaje recurrente, qué evitar e imágenes de referencia.
ALTER TABLE campaigns ADD COLUMN visual jsonb NOT NULL DEFAULT '{}'::jsonb;
