import { DEFAULT_SERVER } from './config.js';

/*
 * Golddigger · Flow
 * Toma de Golddigger los prompts pendientes y los genera en Google Flow con la sesión del usuario:
 *   personaje de referencia → prompt → «Iniciar generación» → espera la imagen → la sube a Golddigger.
 * Flow solo acepta clics reales, por eso los clics se hacen con chrome.debugger (Chrome muestra un aviso
 * de «depuración» mientras trabaja). Nada de esto toca contraseñas: usa la sesión de Flow ya abierta.
 */

const FLOW = 'https://flow.google.com/';
const state = { busy: false, attached: new Set() };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cfg() { return chrome.storage.local.get({ server: DEFAULT_SERVER, token: '', running: false, done: 0, failed: 0 }); }
async function log(msg) {
  const { log: list = [] } = await chrome.storage.local.get('log');
  list.unshift(`${new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${msg}`);
  await chrome.storage.local.set({ log: list.slice(0, 60) });
  // Copia al panel de Golddigger (para poder revisar desde ahí si algo se atora en Flow).
  const c = await cfg();
  if (c.token) fetch(c.server.replace(/\/$/, '') + '/api/extension/log', { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ line: `[v${chrome.runtime.getManifest().version}] ${msg}` }) }).catch(() => {});
}
// Mantiene vivo el service worker mientras trabaja (Chrome lo duerme tras ~30 s sin eventos).
let keepAlive = null;
const stayAwake = (on) => { clearInterval(keepAlive); if (on) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000); };
async function setStatus(status) { await chrome.storage.local.set({ status }); }

async function api(path, opts = {}) {
  const c = await cfg();
  if (!c.token) throw new Error('Falta la llave de Golddigger.');
  const res = await fetch(c.server.replace(/\/$/, '') + path, { ...opts, headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Golddigger respondió ${res.status}`);
  return body;
}

// ── Pestaña de Flow ───────────────────────────────────────────────────────────
async function waitTab(tabId, test, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Se cerró la pestaña de Flow.');
    if (tab.status === 'complete' && test(tab)) return tab;
    await sleep(500);
  }
  throw new Error('Flow tardó demasiado en cargar.');
}

async function flowTab() {
  const tabs = await chrome.tabs.query({ url: 'https://flow.google.com/project/*' });
  if (tabs.length) {
    let t = tabs[0];
    // Chrome «duerme» las pestañas en segundo plano (ahorro de memoria): se recarga para que Flow vuelva a estar vivo.
    if (t.discarded || t.status !== 'complete') { await chrome.tabs.reload(t.id); t = await waitTab(t.id, (x) => /\/project\//.test(x.url || '')); }
    // Espera a que la barra de la petición exista.
    for (let i = 0; i < 20; i++) { if (await inPage(t.id, () => Boolean(document.querySelector('.ProseMirror')))) return t; await sleep(750); }
    await chrome.tabs.reload(t.id);
    t = await waitTab(t.id, (x) => /\/project\//.test(x.url || ''));
    for (let i = 0; i < 20; i++) { if (await inPage(t.id, () => Boolean(document.querySelector('.ProseMirror')))) return t; await sleep(750); }
    const info = await inPage(t.id, pageInfo);
    throw new Error(`El proyecto de Flow no cargó la barra para escribir. ${info.url} · ${info.buttons}`.slice(0, 450));
  }
  await log('Abriendo un proyecto nuevo en Google Flow…');
  let tab = (await chrome.tabs.query({ url: 'https://flow.google.com/*' }))[0];
  if (!tab) tab = await chrome.tabs.create({ url: FLOW, active: false });
  else await chrome.tabs.update(tab.id, { url: FLOW });
  tab = await waitTab(tab.id, (t) => t.url?.startsWith(FLOW));
  if (/\/about/.test(tab.url) || /accounts\.google/.test(tab.url)) throw new Error('No hay sesión en Google Flow en este Chrome. Abre flow.google.com e inicia sesión.');
  let pos = null;
  for (let i = 0; i < 10 && !pos; i++) { await sleep(1000); pos = await inPage(tab.id, findByText, ['Nuevo proyecto', 'New project']); }
  if (pos) {
    await click(tab.id, pos);
    try { return await waitTab(tab.id, (t) => /\/project\//.test(t.url || ''), 20000); } catch { /* se intenta abrir uno existente */ }
  }
  // Si no se pudo crear, se abre el proyecto más reciente.
  const href = await inPage(tab.id, () => document.querySelector('a[href*="/project/"]')?.href || null);
  if (!href) throw new Error('No pude crear ni abrir un proyecto en Flow. Abre uno a mano («+ Nuevo proyecto») y deja la pestaña abierta.');
  await chrome.tabs.update(tab.id, { url: href });
  return waitTab(tab.id, (t) => /\/project\//.test(t.url || ''), 30000);
}

// ── Clics reales con el depurador ─────────────────────────────────────────────
async function attach(tabId) {
  if (state.attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, '1.3');
  state.attached.add(tabId);
  // Que la página se comporte como si tuviera el foco aunque la ventana esté detrás.
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
}
chrome.debugger.onDetach.addListener((src) => state.attached.delete(src.tabId));
async function detachAll() { for (const id of state.attached) await chrome.debugger.detach({ tabId: id }).catch(() => {}); state.attached.clear(); }
const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params);

async function click(tabId, { x, y }) {
  await attach(tabId);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(60);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(400);
}
async function pressEnter(tabId) {
  await attach(tabId);
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(300);
}
function editorText() { return (document.querySelector('.ProseMirror')?.innerText || '').trim(); }
function focusEditorEnd() { const ed = document.querySelector('.ProseMirror'); if (!ed) return false; ed.focus(); const sel = getSelection(); sel.selectAllChildren(ed); sel.collapseToEnd(); return true; }
async function pressEscape(tabId) {
  await attach(tabId);
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(300);
}

async function inPage(tabId, func, ...args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'MAIN' });
  return r?.result;
}

// ── Funciones que corren dentro de Flow ───────────────────────────────────────
function findByLabel(labels) {
  const els = [...document.querySelectorAll('button,[role=button],[role=radio],a')];
  const el = els.find((e) => labels.includes(e.getAttribute('aria-label')) && e.offsetParent);
  if (!el) return null;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
function findByText(texts) {
  // Cualquier elemento visible cuyo texto termine así (en Flow, «Nuevo proyecto» no es un <button>); se elige el más pequeño.
  const els = [...document.querySelectorAll('button,[role=button],[role=radio],a,mat-button-toggle,div,span')]
    .filter((e) => e.offsetParent && texts.some((t) => (e.innerText || '').replace(/\s+/g, ' ').trim().endsWith(t)) && (e.innerText || '').length < 60);
  els.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
  const el = els[0];
  if (!el) return null;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
/** Botón por el nombre de su ícono de Material (igual en cualquier idioma). `scope`: 'prompt' = barra de la petición, 'overlay' = diálogos. */
function findByIcon(icons, scope) {
  const ed = document.querySelector('.ProseMirror');
  let root = document;
  if (scope === 'overlay') root = document.querySelector('.cdk-overlay-container') || document;
  if (scope === 'prompt' && ed) { let p = ed; for (let i = 0; i < 8 && p.parentElement; i++) { p = p.parentElement; if (p.querySelectorAll('button').length >= 3) break; } root = p; }
  const btn = [...root.querySelectorAll('button')].find((b) => {
    if (!b.offsetParent && scope !== 'any') return false;
    const icon = (b.querySelector('mat-icon, i, .material-icons, .material-symbols-outlined, .google-symbols')?.textContent || '').trim();
    return icons.includes(icon) || icons.includes((b.innerText || '').trim());
  });
  if (!btn) return null;
  btn.scrollIntoView({ block: 'center' });
  const rc = btn.getBoundingClientRect();
  return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2 };
}
/** Botón de ajustes de la barra: el que muestra el modelo, la proporción (crop_…) y la cantidad (x1…x4). */
function findSettings() {
  const b = [...document.querySelectorAll('button')].find((e) => e.offsetParent && /crop_|x[1-4]\b/.test(e.innerText || '') && /x[1-4]/.test(e.innerText || ''));
  if (!b) return null;
  const rc = b.getBoundingClientRect();
  return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2, text: b.innerText.replace(/\s+/g, ' ') };
}
/** Interruptor «Agente de Flow»: si está encendido, Flow oculta los ajustes de imagen. */
function agentSwitchOn() {
  const b = document.querySelector('flow-agent-mode-switch button[aria-pressed="true"]');
  if (!b || !b.offsetParent) return null;
  const rc = b.getBoundingClientRect();
  return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2 };
}
function settingsButton() {
  const b = document.querySelector('button.settings-trigger-button:not([hidden])');
  if (!b || !b.offsetParent) return null;
  const rc = b.getBoundingClientRect();
  return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2 };
}
function pageInfo() {
  return { url: location.href, lang: document.documentElement.lang, buttons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent).slice(-14).map((b) => `${b.getAttribute('aria-label') || ''}|${(b.innerText || '').replace(/\s+/g, ' ').slice(0, 30)}`).join(' ; ') };
}
function settingsSummary() {
  const b = [...document.querySelectorAll('button')].find((e) => e.offsetParent && /x[1-4]/.test(e.innerText || '') && /crop_|banana|imagen|image/i.test(e.innerText || ''));
  return b ? b.innerText.replace(/\s+/g, ' ') : null;
}
function overlayRadio(text) {
  const el = [...document.querySelectorAll('.cdk-overlay-container button[role=radio]')].find((e) => { const t = e.innerText.replace(/\s+/g, ' ').trim(); return text === 'IMAGE' ? /^image\b/.test(t) : t.endsWith(text); });
  if (!el) return null;
  if (el.getAttribute('aria-checked') === 'true') return { checked: true };
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
function armUpload(b64, mime, name) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const file = new File([bytes], name, { type: mime });
  const orig = HTMLInputElement.prototype.click;
  window.__gdUploadDone = false;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') {
      const dt = new DataTransfer();
      dt.items.add(file);
      this.files = dt.files;
      this.dispatchEvent(new Event('change', { bubbles: true }));
      HTMLInputElement.prototype.click = orig;
      window.__gdUploadDone = true;
      return;
    }
    return orig.call(this);
  };
  setTimeout(() => { HTMLInputElement.prototype.click = orig; }, 20000);
  return true;
}
function clickUpload() {
  const ov = document.querySelector('.cdk-overlay-container') || document;
  const b = [...ov.querySelectorAll('button')].find((e) => ['Subir archivo multimedia', 'Upload media', 'Upload'].includes(e.getAttribute('aria-label')) || (e.querySelector('mat-icon')?.textContent || '').trim() === 'upload');
  if (!b) return false;
  b.click();
  return true;
}
/** Sube el personaje a la biblioteca del proyecto soltándolo sobre la barra (Flow acepta arrastrar y soltar). */
function dropUpload(b64, mime, name) {
  if ([...document.querySelectorAll('flow-grid-tile-container')].some((t) => t.getAttribute('aria-label') === name)) return 'ya estaba';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], name, { type: mime }));
  const target = document.querySelector('flow-base-prompt-box') || document.querySelector('.ProseMirror')?.closest('div');
  if (!target) return null;
  for (const t of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
  return 'subido';
}
function inLibrary(name) { return [...document.querySelectorAll('flow-grid-tile-container')].some((t) => t.getAttribute('aria-label') === name); }
function openPicker() {
  const b = [...document.querySelectorAll('button')].find((e) => ['Añadir ingredientes a ventana para peticiones', 'Add ingredients to prompt window', 'Add ingredients'].includes(e.getAttribute('aria-label')));
  if (!b) return false;
  if (b.getAttribute('aria-expanded') !== 'true') b.click();
  return true;
}
function pickOption(name) {
  const o = [...document.querySelectorAll('.cdk-overlay-container button[role=option]')].find((x) => (x.innerText || '').includes(name));
  if (!o) return document.querySelectorAll('.cdk-overlay-container button[role=option]').length ? 'sin-opcion' : 'sin-lista';
  o.click();
  return 'ok';
}
function clearChips() { for (const b of [...document.querySelectorAll('flow-ingredient-chip button')].filter((x) => x.innerText.trim() === 'cancel')) b.click(); return true; }
function chipCount() { return document.querySelectorAll('flow-ingredient-chip, .reference-ingredient-chip').length; }
function closeDialog() {
  const b = [...document.querySelectorAll('.cdk-overlay-container button')].find((e) => ['Cerrar', 'Close'].includes(e.getAttribute('aria-label')) || (e.querySelector('mat-icon')?.textContent || '').trim() === 'close');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
function typePrompt(text) {
  const ed = document.querySelector('.ProseMirror[contenteditable=true]');
  if (!ed) return false;
  ed.focus();
  document.execCommand('selectAll');
  document.execCommand('delete');
  document.execCommand('insertText', false, text);
  return ed.innerText.trim().slice(0, 30) === text.trim().slice(0, 30);
}
/** Marca los mosaicos que ya estaban antes de generar: así solo cuentan los nuevos (resultado o error), aunque la cuadrícula tenga cientos. */
function tileSources() {
  for (const t of document.querySelectorAll('flow-grid-tile-container')) t.dataset.gdOld = '1';
  const snack = [...document.querySelectorAll('[role=alert], .mat-mdc-snack-bar-label')].map((t) => t.innerText || '').join(' | ');
  return { count: document.querySelectorAll('flow-grid-tile-container').length, srcs: [...document.querySelectorAll('flow-grid-tile-container img')].map((i) => i.src), snack };
}
function newResult(before) {
  // Flow pone la generación nueva al principio de la cuadrícula. Solo se miran los mosaicos que no estaban antes (sin marca)
  // o que muestran una imagen que no estaba; las tarjetas de error viejas ya no cuentan.
  const seen = new Set(before.srcs);
  const tiles = [...document.querySelectorAll('flow-grid-tile-container')].slice(0, 6);
  const fresh = tiles.filter((t) => !t.dataset.gdOld || [...t.querySelectorAll('img')].some((i) => i.src && !seen.has(i.src)));
  for (const t of fresh) {
    const img = [...t.querySelectorAll('img')].find((i) => i.src && !seen.has(i.src));
    if (img && img.complete && Math.max(img.naturalWidth, img.naturalHeight) >= 700) return { src: img.src, label: t.getAttribute('aria-label') || '' };
  }
  const txt = fresh.map((t) => t.innerText || '').join(' | ');
  const busy = /\d{1,3}\s?%/.test(txt) || fresh.length > 0 && !/no se pudo|error|failed|couldn.t/i.test(txt);
  const snack = [...document.querySelectorAll('[role=alert], .mat-mdc-snack-bar-label')].map((t) => t.innerText || '').join(' | ');
  const newSnack = snack && snack !== before.snack ? snack : '';
  const err = [txt, newSnack].find((t) => /no se pudo|error|infring|política|policy|couldn.t|failed|inténtalo|límite|limit/i.test(t));
  const msg = err ? err.replace(/\b(warning|refresh|undo|delete_forever|close)\b/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) : null;
  return { busy: busy && !err, error: msg, limit: Boolean(msg && /límite de uso|usage limit|rate limit|demasiadas|too many/i.test(msg)) };
}
async function fetchAsDataUrl(src) {
  const r = await fetch(src, { credentials: 'include' });
  const b = await r.blob();
  return new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });
}

// ── Un trabajo ────────────────────────────────────────────────────────────────
async function ensureSettings(tabId, aspect) {
  // La versión nueva de Flow trae el «Agente de Flow» encendido: se apaga para usar el modo de imagen directo.
  const agent = await inPage(tabId, agentSwitchOn);
  if (agent) {
    await click(tabId, agent);
    for (let i = 0; i < 10 && (await inPage(tabId, agentSwitchOn)); i++) await sleep(400);
    if (await inPage(tabId, agentSwitchOn)) throw new Error('No pude apagar «Agente de Flow». Apágalo a mano (interruptor junto a la flecha de enviar) y vuelve a intentar.');
    await log('«Agente de Flow» apagado para generar imágenes directas');
    await sleep(800);
  }
  const sum = await inPage(tabId, settingsSummary);
  if (sum && sum.includes('x1') && sum.includes(aspect === '9:16' ? '9_16' : '16_9') && !/videocam/.test(sum)) return;
  const btn = (await inPage(tabId, settingsButton)) || (await inPage(tabId, findByLabel, ['Activador de ajustes', 'Settings', 'Settings trigger'])) || (await inPage(tabId, findSettings));
  if (!btn) { const info = await inPage(tabId, pageInfo); throw new Error(`No encontré los ajustes de Flow. Botones: ${info.buttons}`.slice(0, 450)); }
  await click(tabId, btn);
  await sleep(700);
  for (const t of [['IMAGE'], [aspect], ['x1']]) {
    let pos = null;
    for (const v of t) { pos = await inPage(tabId, overlayRadio, v); if (pos) break; }
    if (pos && !pos.checked) await click(tabId, pos);
  }
  await pressEscape(tabId);
}

/** Adjunta una imagen de referencia a la barra de Flow. Devuelve true si quedó como ingrediente. */
async function attachOne(tabId, ref) {
  const before = await inPage(tabId, chipCount);
  // Versión nueva de Flow: subir a la biblioteca (soltando el archivo) y elegirlo en la lista de ingredientes.
  if (!(await inPage(tabId, inLibrary, ref.name))) {
    await inPage(tabId, dropUpload, ref.data, ref.mime, ref.name);
    for (let i = 0; i < 30 && !(await inPage(tabId, inLibrary, ref.name)); i++) await sleep(1000);
  }
  if (await inPage(tabId, inLibrary, ref.name)) {
    await inPage(tabId, openPicker);
    let res = 'sin-lista';
    for (let i = 0; i < 8 && res === 'sin-lista'; i++) { await sleep(600); res = await inPage(tabId, pickOption, ref.name); }
    for (let i = 0; i < 10 && (await inPage(tabId, chipCount)) <= before; i++) await sleep(500);
    if ((await inPage(tabId, chipCount)) > before) return true;
    await pressEscape(tabId);
  }
  // Versión anterior de Flow: botón «Subir archivo multimedia» del diálogo de ingredientes.
  await inPage(tabId, armUpload, ref.data, ref.mime, ref.name);
  const add = (await inPage(tabId, findByLabel, ['Añadir ingredientes a ventana para peticiones', 'Add ingredients to prompt window', 'Add ingredients'])) || (await inPage(tabId, findByIcon, ['add'], 'prompt'));
  if (!add) return false;
  await click(tabId, add);
  await sleep(1200);
  if (!(await inPage(tabId, clickUpload))) { await pressEscape(tabId); return false; }
  for (let t0 = Date.now(); Date.now() - t0 < 25000;) { await sleep(1000); if ((await inPage(tabId, chipCount)) > before) break; }
  const close = await inPage(tabId, closeDialog);
  if (close) await click(tabId, close); else await pressEscape(tabId);
  return (await inPage(tabId, chipCount)) > before;
}

/** Referencias del trabajo: estilo visual (siempre que exista) y personaje (en las escenas donde aparece). */
async function attachRefs(tabId, job) {
  const { refs } = job.refs !== undefined ? await api(`/api/extension/jobs/${job.id}/refs`) : { refs: [await api(`/api/extension/jobs/${job.id}/character`)] };
  await inPage(tabId, clearChips);
  await sleep(300);
  const names = [];
  for (const ref of refs) {
    if (!(await attachOne(tabId, ref))) throw new Error(`No se pudo adjuntar la referencia de ${ref.kind === 'style' ? 'estilo' : 'personaje'} en Flow.`);
    names.push(ref.kind === 'style' ? 'estilo' : 'personaje');
  }
  return names;
}

async function runJob(job) {
  const what = job.scene === 0 ? 'Diseño del personaje' : `Escena ${job.scene}/${job.total}`;
  await setStatus(`${what} de «${job.project}»`);
  await log(`${what} · ${job.project}`);
  let tabId = null;
  try {
    const tab = await flowTab();
    tabId = tab.id;
    // Con el depurador conectado y el foco emulado, Flow se comporta como pestaña visible aunque esté de fondo o minimizada:
    // no hace falta ponerla al frente y puedes seguir trabajando en otras pestañas.
    await attach(tabId);
    if ((await inPage(tabId, () => document.visibilityState)) !== 'visible' && !tab.active) {
      await log('Flow seguía oculta: la pongo al frente en su ventana');
      await chrome.tabs.update(tabId, { active: true }); await sleep(1200);
    }
    await pressEscape(tabId); // cierra menús o ventanas que hayan quedado abiertos
    await log(`Pestaña de Flow lista (${tab.url.slice(0, 60)})`);
    await ensureSettings(tabId, job.aspect);
    await log('Ajustes: Imagen · ' + job.aspect + ' · x1');
    if (job.refs || job.hasCharacter) { const n = await attachRefs(tabId, job); await log(`Referencias adjuntadas: ${n.join(' y ')}`); }
    if (!(await inPage(tabId, typePrompt, job.prompt))) throw new Error('No pude escribir el prompt en Flow.');
    await log('Prompt escrito; iniciando generación');
    const before = await inPage(tabId, tileSources);
    const go = (await inPage(tabId, findByLabel, ['Iniciar generación', 'Start generation', 'Generate', 'Create'])) || (await inPage(tabId, findByIcon, ['arrow_forward'], 'prompt'));
    if (!go) throw new Error('No encontré el botón «Iniciar generación».');
    await click(tabId, go);
    // Si Flow no tomó el clic (el texto sigue en la barra), se reintenta con clic y luego con Enter.
    for (let k = 0; k < 2; k++) {
      await sleep(2500);
      if (!(await inPage(tabId, editorText))) break;
      if (k === 0) { const g2 = (await inPage(tabId, findByLabel, ['Iniciar generación', 'Start generation', 'Generate', 'Create'])) || (await inPage(tabId, findByIcon, ['arrow_forward'], 'prompt')); if (g2) await click(tabId, g2); }
      else { await inPage(tabId, focusEditorEnd); await pressEnter(tabId); }
      await log(k === 0 ? 'Reintento del clic en «Iniciar»' : 'Envío con Enter');
    }
    const t0 = Date.now();
    let res = null;
    while (Date.now() - t0 < 240000) {
      await sleep(2000);
      res = await inPage(tabId, newResult, before);
      if (res?.src) break;
      if (res?.limit) throw Object.assign(new Error(`Flow: ${res.error}`), { limit: true });
      if (res?.error && !res.busy && Date.now() - t0 > 6000) throw Object.assign(new Error(`Flow: ${res.error}`), { retry: false });
    }
    if (!res?.src) throw Object.assign(new Error('Flow no entregó la imagen en 4 minutos.'), { retry: true });
    await sleep(400);
    const image = await inPage(tabId, fetchAsDataUrl, res.src);
    await api(`/api/extension/jobs/${job.id}/result`, { method: 'POST', body: JSON.stringify({ image }) });
    await log(`Imagen recibida de Flow: «${(res.label || '').slice(0, 60)}»`);
    const c = await cfg();
    await chrome.storage.local.set({ done: c.done + 1 });
    await log(`✓ ${what}: lista`);
  } catch (err) {
    await log(`✗ ${what}: ${err.message}`);
    const c = await cfg();
    await chrome.storage.local.set({ failed: c.failed + 1 });
    await api(`/api/extension/jobs/${job.id}/result`, { method: 'POST', body: JSON.stringify({ error: err.message, retry: err.retry !== false, limit: Boolean(err.limit) }) }).catch(() => {});
    if (err.limit) return 'limit';
  }
}

const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
/** Si en Golddigger hay una versión más nueva, se recarga la extensión (lee de nuevo sus archivos de la carpeta). */
async function selfUpdate() {
  try {
    const { version } = await api('/api/extension/version');
    const mine = chrome.runtime.getManifest().version;
    if (!newer(version, mine)) return false;
    const { reloadTried = {} } = await chrome.storage.local.get('reloadTried');
    // Si los archivos de la carpeta aún no se actualizaron, se reintenta cada 10 minutos (no en cada vuelta).
    if (reloadTried.version === version && Date.now() - (reloadTried.at || 0) < 10 * 60 * 1000) return false;
    await chrome.storage.local.set({ reloadTried: { version, at: Date.now() } });
    await log(`Recargando para pasar de ${mine} a ${version}…`);
    chrome.runtime.reload();
    return true;
  } catch { return false; }
}

async function tick() {
  if (state.busy) return;
  const c = await cfg();
  if (!c.running || !c.token) return;
  if (await selfUpdate()) return;
  state.busy = true;
  stayAwake(true);
  try {
    for (let i = 0; i < 200; i++) {
      const { job } = await api('/api/extension/next', { method: 'POST', body: '{}' });
      if (!job) { await setStatus('Esperando trabajos de Golddigger…'); break; }
      if ((await runJob(job)) === 'limit') {
        // Flow pide esperar: se pausa unos minutos y se sigue solo (el trabajo vuelve a la cola sin gastar intento).
        await setStatus('Flow pidió una pausa por límite de uso; sigo en 5 minutos…');
        await log('Pausa de 5 minutos por el límite de uso de Flow');
        for (let w = 0; w < 30 && (await cfg()).running; w++) await sleep(10000);
      }
      if (!(await cfg()).running) break;
      if (await selfUpdate()) return; // versión nueva disponible: se recarga entre una imagen y otra
    }
  } catch (err) {
    await setStatus(`Error: ${err.message}`);
    await log(`Error: ${err.message}`);
  } finally {
    state.busy = false;
    stayAwake(false);
    await detachAll();
  }
}

chrome.alarms.create('gd-tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'gd-tick') tick(); });
chrome.runtime.onStartup.addListener(tick);
chrome.runtime.onInstalled.addListener(tick);

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'save') {
      await chrome.storage.local.set({ server: msg.server.replace(/\/$/, ''), token: msg.token.trim() });
      try { const r = await api('/api/extension/ping'); reply({ ok: true, workspace: r.workspace }); }
      catch (err) { reply({ ok: false, error: err.message }); }
      return;
    }
    if (msg.type === 'start') { await chrome.storage.local.set({ running: true }); await setStatus('Buscando trabajos…'); reply({ ok: true }); tick(); return; }
    if (msg.type === 'stop') { await chrome.storage.local.set({ running: false }); await setStatus('En pausa'); reply({ ok: true }); return; }
    reply({ ok: false });
  })();
  return true;
});
