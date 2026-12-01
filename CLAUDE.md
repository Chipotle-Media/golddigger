# Golddigger — notas para trabajar en este repo

- Producción: https://golddigger.click (VPS Hostinger, aislado de Mila, Beto y el HUB).
- Cada push a `main` se instala solo en ~1 min: `deploy/actualizar.sh` (timer `golddigger-actualizar`) hace fast-forward, instala dependencias si cambió `package-lock.json`, corre `node --check` + `node --test`, reinicia `golddigger` y verifica `/api/health`; si falla, regresa a la versión anterior.
- Antes de subir: `npm run check && npm test`. No subir cambios que rompan pruebas.
- Node 22. Única dependencia: `pg` (se carga solo con `DATABASE_URL`, así las pruebas no la necesitan). Frontend nativo en `public/` (sin compilación).
- Datos: PostgreSQL (`server/store/postgres.js`) y almacén en memoria con la misma interfaz (`server/store/memory.js`) para pruebas/desarrollo. Cambios de esquema = archivo nuevo en `server/migrations/NNN_*.sql` (se aplica al arrancar). Toda ruta filtra por `workspace_id` de la sesión.
- `public/assets/catalog.json` es la fuente única de herramientas/opciones; el servidor valida contra él.
- Todo dato de usuario que se pinte en HTML pasa por `esc()`; CSP prohíbe scripts en línea.
- Pruebas con Postgres: `TEST_DATABASE_URL=... npm test` (borra esa base).
- Servicio en `127.0.0.1:3010` detrás de Nginx. Variables en `/opt/golddigger/.env` (no en el repo), incluida `DATABASE_URL`. Usuarios: `bash /opt/golddigger/app/deploy/admin.sh crear-usuario`. Datos persistentes futuros en `/opt/golddigger/data`.
- Interfaz en español neutro de México (tuteo). Diseño oscuro con acento rojo `#ff0033`.
- `/api/health` devuelve el commit en línea (`version`): úsalo para confirmar que un despliegue entró.
- Credenciales: siempre cifradas con `server/vault.js` (llave en `/opt/golddigger/data/secret.key`); nunca devolver llaves ni tokens al navegador (solo `secretHint`). Llamadas externas reciben `fetchImpl` para poder simularlas en pruebas.
- Motor de producción en `server/engine/` (un proceso de trabajo dentro del servidor, `runner.js`). Los pasos están en `steps.js` y los proveedores en `clients.js`. Las llamadas externas reciben `fetchImpl`. El montaje usa ffmpeg (`media.js`) y las pruebas e2e se saltan si no hay ffmpeg. Archivos en `/opt/golddigger/data/productions/<id>/`; referencias de campaña en `data/campaigns/<id>/refs/`.
- Sin OpenAI: texto con Claude, voz y música con ElevenLabs, imágenes con Gemini (`geminiImage`, Interactions API con respaldo a generateContent). Las herramientas retiradas se cambian solas con `upgradeNodes` (catalog `retiredTools`).
- Dirección visual por campaña (`campaigns.visual`). Se copia en `settings.visual` al crear la pieza.
- Piloto automático (`server/autopilot.js`, `campaigns.autopilot`) y canales de referencia (`engine/inspiration.js`, extraídos del campo `references`). La creación de piezas está en `productionStarter` (production-routes.js) y la usan la ruta y el piloto.
- Estudio (pantalla principal): `server/studio-routes.js` + `public/assets/studio.js`, tablas `studio_projects`, `flow_jobs`, `extension_tokens`. Extensión de Chrome en `extension/` (MV3, clics reales con chrome.debugger en flow.google.com; selectores por aria-label en español e inglés). Campañas y Producción siguen en el código, ocultas del menú.
- Estudio · imágenes: referencia de estilo opcional (`/style`, se adjunta a todo) y personaje automático (decidido al escribir prompts, `d.character`; su imagen es la escena 0 de la cola y se adjunta solo donde el prompt dice «main character»). La extensión pide `/jobs/:id/refs`.
