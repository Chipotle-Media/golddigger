-- Golddigger deja de usar OpenAI: las campañas que lo tenían como herramienta de guion pasan a Claude.
-- Los flujos guardados se actualizan al leerlos (catalog.retiredTools).
UPDATE campaigns SET script_tool = 'Claude' WHERE script_tool <> 'Claude';
