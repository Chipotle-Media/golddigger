import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createServer } from '../server/index.js';
import { createMemoryStore } from '../server/store/memory.js';
import { createVault } from '../server/vault.js';
import { hashPassword } from '../server/auth.js';
import { ffmpeg, hasFfmpeg, duration, hasAudio } from '../server/engine/media.js';
import { zipFiles } from '../server/extension-routes.js';

const FF = await hasFfmpeg();

test('zip de la extensión: archivos legibles', () => {
  const zip = zipFiles([{ name: 'a/hola.txt', data: Buffer.from('hola mundo') }]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const nameLen = zip.readUInt16LE(26), size = zip.readUInt32LE(18);
  assert.equal(zip.slice(30, 30 + nameLen).toString(), 'a/hola.txt');
  assert.equal(zlib.inflateRawSync(zip.slice(30 + nameLen, 30 + nameLen + size)).toString(), 'hola mundo');
});

const stores = [['memoria', async () => createMemoryStore()]];
if (process.env.TEST_DATABASE_URL) {
  stores.push(['postgres', async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!/test/i.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL debe apuntar a una base de pruebas.');
    const { default: pg } = await import('pg');
    const c = new pg.Client(url); await c.connect();
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await c.end();
    const { createPostgresStore } = await import('../server/store/postgres.js');
    const st = await createPostgresStore(url); await st.migrate(); return st;
  }]);
}

for (const [label, makeStore] of stores) test(`estudio de punta a punta (${label}): referencia → guion → prompts → Flow (extensión) → voz → video → YouTube`, { skip: !FF && 'ffmpeg no está instalado' }, async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'gd-studio-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=12', '-c:a', 'libmp3lame', path.join(tmp, 'toma.mp3')]);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1376x768', '-frames:v', '1', path.join(tmp, 'img.png')]);
  const toma = await readFile(path.join(tmp, 'toma.mp3'));
  const img = await readFile(path.join(tmp, 'img.png'));

  const calls = [];
  const noCredit = label === 'postgres';
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const transcript = Array.from({ length: 8 }, (_, i) => `En el planeta todavía quedan animales que cazan personas y el número ${i + 1} vive donde nadie lo espera.`).join(' ');
  const guion = 'Hay criaturas que nos miran como presa. Y no son de película. La primera vive en los manglares de la India y nada mejor que cualquier atleta.\n\n' +
    'La segunda aparece en los ríos de África cuando baja el agua. Dicen que espera días sin moverse. La tercera caza de noche en los bosques de Rusia y casi nadie la ha visto. ' +
    'La última es la más pequeña de todas, pero la más peligrosa, porque nadie le teme. ¿Cuál de ellas te daría más miedo encontrar?';
  let synthetic = null;
  async function f(url, opts = {}) {
    const u = new URL(url);
    calls.push(`${opts.method || 'GET'} ${u.host}${u.pathname}`);
    if (u.host === 'api.anthropic.com' && u.pathname === '/v1/models') return json(200, { data: [{ id: 'claude-sonnet-prueba' }] });
    const gem = u.host === 'generativelanguage.googleapis.com' && u.pathname.endsWith(':generateContent');
    if (u.host === 'generativelanguage.googleapis.com' && u.pathname === '/v1beta/models') return json(200, { models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-3.1-flash' }, { name: 'models/gemini-3.1-flash-image' }] });
    if (u.host === 'api.anthropic.com' && u.pathname === '/v1/messages' && noCredit) return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } });
    if ((u.host === 'api.anthropic.com' && u.pathname === '/v1/messages') || gem) {
      const body = JSON.parse(opts.body);
      if (gem) assert.match(u.pathname, /gemini-3\.1-flash:generateContent/);
      const sys = gem ? body.systemInstruction.parts[0].text : body.system, msg = gem ? body.contents[0].parts[0].text : body.messages[0].content;
      let out;
      if (/guionista/.test(sys)) { assert.match(msg, /Transcripción del video de referencia/); out = { title: 'Las 4 criaturas que nos ven como comida', text: guion, newFacts: ['Dato A', 'Dato B', 'Dato C'] }; }
      else if (/director de arte/.test(sys) && /Decides si una historia/.test(sys)) out = { character: { needed: true, name: 'Explorador', description: 'A short cheerful explorer with a safari hat and green vest' } };
      else if (/director de arte/.test(sys)) { const [, a, n] = /Fragmentos (\d+) a \d+ \((\d+)\)/.exec(msg).map(Number); out = { prompts: Array.from({ length: n }, (_, k) => { const i = a - 1 + k; return i === 1 ? `A polar bear on the ice, scene ${i + 1}` : `The main character in scene ${i + 1}, jungle, cinematic light`; }) }; }
      else if (/estilos visuales/.test(sys)) { assert.ok(body.contents[0].parts[1].inlineData.data, 'la imagen de estilo va a Gemini'); out = { style: 'Moody watercolor illustration, muted teal and amber palette, soft paper texture' }; }
      else if (/editor de YouTube Shorts/.test(sys)) { assert.match(msg, /Escenas \(número/); out = { clips: [{ from: 1, to: 2, hook: 'Te ven como comida', title: 'Animales que cazan humanos', why: 'Gancho directo.' }, { from: 2, to: 3, hook: 'Se repite', title: 'x', why: 'Se encima con el primero.' }] }; }
      else if (/especialista en YouTube/.test(sys)) out = { title: 'Las 4 criaturas <que nos cazan>', description: 'Descripción.', tags: ['animales'] };
      if (gem) return json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 600 } });
      return json(200, { content: [{ type: 'text', text: JSON.stringify(out) }], usage: { input_tokens: 1000, output_tokens: 600 } });
    }
    if (u.host === 'api.elevenlabs.io' && u.pathname === '/v1/voices') return json(200, { voices: [{ voice_id: 'voz12345', name: 'Mateo', category: 'premade', labels: { accent: 'mexicano' }, preview_url: 'https://x/p.mp3' }] });
    if (u.host === 'api.elevenlabs.io' && u.pathname.endsWith('/with-timestamps')) {
      assert.match(u.pathname, /voz12345/);
      const text = JSON.parse(opts.body).text;
      const step = 11.5 / text.length;
      return json(200, { audio_base64: toma.toString('base64'), alignment: { characters: [...text], character_start_times_seconds: [...text].map((_, i) => i * step), character_end_times_seconds: [...text].map((_, i) => (i + 1) * step) } });
    }
    if (u.host === 'oauth2.googleapis.com') return json(200, { access_token: 'at', expires_in: 3600 });
    if (u.host === 'www.googleapis.com' && u.pathname === '/upload/youtube/v3/videos') {
      const meta = JSON.parse(opts.body);
      assert.equal(meta.status.privacyStatus, 'private');
      synthetic = meta.status.containsSyntheticMedia;
      assert.ok(!/[<>]/.test(meta.snippet.title));
      return new Response('', { status: 200, headers: { Location: 'https://upload.example/s' } });
    }
    if (u.host === 'upload.example') return json(200, { id: 'vid-9' });
    if (u.host === 'www.googleapis.com') return json(200, { id: 'x' });
    throw new Error('URL no simulada: ' + url);
  }

  const store = await makeStore();
  t.after(() => store.close());
  const vault = createVault({ key: randomBytes(32) });
  await store.createUser({ email: 'ana@example.com', name: 'Ana', passwordHash: await hashPassword('contrasena-segura'), workspaceName: 'Panel' });
  const ws = (await store.listWorkspaces())[0].id;
  for (const [prov, key] of [['anthropic', 'sk-ant'], ['elevenlabs', 'sk-el'], ['google_ai', 'AIza']]) await store.saveIntegration(ws, prov, { secretEnc: vault.encrypt(key), secretHint: '••', userId: 1 });
  await store.saveIntegration(ws, 'google_oauth', { config: { clientId: 'x.apps.googleusercontent.com' }, secretEnc: vault.encrypt('s'), secretHint: '••', userId: 1 });
  const channel = await store.connectChannel(ws, { externalId: 'UC1', name: 'Archivo Innombrable', handle: '@a', thumbnailUrl: null, metrics: {}, userId: 1, oauthEnc: vault.encrypt(JSON.stringify({ refreshToken: 'rt', accessToken: 'old', expiresAt: 0 })) });

  const server = createServer({ store, vault, fetchImpl: f, dataDir: tmp, publicUrl: 'https://golddigger.click' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null), res };
  };
  await call('POST', '/api/auth/login', { email: 'ana@example.com', password: 'contrasena-segura' });
  const idle = async (id) => {
    for (let i = 0; i < 600; i++) { const r = (await call('GET', `/api/studio/projects/${id}`)).data; if (r.project.status !== 'working') return r; await new Promise((x) => setTimeout(x, 100)); }
    throw new Error('Tiempo agotado');
  };

  // 1. Nuevo video + referencia
  const created = (await call('POST', '/api/studio/projects', { channelId: channel.id })).data;
  const id = created.project.id;
  assert.equal((await call('PATCH', `/api/studio/projects/${id}`, { reference: { url: 'https://ejemplo.com/x', transcript } })).status, 400);
  await call('PATCH', `/api/studio/projects/${id}`, { reference: { url: 'https://www.tiktok.com/@x/video/1', transcript }, settings: { minutes: 1, style: 'Caricatura 3D estilo Pixar' } });

  // 2. Guion nuevo
  await call('POST', `/api/studio/projects/${id}/script`, {});
  let v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  assert.equal(v.project.title, 'Las 4 criaturas que nos ven como comida');
  assert.equal(v.project.data.script.similarity, 0);
  assert.equal(v.project.data.textModel, noCredit ? 'Gemini (Claude sin saldo)' : 'Claude');

  // Memoria: personaje subido por el equipo. Postgres: personaje automático + referencia de estilo.
  const auto = noCredit;
  assert.equal((await call('POST', `/api/studio/projects/${id}/character`, { data: 'no-es-imagen' })).status, 400);
  if (!auto) await call('POST', `/api/studio/projects/${id}/character`, { data: img.toString('base64'), name: 'Archivista' });
  else assert.equal((await call('POST', `/api/studio/projects/${id}/style`, { data: img.toString('base64') })).status, 200);

  // 3. Prompts
  await call('POST', `/api/studio/projects/${id}/prompts`, {});
  v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  const scenes = v.project.data.scenes;
  assert.ok(scenes.length >= 3, String(scenes.length));
  assert.equal(scenes.map((s) => s.text).join(' '), guion.replace(/\n\n/g, ' '), 'el guion se reparte sin cambiar el texto');

  // 4. Imágenes con la extensión de Flow
  // Flow asistido (predeterminado): no se genera en el servidor; la página copia el prompt completo de cada escena.
  assert.equal(v.project.data.settings.imageEngine, 'manual');
  assert.equal((await call('POST', `/api/studio/projects/${id}/images`, {})).status, 400);
  assert.match(v.project.data.scenes[0].full, /Art style:/);
  assert.ok(v.project.data.characterFull, 'prompt del personaje para copiar');
  await call('PATCH', `/api/studio/projects/${id}`, { settings: { imageEngine: 'flow' } });
  assert.equal((await call('POST', `/api/studio/projects/${id}/images`, {})).status, 409, 'sin extensión conectada');
  const tk = (await call('POST', '/api/extension/tokens', { label: 'Chrome' })).data.token;
  assert.match(tk, /^gdx_/);
  const extH = { Authorization: `Bearer ${tk}`, Origin: 'chrome-extension://abcdefghijklmnop' };
  assert.equal((await call('GET', '/api/extension/ping', undefined, { Authorization: 'Bearer gdx_malamalamalamalamalamala' })).status, 401);
  assert.equal((await call('GET', '/api/extension/ping', undefined, extH)).data.workspace, 'Panel');
  v = (await call('POST', `/api/studio/projects/${id}/images`, {})).data;
  assert.equal(v.jobs.filter((j) => j.status === 'pending').length, scenes.length + (noCredit ? 1 : 0));
  if (auto) assert.equal(v.jobs[0].scene, 0, 'el personaje se diseña primero');
  assert.equal(v.project.data.character.needed, true);
  let first = true;
  for (;;) {
    const { job } = (await call('POST', '/api/extension/next', {}, extH)).data;
    if (!job) break;
    if (job.scene > 0) assert.match(job.prompt, auto ? /^\S.*\. Art style: Moody watercolor illustration/ : /^\S.*\. Art style: 3D animated cartoon, Pixar-like style/);
    if (auto) assert.ok(!/style reference image/.test(job.prompt), 'con el estilo descrito ya no se adjunta la imagen: ' + job.scene + ' ' + job.prompt);
    const { refs } = (await call('GET', `/api/extension/jobs/${job.id}/refs`, undefined, extH)).data;
    if (job.scene === 0) {
      assert.match(job.prompt, /Character design: A short cheerful explorer/);
      assert.deepEqual(refs.map((x) => x.kind), []);
      assert.match(job.prompt, /Art style: Moody watercolor/);
      assert.equal(job.aspect, '1:1');
    } else if (job.scene === 2) {
      assert.equal(job.hasCharacter, false, 'el oso no lleva al personaje');
      assert.deepEqual(refs.map((x) => x.kind), []);
    } else {
      assert.match(job.prompt, /reference image/);
      assert.equal(job.hasCharacter, true);
      assert.deepEqual(refs.map((x) => x.kind), ['character']);
      if (auto) assert.equal((await store.getProject(ws, id)).data.settings.character.source, 'auto');
    }
    if (first) { first = false; assert.equal((await call('POST', `/api/extension/jobs/${job.id}/result`, { error: 'Flow tardó', retry: true }, extH)).data.retry, true); continue; }
    assert.equal((await call('POST', `/api/extension/jobs/${job.id}/result`, { image: 'data:image/png;base64,' + img.toString('base64') }, extH)).status, 200);
  }
  v = (await call('GET', `/api/studio/projects/${id}`)).data;
  assert.ok(v.project.data.scenes.every((s) => s.image && s.source === 'flow'), 'todas las escenas con imagen de Flow');
  assert.equal((await call('GET', `/api/studio/projects/${id}/file?f=${encodeURIComponent(v.project.data.scenes[0].image)}`)).res.headers.get('content-type'), 'image/png');
  assert.equal((await call('GET', `/api/studio/projects/${id}/file?f=${encodeURIComponent('../secret.key')}`)).status, 404);

  // 5. Voz
  assert.equal((await call('GET', '/api/studio/voices')).data.voices[0].name, 'Mateo');
  await call('PATCH', `/api/studio/projects/${id}`, { settings: { voiceId: 'voz12345' } });
  await call('POST', `/api/studio/projects/${id}/voice`, {});
  v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  const total = v.project.data.scenes.reduce((a, s) => a + s.seconds, 0);
  assert.ok(Math.abs(total - v.project.data.voice.seconds) < 0.3, `${total} vs ${v.project.data.voice.seconds}`);

  // 6. Video
  await call('POST', `/api/studio/projects/${id}/render`, {});
  v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  const mp4 = path.join(tmp, 'studio', String(id), 'video.mp4');
  const d = await duration(mp4);
  assert.ok(Math.abs(d - v.project.data.voice.seconds) < 0.6, `duración ${d}`);
  assert.ok(await hasAudio(mp4));

  // 6b. Clips verticales
  await call('POST', `/api/studio/projects/${id}/clips`, {});
  v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  const clips = v.project.data.clips;
  assert.equal(clips.length, 1, 'el clip que se encima se descarta');
  assert.equal(clips[0].hook, 'Te ven como comida');
  const clipFile = path.join(tmp, 'studio', String(id), clips[0].file);
  assert.ok(await hasAudio(clipFile));
  const { execFileSync } = await import('node:child_process');
  assert.equal(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', clipFile]).toString().trim(), '1080,1920');
  assert.equal((await fetch(`${base}/api/studio/projects/${id}/file?f=${encodeURIComponent(clips[0].file)}`, { headers: { Cookie: cookie } })).status, 200);

  // 7. YouTube
  await call('POST', `/api/studio/projects/${id}/publish`, noCredit ? { aiLabel: true } : {});
  v = await idle(id);
  assert.equal(v.project.status, 'idle', v.project.error);
  assert.equal(v.project.data.youtube.url, 'https://youtu.be/vid-9');
  assert.equal(synthetic, noCredit, 'la etiqueta de IA de YouTube se decide por el estilo o por lo que marque el equipo');
  assert.equal(v.project.data.aiLabelAuto, false, 'caricatura/acuarela: no es realista');
  assert.equal(calls.filter((c) => /generativelanguage.*(image|interactions)/.test(c)).length, 0, 'sin costo de imágenes por API');

  // Descarga de la extensión
  const zip = await fetch(`${base}/api/extension/download`, { headers: { Cookie: cookie } });
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  const buf = Buffer.from(await zip.arrayBuffer());
  assert.ok(buf.includes(Buffer.from('golddigger-flow/manifest.json')));

  // Lista
  const list = (await call('GET', '/api/studio/projects')).data;
  assert.equal(list.projects[0].step, 7);
});
