import { DEFAULT_SERVER } from './config.js';
const $ = (id) => document.getElementById(id);

async function refresh() {
  const s = await chrome.storage.local.get({ server: DEFAULT_SERVER, token: '', running: false, status: 'En pausa', log: [], done: 0, failed: 0 });
  if (document.activeElement !== $('server')) $('server').value = s.server;
  if (document.activeElement !== $('token') && !$('token').value) $('token').value = s.token ? s.token.slice(0, 8) + '…' : '';
  $('toggle').textContent = s.running ? 'Pausar' : 'Empezar';
  $('toggle').className = s.running ? '' : 'red';
  $('dot').className = 'dot' + (s.running ? ' on' : '');
  $('status').textContent = s.running ? s.status : 'En pausa';
  $('counts').textContent = `${s.done} listas · ${s.failed} con error`;
  $('log').innerHTML = '';
  for (const line of s.log.slice(0, 30)) { const li = document.createElement('li'); li.textContent = line; $('log').appendChild(li); }
}

$('save').onclick = async () => {
  const token = $('token').value.trim();
  const msg = { type: 'save', server: $('server').value.trim() || DEFAULT_SERVER, token: token.endsWith('…') ? (await chrome.storage.local.get('token')).token : token };
  $('msg').textContent = 'Probando…';
  const r = await chrome.runtime.sendMessage(msg);
  $('msg').textContent = r.ok ? `Conectada a «${r.workspace}».` : r.error;
  refresh();
};
$('toggle').onclick = async () => {
  const { running } = await chrome.storage.local.get({ running: false });
  await chrome.runtime.sendMessage({ type: running ? 'stop' : 'start' });
  refresh();
};
chrome.storage.onChanged.addListener(refresh);
refresh();
