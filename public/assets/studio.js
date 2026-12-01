/* Golddigger · Estudio: el método paso a paso (referencia → guion → prompts → imágenes en Flow → voz → video → YouTube). */
(() => {
  const gd = window.gd;
  const root = document.getElementById('golddigger');
  const ui = () => gd.ui;
  const esc = (s) => gd.ui.esc(s);
  const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const STEPS = ['Referencia', 'Guion', 'Prompts', 'Imágenes', 'Voz', 'Video', 'YouTube'];
  let list = null, styles = [], openId = null, cur = null, step = 1, timer = null, voices = null, tokens = null, extLog = [];
  let pasteTo = null; // «Flow asistido»: escena (número) o 'char' que recibe la imagen pegada

  const file = (rel, v, dl) => `/api/studio/projects/${cur.project.id}/file?f=${encodeURIComponent(rel)}${v ? '&v=' + v : ''}${dl ? '&descargar' : ''}`;
  const isOpen = () => Boolean(document.getElementById('st-root'));
  const busy = () => cur && (cur.project.status === 'working' || cur.jobs.some((j) => ['pending', 'claimed'].includes(j.status)));
  const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean).length;

  async function loadList() { try { const r = await gd.api.get('/api/studio/projects'); list = r.projects; styles = r.styles; } catch (err) { if (err.status !== 401) list = list || []; } }
  async function loadCur() {
    if (!openId) return;
    cur = await gd.api.get(`/api/studio/projects/${openId}`);
    if (step === 4) extLog = (await gd.api.get('/api/extension/log').catch(() => ({ lines: [] }))).lines;
  }
  function autoStep() {
    const d = cur.project.data;
    if (d.youtube) return 7; if (d.video) return 7; if (d.voice) return 6;
    if (d.scenes?.length && d.scenes.every((s) => s.image)) return 5;
    if (d.scenes?.length) return 4; if (d.script?.text) return 3; if (d.reference?.transcript) return 2; return 1;
  }
  const done = (n) => { const d = cur.project.data; return [Boolean(d.reference?.transcript), Boolean(d.script?.text), Boolean(d.scenes?.length), Boolean(d.scenes?.length && d.scenes.every((s) => s.image)), Boolean(d.voice), Boolean(d.video), Boolean(d.youtube)][n - 1]; };

  // ── Vistas ──────────────────────────────────────────────────────────────────
  gd.pages = gd.pages || {};
  gd.pages.studio = function studioView() {
    const { heading, action, button, empty } = ui();
    schedule();
    if (openId && cur?.project.id === openId) return projectHtml();
    if (openId && !cur) { loadCur().then(() => { if (isOpen()) gd.render(); }).catch(() => { openId = null; gd.render(); }); return `<div id="st-root">${empty('Cargando video…')}</div>`; }
    const head = heading('Estudio', 'Crea videos con el método del video de referencia: guion nuevo, imágenes en Google Flow con tu personaje, voz de ElevenLabs y video listo para YouTube.',
      `<div class="gd-flex">${button('Extensión de Flow', 'st-ext')}${action('+ Nuevo video', 'st-new')}</div>`);
    if (!list) { loadList().then(() => { if (isOpen()) gd.render(); }); return `<div id="st-root">${head}${empty('Cargando…')}</div>`; }
    const cards = list.map((p) => `<article class="gd-card st-card" data-act="st-open:${p.id}" tabindex="0">
        <div class="st-cardthumb">${p.thumb ? `<img alt="" loading="lazy" src="/api/studio/projects/${p.id}/file?f=${encodeURIComponent(p.thumb)}">` : '<span>▶</span>'}</div>
        <h3>${esc(p.title)}</h3><p>${esc(gd.channels.find((c) => c.id === p.channelId)?.name || 'Sin canal')} · paso ${p.step}/7 · ${STEPS[p.step - 1]}</p>
        <small>${p.status === 'working' ? esc(p.task || 'Trabajando…') : p.status === 'error' ? '<span class="gd-error">Con error</span>' : `Gasto ${money(p.costTotal)}`}</small></article>`).join('');
    return `<div id="st-root">${head}${list.length ? `<div class="gd-grid st-grid">${cards}</div>` : empty('Todavía no hay videos. Empieza con «Nuevo video».', action('+ Nuevo video', 'st-new'))}</div>`;
  };

  function projectHtml() {
    const p = cur.project, d = p.data;
    const { button, action } = ui();
    const nav = STEPS.map((s, i) => `<button type="button" class="st-step ${step === i + 1 ? 'active' : ''} ${done(i + 1) ? 'done' : ''}" data-act="st-step:${i + 1}"><span>${done(i + 1) ? '✓' : i + 1}</span>${s}</button>`).join('');
    const status = p.status === 'working' ? `<div class="st-banner"><span class="st-spin"></span>${esc(p.task || 'Trabajando…')}</div>`
      : p.status === 'error' ? `<div class="st-banner err"><b>Algo falló:</b> ${esc(p.error || '')}</div>` : '';
    return `<div id="st-root">
      <div class="st-top">${button('← Videos', 'st-back')}<input id="st-title" class="st-title" maxlength="120" value="${esc(p.title)}" aria-label="Título del video">
        <label class="st-inline">Canal<select id="st-channel"><option value="">Sin canal</option>${gd.channels.map((c) => `<option value="${c.id}" ${c.id === p.channelId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <span class="gd-note st-cost">Gasto en APIs: ${money(p.costTotal)}</span>${button('Eliminar', 'st-delete')}</div>
      ${status}
      <div class="st-layout"><nav class="st-steps">${nav}</nav><section class="gd-panel st-panel">${[s1, s2, s3, s4, s5, s6, s7][step - 1](d)}</section></div></div>`;
  }

  const s1 = (d) => { const r = d.reference || {}, s = d.settings || {}; return `
    <div class="gd-panelhead"><div><h2>1 · Video de referencia</h2><p>Busca en tu nicho un video que esté funcionando y pega su transcripción (en YouTube: «…» → «Mostrar transcripción», o con NoteGPT).</p></div></div>
    <form id="st-f1" class="gd-form" novalidate>
      <label class="wide">Enlace del video (opcional)<input name="url" maxlength="300" value="${esc(r.url || '')}" placeholder="https://www.youtube.com/watch?v=…"></label>
      <label class="wide">Transcripción<textarea name="transcript" rows="12" maxlength="40000" placeholder="Pega aquí la transcripción completa…">${esc(r.transcript || '')}</textarea></label>
      <label>Duración del video nuevo<select name="minutes">${[1, 2, 3, 4, 5, 6, 8, 10].map((m) => `<option value="${m}" ${m === (s.minutes || 3) ? 'selected' : ''}>${m} min (~${m * 150} palabras)</option>`).join('')}</select></label>
      <label>Indicaciones (opcional)<input name="notes" maxlength="1000" value="${esc(r.notes || '')}" placeholder="Ej. más misterio, enfocado a México"></label>
      <p class="gd-note wide" id="st-wc">${words(r.transcript)} palabras en la transcripción.</p>
      <p class="gd-error" role="alert"></p>
      <div class="wide gd-flex"><button class="gd-action" type="submit" ${busy() ? 'disabled' : ''}>Guardar y escribir el guion nuevo →</button><button class="gd-button" type="button" data-act="st-save1">Solo guardar</button></div>
    </form>`; };

  const s2 = (d) => { const sc = d.script; return `
    <div class="gd-panelhead"><div><h2>2 · Guion nuevo</h2><p>Claude lo escribe con el mismo tema y estructura de la referencia, con tus palabras y datos nuevos. Puedes editarlo.</p></div>${ui().button(sc ? 'Reescribir' : 'Escribir guion', 'st-script')}</div>
    ${sc ? `<form id="st-f2" class="gd-form" novalidate>
      <label class="wide">Título<input name="title" maxlength="120" value="${esc(sc.title || '')}"></label>
      <label class="wide">Guion (lo que dice la voz)<textarea name="text" rows="16" maxlength="30000">${esc(sc.text || '')}</textarea></label>
      <p class="gd-note wide">${words(sc.text)} palabras · ≈ ${Math.round(words(sc.text) / 150 * 10) / 10} min${sc.similarity !== undefined ? ` · ${sc.similarity}% de frases en común con la referencia` : ''}${sc.newFacts?.length ? ` · Datos nuevos: ${sc.newFacts.map(esc).join(' · ')}` : ''}</p>
      <p class="gd-error" role="alert"></p>
      <div class="wide gd-flex"><button class="gd-action" type="submit" ${busy() ? 'disabled' : ''}>Guardar y crear los prompts →</button><button class="gd-button" type="button" data-act="st-save2">Solo guardar</button></div>
    </form>` : '<p class="gd-note">Todavía no hay guion. Completa el paso 1 o pulsa «Escribir guion».</p>'}`; };

  const s3 = (d) => { const s = d.settings || {}; return `
    <div class="gd-panelhead"><div><h2>3 · Prompts de las imágenes</h2><p>Una imagen por cada parte del guion, con el estilo del video. Puedes ajustar cualquier prompt.</p></div>${ui().button(d.scenes?.length ? 'Volver a generar' : 'Generar prompts', 'st-prompts')}</div>
    <div class="gd-form st-row">
      <label>Estilo<select id="st-style">${styles.map((x) => `<option ${x === s.style ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
      <label>Formato<select id="st-aspect"><option value="16:9" ${s.aspect !== '9:16' ? 'selected' : ''}>16:9 · YouTube</option><option value="9:16" ${s.aspect === '9:16' ? 'selected' : ''}>9:16 · Shorts</option></select></label>
      ${s.style === 'Personalizado' ? `<label class="wide">Estilo personalizado (en inglés)<input id="st-customstyle" maxlength="500" value="${esc(s.customStyle || '')}" placeholder="e.g. retro comic book, halftone dots"></label>` : ''}
    </div>
    ${d.scenes?.length ? `<div class="st-box st-charinfo"><h3>Personaje de la historia</h3>
      ${d.character?.needed || s.character ? `<label>Nombre<input id="st-charname" maxlength="60" value="${esc(d.character?.name || '')}"></label>
        <label>Cómo se ve (en inglés, para el generador)<textarea id="st-chardesc" rows="3" maxlength="800">${esc(d.character?.description || '')}</textarea></label>
        <div class="gd-flex">${ui().button('Guardar personaje', 'st-charinfo')}${ui().button('Sin personaje', 'st-charnone')}</div>
        <p class="gd-note">Se diseña automáticamente en el paso 4 (primera imagen) y se usa en las escenas donde aparece «the main character».</p>`
      : `<p class="gd-note">La IA decidió que esta historia funciona mejor sin personaje recurrente.</p><div class="gd-flex">${ui().button('Agregar un personaje', 'st-charadd')}</div>`}
    </div>` : ''}
    ${d.scenes?.length ? `<form id="st-f3" class="st-prompts">${d.scenes.map((sc) => `<div class="st-prompt"><b>${sc.n}</b><div><p>${esc(sc.text)}</p><textarea name="p${sc.n}" rows="3" maxlength="1500">${esc(sc.prompt)}</textarea></div></div>`).join('')}
      <p class="gd-error" role="alert"></p><div class="gd-flex"><button class="gd-action" type="submit">Guardar y pasar a las imágenes →</button></div></form>` : '<p class="gd-note">Todavía no hay prompts. Pulsa «Generar prompts».</p>'}`; };

  function s4(d) {
    const s = d.settings || {}, sc = d.scenes || [];
    const jobOf = (n) => [...cur.jobs].reverse().find((j) => j.scene === n);
    const ext = cur.extension;
    const extOk = ext.lastSeen && Date.now() - Date.parse(ext.lastSeen) < 90000;
    const pending = cur.jobs.filter((j) => ['pending', 'claimed'].includes(j.status)).length;
    const ready = sc.filter((x) => x.image).length;
    const manual = (s.imageEngine || 'manual') === 'manual';
    const needCharImg = Boolean(d.characterFull && !s.character);
    if (manual) pasteTo = nextTarget(d, pasteTo);
    const tiles = sc.map((x) => {
      const j = jobOf(x.n);
      const st = j && ['pending', 'claimed'].includes(j.status) ? (j.status === 'claimed' ? 'Generando en Flow…' : 'En cola') : j?.status === 'failed' ? `Error: ${j.error || ''}` : '';
      if (manual) return `<figure class="st-tile ${x.image ? 'has' : ''} ${pasteTo === x.n ? 'target' : ''}" data-n="${x.n}">
        ${x.image ? `<img alt="Escena ${x.n}" loading="lazy" src="${file(x.image, x.v)}">` : `<div class="st-ph">${pasteTo === x.n ? 'Pega aquí la imagen (Cmd+V) o arrástrala' : 'Sin imagen'}</div>`}
        <figcaption><b>${x.n}</b> ${x.withCharacter ? '<span class="st-badge">con personaje</span> ' : ''}${esc(x.prompt.slice(0, 110))}${x.prompt.length > 110 ? '…' : ''}</figcaption>
        <div class="st-tileacts"><button class="gd-button ${pasteTo === x.n ? 'st-primary' : ''}" type="button" data-act="st-copy:${x.n}">Copiar prompt</button><label class="gd-button st-upl">Subir<input type="file" accept="image/png,image/jpeg,image/webp" data-scene="${x.n}" hidden></label></div></figure>`;
      return `<figure class="st-tile ${x.image ? 'has' : ''}">
        ${x.image ? `<img alt="Escena ${x.n}" loading="lazy" src="${file(x.image, x.v)}">` : `<div class="st-ph">${st ? `<span class="${j?.status === 'failed' ? 'gd-error' : ''}">${esc(st)}</span>` : 'Sin imagen'}</div>`}
        <figcaption><b>${x.n}</b> ${esc(x.prompt.slice(0, 110))}${x.prompt.length > 110 ? '…' : ''}</figcaption>
        <div class="st-tileacts">${ui().button(x.image ? 'Rehacer' : 'Generar', 'st-img:' + x.n)}<label class="gd-button st-upl">Subir<input type="file" accept="image/png,image/jpeg,image/webp" data-scene="${x.n}" hidden></label></div>
        ${st && x.image ? `<small class="st-tilestate">${esc(st)}</small>` : ''}</figure>`;
    }).join('');
    return `
    <div class="gd-panelhead"><div><h2>4 · Imágenes</h2><p>${manual ? 'Flow asistido: copias el prompt, generas en Flow y pegas aquí la imagen.' : 'Personaje de referencia, una imagen por prompt, e «Iniciar».'} ${ready}/${sc.length} listas.</p></div></div>
    ${sc.length ? `<div class="st-flow">
      <aside class="st-flowside">
        ${manual ? `<div class="st-box st-assist"><h3>Flow asistido</h3>
          <ol class="st-steps">
            <li><a class="gd-button" href="https://flow.google.com/" target="_blank" rel="noopener noreferrer">Abrir Flow</a> en modo Imagen, ${esc(s.aspect || '16:9')}, x1.</li>
            ${s.character ? `<li>Agrega una vez el personaje como ingrediente: <a class="gd-button" href="${file(s.character.file, s.character.v, true)}">Descargar personaje</a> (úsalo solo en las escenas «con personaje»).</li>` : ''}
            <li>Pulsa <b>Copiar prompt</b> ${needCharImg ? 'del personaje' : 'en la escena marcada'}, pégalo en Flow y genera.</li>
            <li>En Flow: clic derecho en la imagen → <b>Copiar imagen</b>. Aquí: <b>Cmd+V</b>. Se guarda y se copia el prompt siguiente.</li>
          </ol>
          ${needCharImg ? `<div class="gd-flex"><button class="gd-action" type="button" data-act="st-copy:char">Copiar prompt del personaje</button></div><p class="gd-note">${pasteTo === 'char' ? 'Lo siguiente que pegues será el personaje.' : ''}</p>` : ''}
          <p class="gd-note">${ready}/${sc.length} listas.</p>
        </div>` : ''}
        <div class="st-box"><h3>Estilo visual de referencia</h3>
          ${s.styleRef ? `<img class="st-char" alt="Referencia de estilo" src="${file(s.styleRef.file, s.styleRef.v)}"><p class="gd-note">${s.styleRef.description ? `Estilo detectado (se aplica a cada imagen sin copiar la referencia): ${esc(s.styleRef.description)}` : 'Analizando el estilo… se describirá con palabras al iniciar.'}</p><div class="gd-flex">${ui().button('Quitar', 'st-style-remove')}</div>` : '<p class="gd-note">Opcional: sube una imagen con el estilo que buscas (colores, trazo, iluminación). Se toma solo su estilo, sin copiar lo que aparece en ella.</p>'}
          <label class="gd-button st-upl">${s.styleRef ? 'Cambiar referencia' : 'Subir o agregar referencia'}<input id="st-stylefile" type="file" accept="image/png,image/jpeg,image/webp" hidden></label>
        </div>
        <div class="st-box"><h3>Personaje${d.character?.name ? ` · ${esc(d.character.name)}` : ''}</h3>
          ${(() => {
            const cj = jobOf(0);
            const busyChar = cj && ['pending', 'claimed'].includes(cj.status);
            if (s.character) return `<img class="st-char" alt="Personaje" src="${file(s.character.file, s.character.v)}"><p class="gd-note">${s.character.source === 'auto' ? 'Diseñado automáticamente según la historia.' : 'Personaje subido por el equipo.'}</p><div class="gd-flex">${manual ? `<button class="gd-button" type="button" data-act="st-copy:char">Rehacer: copiar su prompt</button>` : ui().button('Rehacer personaje', 'st-char-redo')}</div>${manual && pasteTo === 'char' ? '<p class="gd-note">Lo siguiente que pegues reemplaza al personaje.</p>' : ''}`;
            if (busyChar) return `<div class="st-ph">${cj.status === 'claimed' ? 'Diseñando el personaje en Flow…' : 'En cola: se diseña primero'}</div>`;
            if (cj?.status === 'failed') return `<p class="gd-error">No se pudo diseñar: ${esc(cj.error || '')}</p><div class="gd-flex">${ui().button('Reintentar', 'st-char-redo')}</div>`;
            if (d.character?.needed) return `<p class="gd-note">Se creará automáticamente al pulsar «Iniciar»: ${esc((d.character.description || '').slice(0, 140))}${(d.character.description || '').length > 140 ? '…' : ''}</p>`;
            return '<p class="gd-note">Esta historia no lleva personaje recurrente (lo decidió la IA en el paso 3; puedes cambiarlo ahí).</p>';
          })()}
          <label class="gd-button st-upl">Subir el mío<input id="st-charfile" type="file" accept="image/png,image/jpeg,image/webp" hidden></label>
        </div>
        <div class="st-box"><h3>Ajustes</h3>
          <p class="gd-note">Formato ${esc(s.aspect || '16:9')} · 1 imagen por prompt · estilo «${esc(s.style || '')}»</p>
          <label>Generar con<select id="st-engine"><option value="manual" ${manual ? 'selected' : ''}>Flow asistido · tú generas (gratis)</option><option value="gemini" ${s.imageEngine === 'gemini' ? 'selected' : ''}>Gemini API · automático (~$0.07 c/u)</option><option value="flow" ${s.imageEngine === 'flow' ? 'selected' : ''}>Flow automático · extensión (Google puede bloquearlo)</option></select></label>
          ${s.imageEngine === 'flow' ? `<p class="st-extstate ${extOk ? 'ok' : ''}"><span class="dot"></span>${!ext.paired ? 'Extensión sin conectar' : extOk ? 'Extensión trabajando' : `Extensión conectada · sin actividad${ext.lastSeen ? ' desde ' + new Date(ext.lastSeen).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : ''}`}</p>
          ${!ext.paired ? ui().button('Conectar extensión', 'st-ext') : extOk ? '' : '<p class="gd-note">Abre la extensión en Chrome y pulsa «Empezar».</p>'}` : ''}
        </div>
        ${manual ? '' : `<button class="gd-action st-go" type="button" data-act="st-images" ${busy() ? 'disabled' : ''}>`}${manual ? '' : `${ready ? `Iniciar las ${sc.length - ready} que faltan` : `Iniciar · ${sc.length} imágenes`}</button>`}
        ${pending ? `<p class="gd-note">${pending} en cola para Flow.</p>${ui().button('Detener', 'st-cancel')}` : ''}
        ${ready === sc.length ? `<button class="gd-button" type="button" data-act="st-step:5">Siguiente: voz →</button>` : ''}
      </aside>
      <div class="st-tiles">${tiles}</div></div>
      ${extLog.length ? `<details class="st-extlog" ${pending ? 'open' : ''}><summary>Registro de la extensión</summary><ol>${extLog.slice(0, 25).map((l) => `<li>${esc(new Date(l.at).toLocaleTimeString('es-MX'))} · ${esc(l.text)}</li>`).join('')}</ol></details>` : ''}` : '<p class="gd-note">Primero genera los prompts (paso 3).</p>'}`;
  }

  function s5(d) {
    const s = d.settings || {};
    if (!voices) gd.api.get('/api/studio/voices').then((r) => { voices = r; if (isOpen() && step === 5) gd.render(); }).catch((err) => { voices = { error: err.message, voices: [] }; if (isOpen() && step === 5) gd.render(); });
    const sel = s.voiceId || voices?.defaultVoice;
    const v = voices?.voices?.find((x) => x.id === sel);
    return `
    <div class="gd-panelhead"><div><h2>5 · Voz con ElevenLabs</h2><p>El guion completo se narra de corrido (como al pegarlo en ElevenLabs) y se reparte entre las imágenes. Sale de los créditos de tu plan.</p></div></div>
    <div class="gd-form">
      <label>Voz<select id="st-voice" ${!voices ? 'disabled' : ''}>${!voices ? '<option>Cargando voces…</option>' : voices.voices.map((x) => `<option value="${esc(x.id)}" ${x.id === sel ? 'selected' : ''}>${esc(x.name)}${x.labels?.accent ? ' · ' + esc(x.labels.accent) : ''}${x.category === 'cloned' ? ' · tu voz' : ''}</option>`).join('')}</select></label>
      <div>${v?.preview ? `<p class="gd-note">Muestra de la voz:</p><audio controls preload="none" src="${esc(v.preview)}"></audio>` : ''}</div>
      ${voices?.error ? `<p class="gd-error wide">${esc(voices.error)}</p>` : ''}
      <div class="wide gd-flex"><button class="gd-action" type="button" data-act="st-voice" ${cur.project.status === 'working' || !d.scenes?.length ? 'disabled' : ''}>${d.voice ? 'Volver a narrar' : 'Generar voz'}</button></div>${cur.jobs.some((j) => ['pending', 'claimed'].includes(j.status)) ? '<p class="gd-note wide">Puedes narrar mientras Flow termina las imágenes: la voz no depende de ellas.</p>' : ''}
      ${d.voice ? `<div class="wide"><p class="gd-note">Narración de ${Math.floor(d.voice.seconds / 60)}:${String(Math.round(d.voice.seconds % 60)).padStart(2, '0')} min</p><audio controls src="${file('voice.mp3', d.voice.v)}"></audio>
        <div class="gd-flex" style="margin-top:12px"><button class="gd-button" type="button" data-act="st-step:6">Siguiente: video →</button></div></div>` : ''}
    </div>`;
  }

  const s6 = (d) => `
    <div class="gd-panelhead"><div><h2>6 · Video</h2><p>Une las imágenes con la voz a 1080p, con movimiento suave en cada imagen y subtítulos.</p></div></div>
    <div class="gd-form">
      <label class="gd-check wide"><input id="st-music" type="checkbox" ${d.settings?.music ? 'checked' : ''}>Agregar música de fondo (ElevenLabs Music, de tus créditos)</label>
      <div class="wide gd-flex"><button class="gd-action" type="button" data-act="st-render" ${busy() ? 'disabled' : ''}>${d.video ? 'Volver a generar el video' : 'Generar video'}</button></div>
      ${d.video ? `<div class="wide"><video class="st-video" controls preload="metadata" poster="${file('thumb.jpg', d.video.v)}" src="${file('video.mp4', d.video.v)}"></video>
        <div class="gd-flex" style="margin-top:10px"><a class="gd-button" href="${file('video.mp4', d.video.v, true)}">Descargar MP4</a><a class="gd-button" href="${file('captions.srt', d.video.v, true)}">Subtítulos .srt</a><button class="gd-button" type="button" data-act="st-step:7">Siguiente: YouTube →</button></div></div>` : ''}
    </div>
    ${d.video ? `<div class="st-clips">
      <div class="gd-panelhead"><div><h3>Clips verticales (Shorts / Reels / TikTok)</h3><p>La IA elige los mejores momentos o ganchos del video y los pasa a 9:16 con el gancho arriba y subtítulos grandes.</p></div></div>
      <div class="gd-flex"><label class="st-inline">Cuántos<select id="st-clipcount"><option value="0">Los que valgan la pena (1 a 3)</option><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></label>
        <button class="gd-action" type="button" data-act="st-clips" ${busy() ? 'disabled' : ''}>${d.clips?.length ? 'Volver a crear clips' : 'Crear clips'}</button></div>
      ${cur.project.status === 'working' && cur.project.task === 'Creando clips verticales' ? '<p class="gd-note">Eligiendo los momentos y armando los clips… tarda unos segundos por clip.</p>' : ''}
      ${d.clips?.length ? `<div class="st-cliplist">${d.clips.map((c) => `<figure class="st-clip">
        <video controls preload="metadata" poster="${file(c.thumb, c.v)}" src="${file(c.file, c.v)}"></video>
        <figcaption><b>${esc(c.hook)}</b><span>Escenas ${c.from}–${c.to} · ${Math.round(c.seconds)} s</span><span class="gd-note">${esc(c.title)}</span>${c.why ? `<span class="gd-note">${esc(c.why)}</span>` : ''}${c.captions ? '' : '<span class="gd-error">Salió sin textos (falta libass en el servidor).</span>'}
          <a class="gd-button" href="${file(c.file, c.v, true)}">Descargar clip</a></figcaption></figure>`).join('')}</div>` : ''}
    </div>` : ''}`;

  const s7 = (d) => { const ch = gd.channels.find((c) => c.id === cur.project.channelId); return `
    <div class="gd-panelhead"><div><h2>7 · Subir a YouTube</h2><p>Se sube en privado con título, descripción, etiquetas, miniatura y subtítulos. Lo haces público desde YouTube Studio.</p></div></div>
    ${d.youtube ? `<div class="gd-callout"><strong>Subido en privado</strong><p><a href="${esc(d.youtube.url)}" target="_blank" rel="noopener noreferrer">${esc(d.youtube.url)}</a></p>${(d.youtube.notes || []).map((n) => `<p class="gd-note">${esc(n)}</p>`).join('')}</div>` : ''}
    <p class="gd-note">Canal: ${ch ? esc(ch.name) + (ch.connected ? '' : ' (sin conectar con YouTube)') : 'elige el canal arriba'}</p>
    ${d.meta ? `<p class="gd-note">Título: ${esc(d.meta.title)}</p>` : ''}
    <label class="gd-check" style="margin-top:12px"><input type="checkbox" id="st-ailabel" ${d.aiLabel ? 'checked' : ''}> Declarar a YouTube «contenido alterado o sintético»</label>
    <p class="gd-note">YouTube lo pide cuando las imágenes generadas parecen reales (fotos, documental, realista). En caricatura, anime o acuarela no hace falta. ${d.aiLabelAuto ? 'Este video tiene estilo realista: te recomendamos dejarlo marcado.' : 'Este video no tiene estilo realista, así que puede ir sin marcar.'} Declararlo no limita el alcance ni la monetización; YouTube también puede ponerlo por su cuenta si lo detecta.</p>
    <div class="gd-flex" style="margin-top:12px"><button class="gd-action" type="button" data-act="st-publish" ${busy() || !d.video || !ch?.connected ? 'disabled' : ''}>${d.youtube ? 'Subir otra vez' : 'Subir a YouTube (privado)'}</button></div>`; };

  // ── Extensión ───────────────────────────────────────────────────────────────
  async function extModal(newToken) {
    try { tokens = (await gd.api.get('/api/extension/tokens')).tokens; } catch { tokens = tokens || []; }
    const { modal, button } = ui();
    modal(`<div class="gd-panelhead"><div><h2>Extensión de Chrome · Google Flow</h2><p>Genera las imágenes en tu propia cuenta de Flow (con tus puntos gratis), sin pagar API. Funciona mientras tu Chrome esté abierto.</p></div>${button('Cerrar', 'close')}</div>
      <ol class="st-howto">
        <li><a class="gd-action" href="/api/extension/download">Descargar la extensión (.zip)</a> y descomprímela.</li>
        <li>En Chrome abre <b>chrome://extensions</b>, activa <b>Modo de desarrollador</b> (arriba a la derecha) y pulsa <b>Cargar descomprimida</b>: elige la carpeta <b>golddigger-flow</b>.</li>
        <li>Crea una llave aquí y pégala en la extensión (ícono rojo de Golddigger en la barra de Chrome) → <b>Guardar y probar</b>.</li>
        <li>Abre <b>flow.google.com</b> con tu sesión y deja la pestaña abierta. En la extensión pulsa <b>Empezar</b>.</li>
      </ol>
      ${newToken ? `<div class="gd-callout"><strong>Tu llave (cópiala ahora, no se vuelve a mostrar):</strong><p><code class="st-token">${esc(newToken)}</code></p></div>` : ''}
      <div class="gd-flex">${ui().action('Crear llave', 'st-token-new')}</div>
      ${tokens.length ? `<ul class="gd-list">${tokens.map((t) => `<li>${esc(t.label)} · creada ${new Date(t.createdAt).toLocaleDateString('es-MX')} · ${t.lastSeen ? 'última actividad ' + new Date(t.lastSeen).toLocaleString('es-MX') : 'sin usar'} ${button('Revocar', 'st-token-del:' + t.id)}</li>`).join('')}</ul>` : ''}
      <p class="gd-note">Mientras trabaja, Chrome muestra «Golddigger · Flow está depurando este navegador»: la extensión necesita hacer clics reales en Flow. Puedes pausarla cuando quieras desde su ícono.</p>`);
  }

  // ── Acciones ────────────────────────────────────────────────────────────────
  async function act(fn, okMsg) {
    try { const r = await fn(); if (r?.project) cur = r; if (okMsg) gd.notify(okMsg); } catch (err) { if (err.status !== 401) gd.notify(err.message); }
    if (isOpen()) gd.render();
  }
  const pid = () => cur.project.id;
  /** Siguiente destino al pegar: el personaje si falta, si no la escena elegida o la primera sin imagen. */
  function nextTarget(d, want) {
    if (want === 'char' && d.characterFull) return 'char'; // también para rehacer un personaje que ya existe
    if (d.characterFull && !d.settings?.character) return want == null ? 'char' : want;
    const sc = d.scenes || [];
    if (typeof want === 'number' && sc[want - 1] && !sc[want - 1].image) return want;
    return sc.find((x) => !x.image)?.n ?? null;
  }
  async function copyPrompt(target, quiet) {
    const d = cur.project.data;
    const text = target === 'char' ? d.characterFull : d.scenes?.[target - 1]?.full;
    if (!text) return;
    pasteTo = target;
    try { await navigator.clipboard.writeText(text); if (!quiet) gd.notify(target === 'char' ? 'Prompt del personaje copiado: pégalo en Flow (formato 1:1).' : `Prompt de la escena ${target} copiado: pégalo en Flow.`); }
    catch { gd.notify('No se pudo copiar solo; selecciona el texto del prompt y cópialo.'); }
    if (isOpen()) gd.render();
  }
  const toDataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(blob); });
  async function placeImage(blob, target) {
    if (!cur || target == null) return gd.notify('Todas las escenas ya tienen imagen.');
    if (blob.size > 8 * 1024 * 1024) return gd.notify('La imagen pesa más de 8 MB.');
    const data = await toDataUrl(blob);
    await act(() => (target === 'char' ? gd.api.post(`/api/studio/projects/${pid()}/character`, { data }) : gd.api.post(`/api/studio/projects/${pid()}/images/${target}/upload`, { data })),
      target === 'char' ? 'Personaje guardado.' : `Escena ${target} guardada.`);
    // Se copia sola la siguiente escena para seguir: Flow → Copiar imagen → Cmd+V aquí.
    const next = nextTarget(cur.project.data, null);
    if (next != null) await copyPrompt(next, true).then(() => gd.notify(`${target === 'char' ? 'Personaje guardado' : `Escena ${target} guardada`}. Prompt ${next === 'char' ? 'del personaje' : `de la escena ${next}`} copiado.`));
    else gd.notify('¡Listas todas las imágenes! Sigue con la voz.');
  }
  const assisting = () => isOpen() && step === 4 && cur && (cur.project.data.settings?.imageEngine || 'manual') === 'manual';
  document.addEventListener('paste', (e) => {
    if (!assisting() || e.target.closest?.('input,textarea,[contenteditable]')) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    placeImage(item.getAsFile(), nextTarget(cur.project.data, pasteTo));
  });
  // Clic en una escena (fuera de los botones): ahí va lo próximo que pegues.
  root.addEventListener('click', (e) => {
    const tile = assisting() && !e.target.closest('[data-act],label,a') && e.target.closest('.st-tile[data-n]');
    if (tile) { pasteTo = Number(tile.dataset.n); gd.render(); }
  });
  root.addEventListener('dragover', (e) => { if (assisting() && e.target.closest('.st-tile[data-n]')) e.preventDefault(); });
  root.addEventListener('drop', (e) => {
    const tile = assisting() && e.target.closest('.st-tile[data-n]');
    const fl = tile && [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
    if (!fl) return;
    e.preventDefault();
    placeImage(fl, Number(tile.dataset.n));
  });
  const patchP = (body) => gd.api.patch(`/api/studio/projects/${pid()}`, body);

  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !b.dataset.act.startsWith('st-')) return;
    const [a, arg] = b.dataset.act.split(':');
    if (a === 'st-new') {
      try { const r = await gd.api.post('/api/studio/projects', { title: 'Video nuevo', channelId: gd.channels.find((c) => c.connected)?.id || gd.channels[0]?.id || null }); cur = r; openId = r.project.id; step = 1; list = null; } catch (err) { gd.notify(err.message); }
      gd.render();
    } else if (a === 'st-open') { openId = Number(arg); cur = null; await loadCur().catch(() => {}); step = cur ? autoStep() : 1; gd.render(); }
    else if (a === 'st-back') { openId = null; cur = null; list = null; gd.render(); }
    else if (a === 'st-step') { step = Number(arg); gd.render(); }
    else if (a === 'st-delete') { if (confirm('¿Eliminar este video y sus archivos?')) { await gd.api.del(`/api/studio/projects/${pid()}`).catch((err) => gd.notify(err.message)); openId = null; cur = null; list = null; gd.render(); } }
    else if (a === 'st-save1') { const f = document.getElementById('st-f1'); act(() => patchP(refBody(f)), 'Referencia guardada.'); }
    else if (a === 'st-script') act(() => gd.api.post(`/api/studio/projects/${pid()}/script`, {}));
    else if (a === 'st-save2') { const f = document.getElementById('st-f2'); act(() => patchP({ script: { title: f.title.value, text: f.text.value } }), 'Guion guardado.'); }
    else if (a === 'st-prompts') { await saveStyle(); act(() => gd.api.post(`/api/studio/projects/${pid()}/prompts`, {})); }
    else if (a === 'st-images') act(() => gd.api.post(`/api/studio/projects/${pid()}/images`, {}), cur.project.data.settings?.imageEngine === 'gemini' ? null : 'Enviado a la extensión de Flow.');
    else if (a === 'st-img') act(() => gd.api.post(`/api/studio/projects/${pid()}/images`, { scenes: [Number(arg)] }));
    else if (a === 'st-copy') copyPrompt(arg === 'char' ? 'char' : Number(arg));
    else if (a === 'st-clips') act(() => gd.api.post(`/api/studio/projects/${pid()}/clips`, { count: Number(document.getElementById('st-clipcount')?.value || 0) }));
    else if (a === 'st-cancel') act(() => gd.api.post(`/api/studio/projects/${pid()}/cancel`, {}), 'Detenido.');
    else if (a === 'st-char-remove') act(() => gd.api.post(`/api/studio/projects/${pid()}/character`, { remove: true }));
    else if (a === 'st-style-remove') act(() => gd.api.post(`/api/studio/projects/${pid()}/style`, { remove: true }));
    else if (a === 'st-char-redo') act(() => gd.api.post(`/api/studio/projects/${pid()}/images`, { redoCharacter: true, scenes: [] }), cur.project.data.settings?.imageEngine === 'gemini' ? null : 'Se diseñará otra vez el personaje.');
    else if (a === 'st-charinfo') act(() => gd.api.put(`/api/studio/projects/${pid()}/character-info`, { name: document.getElementById('st-charname').value, description: document.getElementById('st-chardesc').value, needed: true }), 'Personaje guardado.');
    else if (a === 'st-charnone') act(() => gd.api.put(`/api/studio/projects/${pid()}/character-info`, { needed: false }), 'Este video irá sin personaje.');
    else if (a === 'st-charadd') act(() => gd.api.put(`/api/studio/projects/${pid()}/character-info`, { needed: true, name: 'Protagonista', description: 'A friendly narrator character that fits the story' }));
    else if (a === 'st-voice') { const v = document.getElementById('st-voice')?.value; if (v && v !== cur.project.data.settings?.voiceId) await patchP({ settings: { voiceId: v } }).catch(() => {}); act(() => gd.api.post(`/api/studio/projects/${pid()}/voice`, {})); }
    else if (a === 'st-render') { await patchP({ settings: { music: document.getElementById('st-music').checked } }).catch(() => {}); act(() => gd.api.post(`/api/studio/projects/${pid()}/render`, {})); }
    else if (a === 'st-publish') { if (confirm('Se subirá el video a YouTube en privado. ¿Continuar?')) act(() => gd.api.post(`/api/studio/projects/${pid()}/publish`, { aiLabel: Boolean(document.getElementById('st-ailabel')?.checked) })); }
    else if (a === 'st-ext') extModal();
    else if (a === 'st-token-new') { try { const r = await gd.api.post('/api/extension/tokens', { label: 'Chrome' }); extModal(r.token); } catch (err) { gd.notify(err.message); } }
    else if (a === 'st-token-del') { if (confirm('¿Revocar esta llave? La extensión que la use dejará de funcionar.')) { await gd.api.del(`/api/extension/tokens/${arg}`).catch(() => {}); extModal(); } }
  });

  const refBody = (f) => ({ reference: { url: f.url.value, transcript: f.transcript.value, notes: f.notes.value }, settings: { minutes: Number(f.minutes.value) } });
  async function saveStyle() {
    const style = document.getElementById('st-style')?.value, aspect = document.getElementById('st-aspect')?.value, custom = document.getElementById('st-customstyle')?.value;
    if (style) cur = await patchP({ settings: { style, aspect, ...(custom !== undefined ? { customStyle: custom } : {}) } });
  }

  root.addEventListener('submit', (e) => {
    const f = e.target;
    if (!['st-f1', 'st-f2', 'st-f3'].includes(f.id)) return;
    e.preventDefault();
    ui().submitting(f, async () => {
      if (f.id === 'st-f1') {
        if (words(f.transcript.value) < 40) throw Object.assign(new Error('Pega la transcripción completa (al menos 40 palabras).'), { field: 'transcript' });
        await patchP(refBody(f));
        cur = await gd.api.post(`/api/studio/projects/${pid()}/script`, {});
        step = 2;
      } else if (f.id === 'st-f2') {
        await patchP({ script: { title: f.title.value, text: f.text.value } });
        await saveStyle().catch(() => {});
        cur = await gd.api.post(`/api/studio/projects/${pid()}/prompts`, {});
        step = 3;
      } else {
        await saveStyle();
        cur = await patchP({ prompts: cur.project.data.scenes.map((s) => f[`p${s.n}`].value) });
        step = 4;
      }
      gd.render();
    });
  });

  root.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'st-title') act(() => patchP({ title: t.value }));
    else if (t.id === 'st-channel') act(() => patchP({ channelId: Number(t.value) || null }));
    else if (t.id === 'st-style' || t.id === 'st-aspect') { await saveStyle().catch((err) => gd.notify(err.message)); gd.render(); }
    else if (t.id === 'st-engine') act(() => patchP({ settings: { imageEngine: t.value } }));
    else if (t.id === 'st-voice') act(() => patchP({ settings: { voiceId: t.value } }));
    else if (t.id === 'st-charfile' || t.id === 'st-stylefile' || t.dataset?.scene) {
      const fl = t.files?.[0];
      if (!fl) return;
      if (fl.size > 8 * 1024 * 1024) return gd.notify('La imagen pesa más de 8 MB.');
      const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(fl); });
      if (t.id === 'st-charfile') act(() => gd.api.post(`/api/studio/projects/${pid()}/character`, { data }), 'Personaje listo.');
      else if (t.id === 'st-stylefile') act(() => gd.api.post(`/api/studio/projects/${pid()}/style`, { data }), 'Referencia de estilo lista.');
      else act(() => gd.api.post(`/api/studio/projects/${pid()}/images/${t.dataset.scene}/upload`, { data }), 'Imagen subida.');
    }
  });
  root.addEventListener('input', (e) => { if (e.target.name === 'transcript' && e.target.closest('#st-f1')) { const w = document.getElementById('st-wc'); if (w) w.textContent = `${words(e.target.value)} palabras en la transcripción.`; } });

  // Mientras hay trabajo en curso (Claude, voz, video o imágenes en Flow) se actualiza solo.
  function schedule() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (!isOpen()) { clearInterval(timer); return; }
      if (!cur || !busy()) return;
      const before = JSON.stringify([cur.project.status, cur.project.updatedAt, cur.jobs.map((j) => j.status), extLog[0]?.at]);
      await loadCur().catch(() => {});
      const after = JSON.stringify([cur.project.status, cur.project.updatedAt, cur.jobs.map((j) => j.status), extLog[0]?.at]);
      if (before === after) return;
      const typing = document.activeElement && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName) && document.activeElement.closest('#st-root');
      if (!typing) gd.render();
    }, 3000);
  }
})();
