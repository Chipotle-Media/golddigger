# Golddigger Studio

Panel web para administrar canales, campañas y flujos de producción de video. Diseño oscuro con acentos rojos y marca tipográfica Golddigger, sin símbolo de reproducción ni pepita.

**Estado:** inicio de sesión, PostgreSQL y campañas/flujos guardados en el servidor ya funcionan. Ingresos, vistas y costos siguen siendo simulados, y la producción automatizada (proveedores y YouTube) es la siguiente etapa.

## Inicio rápido (local)

Requisito: Node.js 22 o superior.

```bash
npm install
npm run dev
```

Abre http://localhost:3010 y entra con `admin@golddigger.local` / `golddigger-dev`. Sin `DATABASE_URL` los datos viven en memoria y se pierden al reiniciar; para usar PostgreSQL local define `DATABASE_URL` en `.env` (ver `.env.example`).

Comprobar antes de subir: `npm run check && npm test`. Para correr además las pruebas contra PostgreSQL: `TEST_DATABASE_URL=postgresql://usuario:clave@127.0.0.1/golddigger_test npm test` (la base de pruebas se borra en cada corrida; su nombre debe contener "test").

## Despliegue automático (golddigger.click)

Funciona igual que Mila: el VPS revisa GitHub **cada minuto**. Cuando hay un commit nuevo en `main`, lo descarga (solo fast-forward), corre las pruebas, reinicia el servicio y comprueba que responda. Si las pruebas o el arranque fallan, regresa solo a la versión anterior. No hay secretos que configurar en GitHub.

Golddigger corre **aislado** de Mila, Beto y el HUB: usuario `golddigger`, carpeta `/opt/golddigger`, Node 22 propio en `/opt/golddigger/node`, servicio `golddigger` en el puerto 3010 (solo local), temporizador `golddigger-actualizar` y su propio sitio de Nginx. No modifica otros sitios, servicios ni el Node del sistema.

### Configuración única

1. **DNS (Hostinger → Dominios → golddigger.click → DNS):** registros `A` de `@` y `www` con la IP del VPS.
2. **VPS:** copia `deploy/setup-vps.sh` al servidor y ejecútalo como root: `bash setup-vps.sh`.
   La primera vez imprime una llave pública: agrégala en GitHub → repo → Settings → Deploy keys (sin permiso de escritura) y vuelve a ejecutar el script.
3. Crea la base PostgreSQL propia (`golddigger`), instala dependencias y te pide crear el primer usuario.

### Operación en el VPS

```bash
systemctl status golddigger                          # estado de la app
journalctl -u golddigger -f                          # registro en vivo de la app
journalctl -u golddigger-actualizar -n 30            # bitácora de actualizaciones
bash /opt/golddigger/app/deploy/actualizar.sh --ahora  # forzar actualización
touch /opt/golddigger/data/.pausar_actualizaciones   # pausar (borrar el archivo para reanudar)
bash /opt/golddigger/app/deploy/admin.sh crear-usuario       # nuevo usuario (entra al mismo espacio)
bash /opt/golddigger/app/deploy/admin.sh cambiar-contrasena  # restablecer contraseña
curl http://127.0.0.1:3010/api/health                # versión en línea (commit)
```

`/opt/golddigger/data` queda reservado para base de datos y archivos futuros; las actualizaciones nunca lo tocan. No edites archivos directamente en `/opt/golddigger/app`: los cambios se hacen en GitHub.

## Pantallas incluidas

- Resumen: ingresos por campaña y total, costos y margen de producción.
- Canales: alta de canales propios; filtro global por canal. Aviso para limpiar los datos de ejemplo.
- Campañas: alta, edición, pausa y editor de flujo con versiones.
- Producción: piezas de ejemplo, filtros y ficha de metadatos.
- Calendario: programación ilustrativa.
- Resultados y costos: métricas y desglose de costos simulados.
- Conexiones: llaves de Claude, Google AI (Veo y Gemini Imágenes), ElevenLabs, Pixabay y Pexels (se prueban y se guardan cifradas); cliente de Google Cloud y canales de YouTube por OAuth.
- Usuarios: equipo del panel, roles (propietario / editor), altas y bajas.

## Editor de flujo

En **Campañas → Reglas de producción**:

- Flujo separado por cada una de las tres campañas de ejemplo.
- Selección de proceso y herramienta según su función.
- Instrucciones, modelo o preset, resultado esperado y campos extra.
- Dependencias de entrada para ramificaciones y uniones.
- Incorporación, eliminación y reordenamiento visual de pasos.
- Prevención de ciclos y conexiones inválidas.
- Límites de costo por ejecución, reintentos y política de fallo configurables.
- Aprobación previa por proceso.
- Validación y simulación textual del recorrido, sin ejecutar proveedores.

Las flechas muestran dependencias; mover un paso con Antes/Después cambia su orden visual, no esas dependencias. Eliminar un paso elimina sus conexiones e indica qué procesos se deben revisar. Las herramientas y presets son opciones de diseño; no verifican disponibilidad de modelos ni credenciales. El límite sumado no es una cotización y excluye reintentos.

Los flujos y la última sección se conservan en `localStorage` con la clave `golddigger:workspace:v1`. **Esto es almacenamiento por navegador y origen, no una base de datos del servidor ni sincronización entre dispositivos.** No almacenar claves de proveedores aquí. Borrar los datos del sitio restaura la demo.

## Datos y API

PostgreSQL guarda usuarios, espacios de trabajo, sesiones, canales, campañas y versiones de flujo. Las migraciones de `server/migrations/` se aplican solas al arrancar.

| Método | Ruta | Uso |
|---|---|---|
| POST | `/api/auth/login` · `/api/auth/logout` | Abrir y cerrar sesión (cookie HttpOnly, 30 días) |
| GET | `/api/auth/me` | Usuario y espacio de trabajo actuales |
| POST | `/api/auth/password` | Cambiar contraseña (cierra las demás sesiones) |
| GET/POST | `/api/channels` | Listar y crear canales (aún sin conexión a YouTube) |
| GET/POST | `/api/users` | Usuarios del panel; solo propietarios agregan |
| PATCH/DELETE | `/api/users/:id` | Cambiar rol o quitar acceso (propietarios; siempre queda al menos uno) |
| POST | `/api/demo/clear` | Borrar datos de ejemplo (propietarios; respeta lo creado por el equipo) |
| GET/POST | `/api/campaigns` | Listar y crear campañas |
| GET/PATCH | `/api/campaigns/:id` | Leer, editar, pausar o reanudar |
| GET/PUT | `/api/campaigns/:id/workflow` | Leer el flujo y guardar una versión nueva (`baseVersion` evita pisar cambios ajenos) |

Toda ruta verifica la sesión y que el recurso pertenezca al espacio de trabajo del usuario. El servidor revalida campañas y flujos (opciones del catálogo, dependencias, ciclos, límites). Las escrituras exigen JSON del mismo origen (protección CSRF) y el inicio de sesión limita intentos por IP y correo.

### Conexiones

| Método | Ruta | Uso |
|---|---|---|
| GET | `/api/integrations` | Estado de proveedores, cliente de Google y canales |
| PUT/DELETE | `/api/integrations/:proveedor` | Guardar (tras probarla) o quitar una llave · propietarios |
| POST | `/api/integrations/:proveedor/test` | Volver a probar la llave guardada |
| PUT | `/api/integrations/google_oauth/client` | Cliente OAuth de Google Cloud (se valida con Google) · propietarios |
| POST | `/api/youtube/connect` | Inicia la autorización de un canal; `GET /api/youtube/callback` la completa |
| POST | `/api/channels/:id/sync` · `/disconnect` | Actualizar estadísticas · desconectar y revocar (propietarios) |

Llaves y tokens se cifran con AES-256-GCM. La llave maestra se crea sola en `/opt/golddigger/data/secret.key` (o se define con `GD_SECRET_KEY`): **respáldala junto con la base**; sin ella hay que volver a capturar las credenciales. Los canales conectados se actualizan cada 6 horas.

Google: publica la pantalla de consentimiento («En producción») para que los permisos no venzan a los 7 días, y solicita la auditoría de la API de YouTube para que los videos subidos por API puedan ser públicos.

## Estudio (método del video de referencia)

El **Estudio** es la pantalla principal. Sigue paso a paso el método manual (NoteGPT → GPT → Flow → ElevenLabs → editor), pero todo desde Golddigger:

1. **Referencia:** enlace y transcripción del video que funciona en el nicho.
2. **Guion nuevo:** Claude escribe uno sobre el mismo tema y con la misma estructura, con sus palabras y datos nuevos. Hay control de parecido: si coincide más del 12 %, se reescribe.
3. **Prompts:** el guion se divide en fragmentos de unas 18 palabras, sin cambiar el texto, y Claude escribe un prompt de imagen por fragmento con el estilo elegido.
4. **Imágenes:** una imagen por prompt y el botón «Iniciar». Opcionalmente se sube una **referencia de estilo visual**, que se adjunta a todas las imágenes. El **personaje se crea solo**: al escribir los prompts, la IA decide si la historia tiene un protagonista y lo describe (en el paso 3 se puede editar o quitar). Su imagen es la primera que se genera (escena 0, 1:1) y se adjunta solo a las escenas donde aparece «main character». Se puede rehacer o reemplazar subiendo una imagen propia. Se generan en **Google Flow** con la extensión de Chrome, en la cuenta del usuario (Nano Banana cuesta 0 puntos). También se pueden generar con Gemini API o subir a mano.
5. **Voz:** ElevenLabs narra el guion de corrido con marcas de tiempo y se reparte entre las imágenes.
6. **Video:** imágenes con movimiento suave, voz, música opcional y subtítulos, a 1080p (o 1080×1920).
7. **YouTube:** se sube en privado con título, descripción, miniatura y subtítulos.

Código: `server/studio-routes.js`, `public/assets/studio.js`, migración `008_estudio.sql`.

### Extensión de Chrome «Golddigger · Flow» (`extension/`)

- Se descarga desde el Estudio (`/api/extension/download`, zip armado al vuelo) y se carga en `chrome://extensions` → Modo de desarrollador → Cargar descomprimida.
- Se autentica con una llave `gdx_…` creada en el Estudio. En la base solo se guarda su hash. Sus rutas aceptan el origen `chrome-extension://`.
- Por cada trabajo hace esto:
  - pide `POST /api/extension/next`;
  - en una pestaña de flow.google.com/project/… ajusta Imagen, la proporción y x1;
  - adjunta las referencias del trabajo (estilo y/o personaje, `GET /api/extension/jobs/:id/refs`) soltándolas en la caja del prompt;
  - escribe el prompt en el editor ProseMirror y pulsa «Iniciar generación»;
  - espera la nueva imagen en `flow-image-tile` y la sube con `POST /api/extension/jobs/:id/result`.
- Flow ignora los clics sintéticos, así que la extensión usa `chrome.debugger` (`Input.dispatchMouseEvent`) para hacer clics reales.

## Producción de videos

**Producción → Nueva pieza** ejecuta el flujo de la campaña con los proveedores conectados: investigación, guion (Claude), narración (ElevenLabs), escenas (Veo, Pixabay o imágenes de Gemini), música (ElevenLabs Music), montaje con ffmpeg, miniatura (Gemini Imágenes con las referencias de la campaña), metadatos, control de calidad y publicación en YouTube como **privado**.

- Antes de crear la pieza se muestra el costo estimado. El límite por pieza se respeta: si se alcanza, la pieza se detiene.
- Un solo proceso de trabajo produce una pieza a la vez, como máximo 3 activas. Si el servicio se reinicia, retoma lo pendiente sin volver a pagar las escenas de Veo ya pedidas.
- Los pasos con «Pedir aprobación» pausan la pieza hasta que alguien la aprueba en el panel.
- Los archivos se guardan en `/opt/golddigger/data/productions/<id>/`. El VPS necesita `ffmpeg` (`actualizar.sh` lo instala si falta).
- Escenas, modo **mixto** (predeterminado): Veo en el gancho (2 primeras escenas) y en las escenas con personaje, hasta el 30 %. El resto son imágenes de Gemini con movimiento. Un video de 3 min cuesta unos $10, de los que ~$3 salen de los créditos de ElevenLabs. También hay «Todo con Veo» (~$25) y «Solo imágenes» (~$4).

### Piloto automático y canales de referencia

En **Campañas → Piloto automático**, cada campaña produce sola sus piezas según sus días y su hora (hora de la Ciudad de México, `GD_TZ`). La pieza empieza a producirse 2 h antes.

En **Configurar → Canales y videos de referencia** pones los canales que ya funcionan en el nicho: `@canal`, enlaces de canal o enlaces de videos. La investigación lee con la YouTube Data API los últimos 50 videos de cada canal. Busca los que superan por mucho la mediana de vistas de su canal y elige un tema con demanda comprobada. Después escribe un guion y un título propios: no copia transcripciones.

Reglas del piloto:
- respeta el presupuesto mensual y el máximo por pieza;
- máximo 3 piezas en cola;
- con «Publicar automáticamente» no espera aprobación y sube como privado.

Código en `server/autopilot.js` (revisa cada 5 min) y `server/engine/inspiration.js`.

### Guion basado en un video de referencia

En **Nueva pieza → Guion → Basado en un video de referencia** pegas la transcripción y, si quieres, el enlace.

Claude escribe un guion nuevo:
- mismo tema y misma estructura;
- otras palabras, otros ejemplos y al menos 3 datos nuevos.

Si más del 12 % de las secuencias de 5 palabras coinciden con la referencia, se reescribe una vez. Si sigue igual de parecido, el paso falla.

### Narración de corrido

Con ElevenLabs, el guion se narra en una sola toma por `with-timestamps`, en bloques de hasta ~4,500 caracteres. Después se corta entre escenas, en las pausas. Si la API no devuelve marcas de tiempo, se narra escena por escena.

### Guion propio

En **Nueva pieza → Guion → Tengo mi guion** pegas o subes un .txt o .md. El texto se narra palabra por palabra y se divide en escenas de unas 18 palabras. Se aceptan estos elementos:
- `# Título`;
- notas `Visual: …` o `[entre corchetes]` por bloque;
- encabezados `ESCENA 1`, que se ignoran.

Claude solo describe las tomas. La revisión hace observaciones, pero no reescribe el texto. La duración sale del largo del texto, a unas 150 palabras por minuto.

### Dirección visual

Cada campaña tiene **Dirección visual** con estos campos:
- tipo de visuales (realista, documental, 3D, anime…);
- estilo;
- qué evitar;
- personaje recurrente con su descripción;
- hasta 3 imágenes de referencia (Personaje, Estilo o Escenario; PNG/JPG de hasta 4 MB).

Todo esto se aplica al guion, a cada escena y a la miniatura. Veo 3.1 y Veo Fast usan las referencias. Las de «Personaje» solo se usan en las escenas donde aparece. Veo Lite las ignora.

| Método | Ruta | Uso |
|---|---|---|
| POST | `/api/productions/estimate` | Costo estimado de una pieza |
| GET/POST | `/api/productions` | Listar · crear (con límite de costo) |
| GET | `/api/productions/:id` | Detalle, pasos, guion y enlaces |
| POST | `/api/productions/:id/approve` · `/cancel` · `/retry` | Acciones |
| GET | `/api/productions/:id/files/:nombre` | Video, miniatura, subtítulos (`?descargar`) |
| PUT | `/api/campaigns/:id/visual` | Dirección visual |
| POST/GET/DELETE | `/api/campaigns/:id/references[/:ref]` | Imágenes de referencia |

## Estructura

```text
golddigger/
  public/
    index.html                Entrada HTML, sin dependencias de Codex
    assets/
      styles.css              Diseño y adaptación a pantallas pequeñas
      state.js                Persistencia de demostración en navegador
      app.js                  Pantallas, navegación y formularios
      flow-editor.js          Editor de procesos y validación
  server/index.js              Servidor HTTP, archivos estáticos y endpoint de salud
  server/api.js                Rutas de la API
  server/auth.js               Contraseñas (scrypt), sesiones y límite de intentos
  server/validate.js           Validación de campañas y flujos
  server/store/                PostgreSQL, memoria (pruebas) y datos iniciales
  server/migrations/           Esquema de la base
  server/cli.js                Usuarios desde la terminal
  server/connections.js        Rutas de Conexiones
  server/providers.js          Pruebas de llaves por proveedor
  server/youtube.js            Google OAuth y YouTube Data API
  server/vault.js              Cifrado de credenciales
  server/engine/               Motor de producción: pasos, proveedores, precios y ffmpeg
  server/production-routes.js  Rutas de Producción
  server/visual-routes.js      Dirección visual y referencias
  public/assets/catalog.json   Catálogo compartido: herramientas, opciones y flujo por defecto
  public/assets/api.js         Cliente de la API
  public/assets/connections.js Pantalla de Conexiones
  public/assets/production.js  Pantalla de Producción
  tests/server.test.js         Pruebas de entrega, acceso y aislamiento de archivos
  docs/architecture.md         Guía para añadir backend y proveedores
  deploy/setup-vps.sh          Instalación única en el VPS
  deploy/actualizar.sh         Actualización automática (la corre el VPS cada minuto)
  deploy/admin.sh              Crear usuarios y cambiar contraseñas en el VPS
  .github/workflows/pruebas.yml Pruebas en GitHub en cada push
  .env.example
  package.json
```

El frontend usa HTML, CSS y JavaScript nativos; no requiere compilación. El servidor solo usa módulos de Node.js más `pg`, y `ffmpeg` para el montaje. No hay recursos de CDN.

## Seguridad

- Inicio de sesión con contraseñas scrypt y sesiones en cookie `HttpOnly`.
- Límite de intentos.
- Toda la API filtra por el espacio de trabajo de la sesión.
- Cabeceras de seguridad y CSP sin scripts en línea.
- Solo se entregan `index.html`, `public/assets/` y las páginas legales.
- `/api/health` es público y devuelve `version`, `database` y `ffmpeg`.

## Verificación

Las pruebas corren en GitHub en cada push y otra vez en el VPS antes de cada actualización. La configuración del servidor se valida con la primera ejecución de `deploy/setup-vps.sh`. Las cifras y gráficos son ilustrativos; no representan ingresos reales ni pronósticos de monetización.
