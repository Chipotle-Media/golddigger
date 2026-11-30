/* Golddigger · pantalla de Producción: iniciar piezas, seguir su avance, revisar, aprobar y subir. */
(() => {
  const gd = window.gd;
  const root = document.getElementById('golddigger');
  let list = null;          // piezas del espacio de trabajo
  let openId = null;        // pieza abierta en detalle
  let detail = null;
  let timer = null;
  let videoKey = '';        // evita recargar el reproductor en cada actualización

  const ui = () => gd.ui;
  const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const when = (iso) => (iso ? new Date(iso).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const STATUS = {
    queued: ['En cola', 'wait'], running: ['Produciendo', 'wait'], awaiting_approval: ['Esperando revisión', 'red'],
    done: ['Lista', 'live'], failed: ['Falló', 'red'], canceled: ['Cancelada', '']
  };
  const STEP_ICON = { pending: '○', running: '●', done: '✓', skipped: '–', failed: '✕', waiting: '⏸' };
  const active = (p) => ['queued', 'running'].includes(p.status);
  const titleOf = (p) => p.title || p.topic || `Pieza #${p.id}`;
  const file = (p, name, dl) => `/api/productions/${p.id}/files/${name}${dl ? '?descargar' : ''}`;

  async function refresh() {
    try {
      list = (await gd.api.get('/api/productions')).productions;
      if (openId) detail = (await gd.api.get(`/api/productions/${openId}`)).production;
    } catch (err) { if (err.status !== 401 && !list) list = []; }
  }

  function badgeFor(p) {
    const [label, cls] = STATUS[p.status] || [p.status, ''];
    if (p.status === 'done' && p.youtubeVideoId) return ui().badge('Subida a YouTube', 'live');
    return ui().badge(label, cls);
  }

  function card(p) {
    const { esc, button } = ui();
    const pct = p.stepsTotal ? Math.round((p.stepsDone / p.stepsTotal) * 100) : 0;
    return `<article class="gd-card ${p.id === openId ? 'gd-selected' : ''}"><div class="gd-cardtop"><h3>${esc(titleOf(p))}</h3>${badgeFor(p)}</div>
      <p>${esc(p.campaignName || '')} · ${esc(p.channelName || '')}</p>
      <div class="gd-details"><div><span>Avance</span><b>${p.stepsDone}/${p.stepsTotal} pasos${active(p) && p.currentStep ? ' · ' + esc(p.currentStep) : ''}</b></div>
      <div><span>Costo</span><b>${money(p.costTotal)} de ${money(p.costLimit)}</b></div><div><span>Inició</span><b>${esc(when(p.createdAt))}${p.createdByName ? ' · ' + esc(p.createdByName) : ''}</b></div></div>
      <div class="gd-meter"><b style="width:${pct}%"></b></div>
      <div class="gd-flex" style="margin-top:14px">${button(p.id === openId ? 'Cerrar' : 'Ver detalle', 'pd-open:' + p.id)}</div></article>`;
  }

  function stepsHtml(p) {
    const { esc } = ui();
    return `<ol class="pd-steps">${p.steps.map((s) => `<li class="pd-${s.status}"><span class="pd-icon">${STEP_ICON[s.status] || '○'}</span><div><b>${esc(s.name)}</b> <small>${esc(s.tool)}${s.cost ? ' · ' + money(s.cost) : ''}${s.attempts > 1 ? ` · ${s.attempts} intentos` : ''}</small>${s.summary ? `<p>${esc(s.summary)}</p>` : ''}${s.error ? `<p class="gd-error">${esc(s.error)}</p>` : ''}</div></li>`).join('')}</ol>`;
  }

  function actionsHtml(p) {
    const { esc, button, action } = ui();
    let box = '';
    if (p.status === 'awaiting_approval') {
      box = `<div class="gd-callout"><strong>Tu revisión</strong><p>${esc(p.waitingReason || 'Revisa el resultado para continuar.')}</p><div class="gd-flex" style="margin-top:10px">${action(p.steps.some((s) => s.status === 'failed') ? 'Continuar sin ese paso' : 'Aprobar y continuar', 'pd-approve')}${p.steps.some((s) => s.status === 'failed') ? button('Reintentar el paso', 'pd-retry') : ''}${button('Cancelar pieza', 'pd-cancel')}</div></div>`;
    } else if (p.status === 'failed') {
      const budget = /límite de costo/.test(p.error || '');
      box = `<div class="gd-callout"><strong>La pieza se detuvo</strong><p class="gd-error">${esc(p.error || '')}</p><div class="gd-flex" style="margin-top:10px">${budget ? `<label class="pd-inline">Nuevo límite USD <input id="pd-newlimit" type="number" min="1" step="1" value="${Math.ceil(p.costLimit * 1.5)}"></label>` : ''}${action('Reintentar', 'pd-retry')}</div><p class="gd-note" style="margin-top:8px">Se retoma desde el paso que falló; lo ya generado no se vuelve a pagar.</p></div>`;
    } else if (active(p)) {
      box = `<div class="gd-flex">${button('Cancelar pieza', 'pd-cancel')}</div>`;
    } else if (p.status === 'canceled') {
      box = `<div class="gd-flex">${button('Retomar', 'pd-retry')}</div>`;
    }
    return box;
  }

  function mediaHtml(p) {
    const { esc } = ui();
    if (!p.final) return '';
    return `<div class="pd-media"><video controls preload="metadata" src="${file(p, 'final.mp4')}"${p.thumbnail ? ` poster="${file(p, 'thumb.jpg')}"` : ''}></video>
      <div id="pd-links">${linksHtml(p)}</div></div>`;
  }
  function linksHtml(p) {
    const { esc } = ui();
    if (!p.final) return '';
    const yt = p.youtube ? `<p><a href="${esc(p.youtube.url)}" target="_blank" rel="noopener noreferrer">Abrir en YouTube ↗</a> · subido en privado${p.youtube.notes?.length ? ' · ' + esc(p.youtube.notes.join(' ')) : ''}</p>` : '';
    return `<div class="gd-flex" style="margin-top:10px"><a class="gd-button" href="${file(p, 'final.mp4', true)}">Descargar video</a>${p.thumbnail ? `<a class="gd-button" href="${file(p, 'thumb.jpg', true)}">Descargar miniatura</a>` : ''}<a class="gd-button" href="${file(p, 'captions.srt', true)}">Subtítulos (.srt)</a></div>${yt}`;
  }

  function infoHtml(p) {
    const { esc } = ui();
    const meta = p.meta ? `<h3>Publicación</h3><div class="gd-details"><div><span>Título</span><b>${esc(p.meta.title)}</b></div><div><span>Etiquetas</span><b>${esc((p.meta.tags || []).join(', '))}</b></div></div><pre class="pd-desc">${esc(p.meta.description)}</pre>` : '';
    const review = p.review?.issues?.length ? `<h3>Observaciones de la revisión</h3><ul class="pd-list">${p.review.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '';
    const scenes = p.scenes?.length ? `<details class="pd-script"><summary>Guion · ${p.scenes.length} escenas</summary><ol>${p.scenes.map((s) => `<li>${esc(s.narration)} <small>${s.seconds ? s.seconds.toFixed(1) + ' s' : ''}${s.pending ? ' · generando escena' : s.hasClip ? ' · escena lista' : ''}</small></li>`).join('')}</ol></details>` : '';
    const research = p.research?.warnings?.length ? `<p class="gd-note">Datos a verificar: ${esc(p.research.warnings.join(' · '))}</p>` : '';
    return meta + review + scenes + research;
  }

  function detailHtml(p) {
    const { esc } = ui();
    videoKey = p.final ? `${p.id}:${p.final.seconds}` : '';
    return `<section class="gd-panel" id="pd-detail" data-id="${p.id}"><div class="gd-panelhead"><div><h2>${esc(titleOf(p))}</h2><p>${esc(p.campaignName || '')} · ${esc(p.channelName || '')} · ${Math.round(p.targetSeconds / 60 * 10) / 10} min objetivo · ${esc(p.settings?.resolution || '')}</p></div>${badgeFor(p)}</div>
      <div id="pd-actions">${actionsHtml(p)}</div>
      <div class="pd-layout"><div id="pd-steps">${stepsHtml(p)}</div><div><div id="pd-media">${mediaHtml(p)}</div><div id="pd-info">${infoHtml(p)}</div></div></div></section>`;
  }

  gd.pages = gd.pages || {};
  gd.pages.production = function productionView() {
    const { heading, empty, action } = ui();
    const head = heading('Producción', 'Genera piezas con el flujo de cada campaña y súbelas a YouTube.', action('+ Nueva pieza', 'pd-new'));
    schedule();
    if (!list) { refresh().then(() => { if (isOpen()) gd.render(); }); return head + empty('Cargando producción…'); }
    const body = list.length ? `<div class="gd-grid two" id="pd-list">${list.map(card).join('')}</div>` : empty('Todavía no hay piezas. Inicia la primera con «Nueva pieza».', action('+ Nueva pieza', 'pd-new'));
    const d = openId && detail && detail.id === openId ? detailHtml(detail) : '';
    return head + d + body + '<div class="gd-note">Las piezas se suben siempre en privado. Los costos son estimados con precios públicos; el cobro real aparece en la cuenta de cada proveedor.</div>';
  };

  const isOpen = () => Boolean(document.querySelector('#gd-content [data-act="pd-new"]'));

  /** Actualiza lo que cambia sin volver a dibujar el reproductor de video. */
  function patch() {
    if (!isOpen()) return;
    const l = document.getElementById('pd-list');
    if (l && list) l.innerHTML = list.map(card).join('');
    const d = document.getElementById('pd-detail');
    if (d && detail) {
      const key = detail.final ? `${detail.id}:${detail.final.seconds}` : '';
      if (key !== videoKey) { d.outerHTML = detailHtml(detail); return; }
      d.querySelector('#pd-actions').innerHTML = actionsHtml(detail);
      d.querySelector('#pd-steps').innerHTML = stepsHtml(detail);
      d.querySelector('#pd-info').innerHTML = infoHtml(detail);
      const links = d.querySelector('#pd-links');
      if (links) links.innerHTML = linksHtml(detail);
      const tag = d.querySelector('.gd-panelhead > .gd-tag');
      if (tag) tag.outerHTML = badgeFor(detail);
    }
  }

  function schedule() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (!isOpen()) { clearInterval(timer); return; }
      const watching = (list || []).some(active) || (detail && (active(detail) || detail.status === 'awaiting_approval'));
      if (!watching) return;
      await refresh();
      patch();
    }, 4000);
  }

  // ── Nueva pieza ────────────────────────────────────────────────────────────
  let estTimer = null;
  function newPiece() {
    const { esc, button, modal } = ui();
    if (!gd.campaigns.length) return gd.notify('Primero crea una campaña.');
    const chOf = (c) => gd.channels.find((ch) => ch.id === c.channelId);
    const pick = gd.campaigns.find((c) => chOf(c)?.connected && c.status === 'active') || gd.campaigns.find((c) => chOf(c)?.connected) || gd.campaigns[0];
    modal(`<div class="gd-panelhead"><div><h2>Nueva pieza</h2><p>Se produce con el flujo guardado de la campaña.</p></div>${button('Cerrar', 'close')}</div>
      <form id="pd-form" class="gd-form" novalidate>
        <label class="wide">Campaña<select name="campaignId">${gd.campaigns.map((c) => `<option value="${c.id}" ${c.id === pick.id ? 'selected' : ''}>${esc(c.name)} · ${esc(gd.channels.find((ch) => ch.id === c.channelId)?.name || '')}</option>`).join('')}</select></label>
        <label class="wide">Guion<select name="scriptMode"><option value="ia">Lo escribe Claude (tema libre o del piloto)</option><option value="referencia">Basado en un video de referencia</option><option value="propio">Tengo mi guion</option></select></label>
        <div class="wide pd-ref" hidden>
          <label>Enlace del video de referencia (opcional)<input name="refUrl" maxlength="300" placeholder="https://www.youtube.com/watch?v=…"></label>
          <label>Transcripción del video<textarea name="refTranscript" rows="8" maxlength="30000" placeholder="Pega aquí la transcripción completa (en YouTube: «…» → «Mostrar transcripción», o con NoteGPT)."></textarea></label>
          <p class="gd-note">Claude escribe un guion nuevo sobre el mismo tema y con la misma estructura (gancho, puntos, cierre), pero con sus palabras, otros ejemplos y datos nuevos. Si queda demasiado parecido a la referencia, se reescribe; así el canal no cae en contenido repetido.</p>
        </div>
        <div class="wide pd-own" hidden>
          <label>Tu guion<textarea name="ownScript" rows="12" maxlength="30000" placeholder="# Título del video&#10;&#10;Primer párrafo de narración. Se lee tal cual lo escribas.&#10;Visual: lo que quieres que se vea en este párrafo (opcional)&#10;&#10;Segundo párrafo…"></textarea></label>
          <div class="gd-flex"><label>O sube un archivo (.txt o .md)<input type="file" name="scriptFile" accept=".txt,.md,text/plain,text/markdown"></label><span class="gd-note" id="pd-own-count"></span></div>
          <p class="gd-note">Se narra palabra por palabra. Separa los bloques con una línea en blanco; si un bloque lleva «Visual: …» o una nota [entre corchetes], las escenas de ese bloque la siguen. Si no, Claude propone las tomas con tu Dirección visual. La duración sale del largo del texto (~150 palabras por minuto).</p>
        </div>
        <label class="wide pd-ia pd-topic">Tema (opcional)<input name="topic" maxlength="200" placeholder="Déjalo vacío y la investigación propone uno"></label>
        <label class="pd-ia">Duración<select name="targetSeconds">${[[120, '2 min'], [150, '2.5 min'], [180, '3 min'], [210, '3.5 min'], [240, '4 min'], [360, '6 min'], [480, '8 min']].map(([v, l]) => `<option value="${v}" ${v === 180 ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Resolución<select name="resolution"><option value="1080p">1080p</option><option value="720p">720p</option></select></label>
        <label class="wide pd-veo">Escenas<select name="sceneMode"><option value="mixto">Mixto: Veo en el gancho y con el personaje, imágenes en movimiento en el resto (recomendado)</option><option value="veo">Todo con Veo (máxima calidad, más caro)</option><option value="imagenes">Solo imágenes en movimiento (lo más barato)</option></select></label>
        <label class="pd-veo">Modelo de Veo<select name="veoModel"><option value="fast">Veo Fast (recomendado)</option><option value="standard">Veo estándar (máxima calidad)</option><option value="lite">Veo Lite (más barato)</option></select></label>
        <label>Límite de costo · USD<input name="costLimit" type="number" min="1" step="1" required></label>
        <div class="wide" id="pd-estimate"><p class="gd-note">Calculando costo…</p></div>
        <p class="gd-error" role="alert"></p>
        <div class="wide gd-flex"><button class="gd-action" type="submit">Iniciar producción</button>${button('Cancelar', 'close')}</div>
      </form>`);
    const form = document.getElementById('pd-form');
    let lastEstimate = null, touchedLimit = false;
    const own = () => form.scriptMode.value === 'propio';
    const refMode = () => form.scriptMode.value === 'referencia';
    const syncMode = () => {
      form.querySelector('.pd-own').hidden = !own();
      form.querySelector('.pd-ref').hidden = !refMode();
      form.querySelectorAll('.pd-ia').forEach((el) => { el.hidden = own() || (refMode() && el.classList.contains('pd-topic')); });
      const words = form.ownScript.value.trim().split(/\s+/).filter(Boolean).length;
      document.getElementById('pd-own-count').textContent = words ? `${words.toLocaleString('es-MX')} palabras · ≈ ${Math.max(0.5, Math.round(words / 150 * 2) / 2)} min` : '';
    };
    form.scriptMode.addEventListener('change', syncMode);
    form.ownScript.addEventListener('input', () => { syncMode(); clearTimeout(estTimer); estTimer = setTimeout(update, 600); });
    form.refTranscript.addEventListener('input', () => { clearTimeout(estTimer); estTimer = setTimeout(update, 600); });
    form.scriptFile.addEventListener('change', () => {
      const file = form.scriptFile.files[0];
      if (!file) return;
      if (file.size > 120000) { gd.notify('El archivo es muy grande: el guion admite hasta 30,000 caracteres.'); return; }
      const reader = new FileReader();
      reader.onload = () => { form.ownScript.value = String(reader.result).slice(0, 30000); syncMode(); update(); };
      reader.readAsText(file);
    });
    form.costLimit.addEventListener('input', () => { touchedLimit = true; });
    const update = async () => {
      const box = document.getElementById('pd-estimate');
      if (!box) return;
      if (refMode() && !form.refTranscript.value.trim()) { box.innerHTML = '<p class="gd-note">Pega la transcripción del video de referencia.</p>'; return; }
      if (own() && !form.ownScript.value.trim()) { box.innerHTML = '<p class="gd-note">Pega o sube tu guion para calcular la duración y el costo.</p>'; return; }
      try {
        const r = await gd.api.post('/api/productions/estimate', bodyOf(form));
        lastEstimate = r;
        form.querySelectorAll('.pd-veo').forEach((el) => { el.hidden = !r.usesVeo; });
        form.veoModel.closest('label').hidden = !r.usesVeo || form.sceneMode.value === 'imagenes';
        if (!touchedLimit) form.costLimit.value = Math.max(Math.ceil(r.estimate.total * 1.25), Math.ceil(r.suggestedLimit));
        const ch = r.channel;
        const os = r.ownScript;
        box.innerHTML = `<div class="pd-estimate"><strong>Costo estimado: ${money(r.estimate.total)} USD</strong><ul>${r.estimate.items.map((i) => `<li>${esc(i.label)}${i.included ? ' <span class="gd-note">(créditos de tu plan)</span>' : ''} <b>${money(i.usd)}</b></li>`).join('')}</ul>
          ${r.estimate.fromCredits ? `<p>De esto, <b>${money(r.estimate.fromCredits)}</b> sale de los créditos de tu plan de ElevenLabs. Pago aparte estimado: <b>${money(r.estimate.extra)} USD</b>.</p>` : ''}
          ${os ? `<p>Tu guion: <b>${os.words.toLocaleString('es-MX')} palabras</b> → ${os.scenes} escenas, ≈ ${Math.round(os.seconds / 6) / 10} min${os.title ? ` · «${esc(os.title)}»` : ''}${os.notes ? ` · ${os.notes} bloque(s) con nota visual` : ''}.</p>` : ''}
          <p>${r.estimate.scenes} escenas de ~8 s. Si el gasto llega al límite, la pieza se detiene antes de pagar más.</p>
          <p>Dirección visual: ${r.visual.type ? esc(r.visual.type) + (r.visual.character ? ' · personaje «' + esc(r.visual.character) + '»' : '') + ` · ${r.visual.refs} referencia(s)` : 'sin definir (puedes definirla en la campaña → Dirección visual)'}${r.visual.refs && form.veoModel.value === 'lite' ? ' · <b>Veo Lite no usa referencias</b>' : ''}</p>
          ${r.publishes ? (ch?.connected ? `<p>Al final se sube en <b>privado</b> a «${esc(ch.name)}», después de tu aprobación en Control de calidad.</p>` : `<p class="gd-error">El canal «${esc(ch?.name || '')}» no está conectado con YouTube: conéctalo en Conexiones o cambia la Publicación a «Manual».</p>`) : '<p>La publicación es manual: podrás descargar el video.</p>'}</div>`;
      } catch (err) { box.innerHTML = `<p class="gd-error">${esc(err.message)}</p>`; }
    };
    form.addEventListener('change', () => { clearTimeout(estTimer); estTimer = setTimeout(update, 150); });
    update();
    form.onsubmit = (e) => {
      e.preventDefault();
      const body = bodyOf(form);
      if (lastEstimate && !confirm(`Se cobrará en tus cuentas de proveedores hasta ${money(body.costLimit)} USD (estimado ${money(lastEstimate.estimate.total)}). ¿Iniciar la producción?`)) return;
      ui().submitting(form, async () => {
        const { production } = await gd.api.post('/api/productions', body);
        ui().closeModal();
        openId = production.id;
        await refresh();
        gd.render();
        gd.notify('Producción iniciada. Puedes cerrar el navegador: sigue en el servidor.');
      });
    };
  }
  const bodyOf = (form) => ({
    campaignId: Number(form.campaignId.value), topic: form.topic.value, targetSeconds: Number(form.targetSeconds.value),
    ownScript: form.scriptMode.value === 'propio' ? form.ownScript.value : '',
    refTranscript: form.scriptMode.value === 'referencia' ? form.refTranscript.value : '', refUrl: form.scriptMode.value === 'referencia' ? form.refUrl.value : '',
    resolution: form.resolution.value, veoModel: form.veoModel.value, sceneMode: form.sceneMode.value, costLimit: Number(form.costLimit.value)
  });

  // ── Acciones ───────────────────────────────────────────────────────────────
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !isOpen()) return;
    const a = b.dataset.act;
    const busy = async (fn) => { b.disabled = true; try { await fn(); } catch (err) { if (err.status !== 401) gd.notify(err.message); } finally { b.disabled = false; } };
    if (a === 'pd-new') newPiece();
    else if (a.startsWith('pd-open:')) busy(async () => {
      const id = Number(a.split(':')[1]);
      openId = openId === id ? null : id;
      detail = openId ? (await gd.api.get(`/api/productions/${openId}`)).production : null;
      gd.render();
      if (openId) document.getElementById('pd-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    else if (a === 'pd-approve') busy(async () => { detail = (await gd.api.post(`/api/productions/${openId}/approve`)).production; await refresh(); patch(); gd.notify('Aprobado: la producción continúa.'); });
    else if (a === 'pd-cancel') {
      if (!confirm('¿Cancelar esta pieza? Lo ya generado se conserva, pero no seguirá avanzando.')) return;
      busy(async () => { detail = (await gd.api.post(`/api/productions/${openId}/cancel`)).production; await refresh(); patch(); gd.notify('Pieza cancelada.'); });
    } else if (a === 'pd-retry') busy(async () => {
      const lim = document.getElementById('pd-newlimit');
      detail = (await gd.api.post(`/api/productions/${openId}/retry`, lim ? { costLimit: Number(lim.value) } : {})).production;
      await refresh(); patch(); gd.notify('Reintentando desde el paso pendiente.');
    });
  });

  window.addEventListener('gd:logout', () => { list = null; detail = null; openId = null; clearInterval(timer); });
})();
