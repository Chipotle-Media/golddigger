import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { createMemoryStore } from '../server/store/memory.js';
import { createVault } from '../server/vault.js';
import { hashPassword } from '../server/auth.js';
import { createEngine } from '../server/engine/runner.js';
import { ffmpeg, hasFfmpeg, duration, hasAudio } from '../server/engine/media.js';
import { estimate } from '../server/engine/pricing.js';
import { pickVeoScenes, overlap } from '../server/engine/steps.js';
import { defaultFlow } from '../server/catalog.js';

const FF = await hasFfmpeg();

test('estimación de costo según el flujo', () => {
  const e = estimate({ nodes: defaultFlow().map((n) => (n.type === 'Escenas' ? { ...n, tool: 'Google Veo (API)' } : n)), targetSeconds: 180, settings: { veoModel: 'fast', resolution: '1080p' } });
  assert.equal(e.scenes, 23);
  const veo = e.items.find((i) => i.label.startsWith('Escenas con Veo'));
  assert.equal(veo.usd, 22.08); // 23 escenas × 8 s × $0.12
  assert.ok(e.total > veo.usd);
  // Modo mixto (el predeterminado al crear piezas): Veo en 7 de 23 escenas y el resto con imágenes.
  const m = estimate({ nodes: defaultFlow().map((n) => (n.type === 'Escenas' ? { ...n, tool: 'Google Veo (API)' } : n)), targetSeconds: 180, settings: { veoModel: 'fast', resolution: '1080p', sceneMode: 'mixto' } });
  assert.equal(m.items.find((i) => i.label.startsWith('Escenas con Veo')).usd, 6.72);
  assert.equal(m.items.find((i) => i.label.startsWith('Escenas con imágenes')).usd, 1.12);
  assert.ok(m.total < 12, `total mixto ${m.total}`);
  assert.ok(m.fromCredits > 0 && Math.abs(m.extra + m.fromCredits - m.total) < 0.02);
});

test('parecido con la referencia: frases repetidas', () => {
  const ref = 'En el planeta todavía quedan cuatro animales que cuando ven a una persona no ven a una persona sino a su comida';
  assert.ok(overlap(ref, ref) > 0.9);
  assert.equal(overlap('Hay muy pocas especies que nos consideran presa; la primera vive en los manglares de la India', ref), 0);
  assert.ok(overlap('Dicen que en el planeta todavía quedan cuatro animales que cuando ven a una persona sienten hambre', ref) > 0.3);
});

test('modo mixto: gancho, personaje y el resto repartido', () => {
  const sc = (chars) => Array.from({ length: 23 }, (_, i) => ({ character: chars.includes(i) }));
  assert.deepEqual(pickVeoScenes(sc([]), 'veo').length, 23);
  assert.deepEqual(pickVeoScenes(sc([]), 'imagenes'), []);
  assert.deepEqual(pickVeoScenes(sc([5, 9, 15]), 'mixto'), [0, 1, 5, 9, 15, 19, 22]);
  const spread = pickVeoScenes(sc([]), 'mixto');
  assert.equal(spread.length, 7);
  assert.ok(spread.includes(0) && spread.includes(1) && spread.at(-1) > 15, String(spread));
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

for (const [label, makeStore] of stores) test(`producción de punta a punta (${label}) con proveedores simulados y ffmpeg real`, { skip: !FF && 'ffmpeg no está instalado' }, async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'gd-prod-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  // Archivos de muestra que devuelven los proveedores simulados
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:a', 'libmp3lame', path.join(tmp, 'voz.mp3')]);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=8', '-c:a', 'libmp3lame', path.join(tmp, 'musica.mp3')]);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=26', '-c:a', 'libmp3lame', path.join(tmp, 'toma.mp3')]);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=8', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(tmp, 'clip.mp4')]);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1536x1024', '-frames:v', '1', path.join(tmp, 'img.png')]);
  const media = {
    voz: await readFile(path.join(tmp, 'voz.mp3')), toma: await readFile(path.join(tmp, 'toma.mp3')), musica: await readFile(path.join(tmp, 'musica.mp3')),
    clip: await readFile(path.join(tmp, 'clip.mp4')), img: (await readFile(path.join(tmp, 'img.png'))).toString('base64')
  };

  const calls = [];
  const ops = new Map();
  let opSeq = 0;
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const scenesOf = (n) => Array.from({ length: n }, (_, i) => ({ narration: `Escena número ${i + 1} con una narración de prueba lo bastante larga para sonar natural.`, visual: `Wide cinematic shot ${i + 1}`, keywords: 'ancient ruins', character: i % 2 === 0 }));
  const veoBodies = [];
  const imageBodies = [];
  async function f(url, opts = {}) {
    const u = new URL(url);
    const h = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push(`${opts.method || 'GET'} ${u.host}${u.pathname}`);
    if (u.host === 'api.anthropic.com' && u.pathname === '/v1/models') return json(200, { data: [{ id: 'claude-sonnet-prueba' }, { id: 'claude-haiku-prueba' }] });
    if ((u.host === 'api.anthropic.com' && u.pathname === '/v1/messages') || (u.host === 'api.openai.com' && u.pathname === '/v1/chat/completions')) {
      const body = JSON.parse(opts.body);
      const isOpenAI = u.host === 'api.openai.com';
      if (!isOpenAI) assert.equal(body.model, 'claude-sonnet-prueba');
      const sys = isOpenAI ? body.messages[0].content : body.system;
      const userMsg = isOpenAI ? body.messages[1].content : body.messages[0].content;
      const n = Number(/exactamente (\d+) escenas/.exec(userMsg)?.[1] || 4);
      let out;
      if (/investigador/.test(sys)) { if (!/Tema pedido/.test(userMsg)) assert.match(userMsg, /Los 4 animales que cazan humanos/); out = { topic: 'La ciudad perdida de prueba', angle: 'Un enfoque nuevo', keyFacts: ['Dato 1'], sources: ['Fuente'], warnings: [], inspiredBy: 1 }; }
      else if (/guionista/.test(sys)) out = { title: 'La ciudad perdida', style: 'warm documentary', scenes: scenesOf(n) };
      else if (/verificador/.test(sys)) out = { approved: true, issues: ['Ajuste menor'], script: { title: 'La ciudad perdida (revisado)', style: 'warm documentary', scenes: scenesOf(4) } };
      else if (/director de fotografía/.test(sys)) {
        const k = Number(/exactamente (\d+):/.exec(userMsg)[1]);
        out = { title: 'No debe usarse', style: 'foggy coast', scenes: Array.from({ length: k }, (_, i) => ({ visual: `Lighthouse shot ${i + 1}`, keywords: 'lighthouse fog', character: /Archivista/.test(userMsg.split('\n').find((l) => l.startsWith(`${i + 1}. `)) || '') })) };
      }
      else if (/especialista en YouTube/.test(sys)) out = { title: 'La ciudad que desapareció <del mapa>', description: 'Resumen.\n0:00 Inicio\n0:10 Historia', tags: ['historia', 'misterio'], categoryId: '27' };
      else out = { result: 'ok' };
      if (isOpenAI) return json(200, { choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 800, completion_tokens: 300 } });
      return json(200, { content: [{ type: 'text', text: 'Aquí está: ' + JSON.stringify(out) }], usage: { input_tokens: 1000, output_tokens: 500 } });
    }
    if (u.host === 'api.elevenlabs.io' && u.pathname.endsWith('/with-timestamps')) {
      // Una sola toma de 26 s con marcas de tiempo repartidas entre los caracteres.
      const text = JSON.parse(opts.body).text;
      const step = 25.5 / text.length;
      return json(200, { audio_base64: media.toma.toString('base64'), alignment: { characters: [...text], character_start_times_seconds: [...text].map((_, i) => i * step), character_end_times_seconds: [...text].map((_, i) => (i + 1) * step) } });
    }
    if (u.host === 'api.elevenlabs.io' && u.pathname.startsWith('/v1/text-to-speech/')) return new Response(media.voz, { status: 200 });
    if (u.host === 'api.elevenlabs.io' && u.pathname === '/v1/music') {
      assert.equal(JSON.parse(opts.body).force_instrumental, true);
      return new Response(media.musica, { status: 200 });
    }
    if (u.host === 'generativelanguage.googleapis.com') {
      if (u.pathname === '/v1beta/models') return json(200, { models: [{ name: 'models/veo-3.1-generate-preview' }, { name: 'models/veo-3.1-fast-generate-preview' }, { name: 'models/gemini-3.1-flash-lite-image' }, { name: 'models/gemini-nano-banana-2.1' }] });
      if (u.pathname === '/v1beta/interactions') {
        const body = JSON.parse(opts.body);
        imageBodies.push(body);
        assert.equal(body.model, 'gemini-nano-banana-2.1');
        assert.equal(body.response_format.aspect_ratio, '16:9');
        return json(200, { steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: media.img }] }] });
      }
      if (u.pathname.endsWith(':predictLongRunning')) {
        const body = JSON.parse(opts.body);
        veoBodies.push(body);
        assert.equal(body.parameters.aspectRatio, '16:9');
        assert.equal(body.parameters.durationSeconds, 8);
        assert.match(u.pathname, /veo-3\.1-fast/);
        const name = `operations/op-${++opSeq}`;
        ops.set(name, 0);
        return json(200, { name });
      }
      if (u.pathname.startsWith('/v1beta/operations/')) {
        const name = u.pathname.replace('/v1beta/', '');
        const polls = ops.get(name) + 1; ops.set(name, polls);
        if (polls < 2) return json(200, { name, done: false });
        return json(200, { name, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: `https://generativelanguage.googleapis.com/v1beta/files/${name.split('/')[1]}:download` } }] } } });
      }
      if (u.pathname.includes(':download')) { assert.ok(h['x-goog-api-key']); return new Response(media.clip, { status: 200 }); }
    }
    if (u.host === 'www.googleapis.com' && u.pathname === '/youtube/v3/channels') return json(200, { items: [{ id: 'UCref', snippet: { title: 'Animales Animados' }, contentDetails: { relatedPlaylists: { uploads: 'UUref' } }, statistics: { subscriberCount: '1000' } }] });
    if (u.host === 'www.googleapis.com' && u.pathname === '/youtube/v3/playlistItems') return json(200, { items: ['a', 'b', 'c', 'd'].map((x) => ({ contentDetails: { videoId: `video0000${x}x` } })) });
    if (u.host === 'www.googleapis.com' && u.pathname === '/youtube/v3/videos') return json(200, { items: ['a', 'b', 'c', 'd'].map((x, i) => ({ id: `video0000${x}x`, snippet: { title: i === 2 ? 'Los 4 animales que cazan humanos' : `Normal ${x}`, publishedAt: '2026-01-01T00:00:00Z' }, statistics: { viewCount: String(i === 2 ? 500000 : 10000) }, contentDetails: { duration: 'PT10M' } })) });
    if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') return json(200, { access_token: 'at-nuevo', expires_in: 3600 });
    if (u.host === 'www.googleapis.com' && u.pathname === '/upload/youtube/v3/videos') {
      const meta = JSON.parse(opts.body);
      assert.equal(meta.status.privacyStatus, 'private');
      assert.equal(meta.status.containsSyntheticMedia, true);
      assert.ok(!/[<>]/.test(meta.snippet.title), 'sin signos < >');
      assert.equal(h.authorization, 'Bearer at-nuevo');
      return new Response('', { status: 200, headers: { Location: 'https://upload.example/sesion-1' } });
    }
    if (u.host === 'upload.example') { assert.ok(opts.body.length > 10000); return json(200, { id: 'vid-123' }); }
    if (u.host === 'www.googleapis.com' && u.pathname === '/upload/youtube/v3/thumbnails/set') return json(200, {});
    if (u.host === 'www.googleapis.com' && u.pathname === '/upload/youtube/v3/captions') { assert.match(String(opts.body), /-->/); return json(200, { id: 'cap-1' }); }
    throw new Error('URL no simulada: ' + url);
  }

  // Espacio de trabajo con llaves, canal conectado y campaña con escenas en Veo
  const store = await makeStore();
  t.after(() => store.close());
  const vault = createVault({ key: randomBytes(32) });
  await store.createUser({ email: 'ana@example.com', name: 'Ana', passwordHash: await hashPassword('contrasena-segura'), workspaceName: 'Panel' });
  const ws = (await store.listWorkspaces())[0].id;
  for (const [prov, key] of [['anthropic', 'sk-ant'], ['elevenlabs', 'sk-el'], ['google_ai', 'AIza']]) {
    await store.saveIntegration(ws, prov, { secretEnc: vault.encrypt(key), secretHint: '••••', userId: 1 });
  }
  await store.saveIntegration(ws, 'google_oauth', { config: { clientId: 'x.apps.googleusercontent.com' }, secretEnc: vault.encrypt('GOCSPX-x'), secretHint: '••••', userId: 1 });
  const channel = await store.connectChannel(ws, { externalId: 'UC-arch', name: 'Archivo Innombrable', handle: '@archivo', thumbnailUrl: null, metrics: {}, userId: 1,
    oauthEnc: vault.encrypt(JSON.stringify({ refreshToken: 'rt', accessToken: 'viejo', expiresAt: Date.now() - 1000 })) });
  const campaign = await store.createCampaign(ws, { name: 'Archivo · Misterios', channelId: channel.id, niche: 'Historia', references: 'Canal de referencia: @animalesanimados', format: 'Video largo · 16:9 · 6–8 min', days: 'Todos los días', time: '18:00', budgetMonthly: 100, maxPerPiece: 12, scriptTool: 'Claude', clipsTool: 'Google Veo', instructions: 'Tono misterioso', autoPublish: false, status: 'active' });
  // Flujo guardado antes con herramientas de OpenAI: deben cambiarse solas por Claude, ElevenLabs y Gemini.
  const legacy = { 'Investigación': 'OpenAI', 'Revisión': 'OpenAI', 'Narración': 'OpenAI Audio', 'Miniatura': 'OpenAI Imágenes', 'Metadatos': 'OpenAI' };
  const nodes = defaultFlow().map((n) => ({ ...n, retries: 0, ...(legacy[n.type] ? { tool: legacy[n.type] } : {}) }));
  await store.saveWorkflow(ws, campaign.id, { nodes, userId: 1 });

  const engine = createEngine({ store, vault, fetchImpl: f, dataDir: tmp, pollMs: 5, retryDelayMs: 5, log: { error() {} } });
  const server = createServer({ store, vault, engine, fetchImpl: f, dataDir: tmp });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { email: 'ana@example.com', password: 'contrasena-segura' });
  const until = async (fn, ms = 60000) => {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Tiempo agotado'); await new Promise((r) => setTimeout(r, 100)); }
  };

  // Dirección visual con personaje e imagen de referencia
  const vis = await call('PUT', `/api/campaigns/${campaign.id}/visual`, { type: 'Documental', style: 'Sepia tones, candle light', avoid: 'blood', characterName: 'El Archivista', characterDescription: 'Old man, grey beard, round glasses' });
  assert.equal(vis.status, 200);
  assert.equal((await call('PUT', `/api/campaigns/${campaign.id}/visual`, { type: 'Inventado' })).status, 400);
  assert.equal((await call('POST', `/api/campaigns/${campaign.id}/references`, { kind: 'Personaje', data: Buffer.from('no es imagen').toString('base64') })).status, 400);
  const png = 'data:image/png;base64,' + media.img;
  const up = await call('POST', `/api/campaigns/${campaign.id}/references`, { kind: 'Personaje', label: 'Vestuario', data: png });
  assert.equal(up.status, 200);
  const ref = up.data.campaign.visual.refs[0];
  assert.equal(ref.mime, 'image/png');
  assert.equal(up.data.campaign.visual.character.name, 'El Archivista');
  const img = await fetch(`${base}/api/campaigns/${campaign.id}/references/${ref.id}`, { headers: { Cookie: cookie } });
  assert.equal(img.headers.get('content-type'), 'image/png');
  await call('POST', `/api/campaigns/${campaign.id}/references`, { kind: 'Estilo', data: png });
  await call('POST', `/api/campaigns/${campaign.id}/references`, { kind: 'Escenario', data: png });
  assert.equal((await call('POST', `/api/campaigns/${campaign.id}/references`, { kind: 'Estilo', data: png })).status, 400, 'máximo 3');
  const third = (await call('GET', `/api/campaigns/${campaign.id}`)).data.campaign.visual.refs[2];
  assert.equal((await call('DELETE', `/api/campaigns/${campaign.id}/references/${third.id}`)).data.campaign.visual.refs.length, 2);

  // Estimar y validar límites
  const est = (await call('POST', '/api/productions/estimate', { campaignId: campaign.id, targetSeconds: 30, resolution: '1080p', veoModel: 'fast' })).data;
  assert.equal(est.usesVeo, true);
  assert.equal(est.channel.connected, true);
  assert.equal(est.estimate.scenes, 4);
  assert.equal((await call('POST', '/api/productions', { campaignId: campaign.id, targetSeconds: 30, costLimit: 0.5 })).status, 400);

  const created = await call('POST', '/api/productions', { campaignId: campaign.id, targetSeconds: 30, resolution: '1080p', veoModel: 'fast', sceneMode: 'veo', costLimit: 20 });
  assert.equal(created.status, 201);
  const id = created.data.production.id;

  // Se detiene en Control de calidad para aprobación
  const waiting = await until(async () => { const p = (await call('GET', `/api/productions/${id}`)).data.production; return p.status === 'awaiting_approval' || p.status === 'failed' ? p : null; });
  assert.equal(waiting.status, 'awaiting_approval', waiting.error || '');
  assert.match(waiting.waitingReason, /Control de calidad/);
  assert.equal(waiting.title, 'La ciudad que desapareció del mapa');
  assert.equal(waiting.scenes.length, 4);
  assert.match(waiting.steps.find((st) => st.type === 'Narración').summary, /Narración de corrido en una toma/);
  assert.equal(calls.filter((c) => c.includes('/with-timestamps')).length, 1, 'todo el guion en una sola llamada');
  assert.match(waiting.steps.find((st) => st.type === 'Investigación').summary, /inspirado en «Los 4 animales que cazan humanos» \(50× lo normal en Animales Animados\)/);
  assert.equal(waiting.research.inspiration.url, 'https://youtu.be/video0000cx');
  assert.ok(waiting.scenes.every((s) => s.hasClip));
  assert.ok(waiting.costTotal > 3.8 && waiting.costTotal <= 20, `costo ${waiting.costTotal}`);
  assert.equal(calls.filter((c) => c.includes(':predictLongRunning')).length, 4, 'una generación por escena');
  // Escenas con personaje: referencia de personaje + estilo; sin personaje: solo estilo. Siempre «allow_adult» con referencias.
  for (const b of veoBodies.slice(0, 4)) {
    const inst = b.instances[0];
    assert.match(inst.prompt, /^Documentary-style footage\./);
    assert.match(inst.prompt, /Sepia tones/);
    assert.match(inst.prompt, /blood/);
    assert.equal(b.parameters.personGeneration, 'allow_adult');
    assert.equal(b.parameters.durationSeconds, 8);
    assert.equal(inst.referenceImages[0].referenceType, 'asset');
    assert.equal(inst.referenceImages[0].image.inlineData.mimeType, 'image/png');
  }
  const withChar = veoBodies.slice(0, 4).filter((b) => /El Archivista looks exactly like this: Old man/.test(b.instances[0].prompt));
  assert.equal(withChar.length, 2);
  assert.ok(withChar.every((b) => b.instances[0].referenceImages.length === 2));
  assert.ok(veoBodies.slice(0, 4).filter((b) => !withChar.includes(b)).every((b) => b.instances[0].referenceImages.length === 1));
  assert.equal(calls.filter((c) => c.includes('/upload/youtube')).length, 0, 'no sube antes de aprobar');
  // Sin OpenAI: miniatura con Gemini y las referencias de la campaña.
  assert.equal(calls.filter((c) => c.includes('api.openai.com')).length, 0, 'no llama a OpenAI');
  assert.equal(imageBodies.length, 1);
  assert.match(imageBodies[0].input[0].text, /YouTube thumbnail/);
  assert.equal(imageBodies[0].input.filter((x) => x.type === 'image').length, 2);

  const final = path.join(tmp, 'productions', String(id), 'final.mp4');
  const d = await duration(final);
  assert.ok(d > 24 && d < 30, `duración ${d}`);
  assert.ok(await hasAudio(final));
  const video = await fetch(`${base}/api/productions/${id}/files/final.mp4`, { headers: { Cookie: cookie, Range: 'bytes=0-99' } });
  assert.equal(video.status, 206);
  assert.equal((await video.arrayBuffer()).byteLength, 100);
  assert.equal((await fetch(`${base}/api/productions/${id}/files/thumb.jpg`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/productions/${id}/files/..%2F..%2Fsecret.key`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${base}/api/productions/${id}/files/final.mp4`)).status, 401);

  // Aprobar → sube a YouTube en privado
  assert.equal((await call('POST', `/api/productions/${id}/approve`, {})).status, 200);
  const done = await until(async () => { const p = (await call('GET', `/api/productions/${id}`)).data.production; return ['done', 'failed'].includes(p.status) ? p : null; });
  assert.equal(done.status, 'done', done.error || '');
  assert.equal(done.youtubeVideoId, 'vid-123');
  assert.equal(done.youtube.url, 'https://youtu.be/vid-123');
  assert.equal(done.steps.find((s) => s.type === 'Medición').status, 'skipped');
  // El token renovado quedó guardado (cifrado)
  assert.equal(JSON.parse(vault.decrypt((await store.getChannelOAuth(ws, channel.id)).oauthEnc)).accessToken, 'at-nuevo');
  assert.equal((await call('GET', '/api/productions')).data.productions[0].status, 'done');

  // Límite de costo: falla antes de pagar escenas de más y se puede reintentar con un límite mayor
  const before = calls.filter((c) => c.includes(':predictLongRunning')).length;
  const tight = await store.createProduction(ws, { campaignId: campaign.id, channelId: channel.id, workflowVersion: 1, nodes, topic: 'Otro tema', targetSeconds: 30,
    settings: { resolution: '1080p', veoModel: 'fast', sceneMode: 'mixto' }, costLimit: 1, createdBy: 1 });
  engine.kick();
  const failed = await until(async () => { const p = (await call('GET', `/api/productions/${tight.id}`)).data.production; return ['failed', 'awaiting_approval', 'done'].includes(p.status) ? p : null; });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /límite de costo/);
  assert.equal(calls.filter((c) => c.includes(':predictLongRunning')).length, before, 'no generó escenas sin presupuesto');
  const retried = await call('POST', `/api/productions/${tight.id}/retry`, { costLimit: 20 });
  assert.equal(retried.status, 200);
  const waiting2 = await until(async () => { const p = (await call('GET', `/api/productions/${tight.id}`)).data.production; return ['failed', 'awaiting_approval', 'done'].includes(p.status) ? p : null; });
  assert.equal(waiting2.status, 'awaiting_approval', waiting2.error || '');
  // Mixto con 4 escenas: 2 con Veo (gancho) y 2 con imágenes de Gemini; más la miniatura.
  assert.equal(calls.filter((c) => c.includes(':predictLongRunning')).length, before + 2);
  assert.equal(imageBodies.length, 1 + 2 + 1);
  assert.match(waiting2.steps.find((st) => st.type === 'Escenas').summary, /2 escenas con Veo y 2 con imágenes/);
  assert.equal((await call('POST', `/api/productions/${tight.id}/cancel`, {})).data.production.status, 'canceled');

  // Guion propio: se narra tal cual, sin investigación, y Claude solo describe las tomas.
  const mine = '# El faro que nadie enciende\n\nEn 1911, el faro de Isla Negra se apagó por última vez. Nadie volvió a subir sus escaleras.\nVisual: faro abandonado al atardecer\n\n[El Archivista abre una caja]\nEl Archivista encontró la bitácora del último guardián. ¿Qué vio esa noche?';
  const estOwn = (await call('POST', '/api/productions/estimate', { campaignId: campaign.id, ownScript: mine, sceneMode: 'imagenes' })).data;
  assert.equal(estOwn.ownScript.title, 'El faro que nadie enciende');
  assert.equal(estOwn.ownScript.notes, 2);
  assert.equal(estOwn.estimate.scenes, estOwn.ownScript.scenes);
  const ownP = (await call('POST', '/api/productions', { campaignId: campaign.id, ownScript: mine, sceneMode: 'imagenes', costLimit: 20 })).data.production;
  engine.kick();
  const ownDone = await until(async () => { const p = (await call('GET', `/api/productions/${ownP.id}`)).data.production; return ['failed', 'awaiting_approval', 'done'].includes(p.status) ? p : null; });
  assert.equal(ownDone.status, 'awaiting_approval', ownDone.error || '');
  assert.equal(ownDone.steps.find((st) => st.type === 'Investigación').status, 'skipped');
  assert.equal(ownDone.title, 'La ciudad que desapareció del mapa'); // el título final lo proponen los metadatos
  assert.equal(ownDone.scenes.map((x) => x.narration).join(' '), 'En 1911, el faro de Isla Negra se apagó por última vez. Nadie volvió a subir sus escaleras. El Archivista encontró la bitácora del último guardián. ¿Qué vio esa noche?');
  assert.match(ownDone.steps.find((st) => st.type === 'Revisión').summary, /tu texto se conserva/);

  // Basado en un video de referencia (como con NoteGPT): guion nuevo, mismo tema, sin copiar frases.
  const transcript = Array.from({ length: 6 }, (_, i) => `En el planeta todavía quedan animales que cazan personas y el número ${i + 1} vive en los manglares, donde nadie lo espera.`).join(' ');
  assert.equal((await call('POST', '/api/productions', { campaignId: campaign.id, refTranscript: transcript, refUrl: 'https://ejemplo.com/x', costLimit: 20 })).status, 400);
  const refP = (await call('POST', '/api/productions', { campaignId: campaign.id, refTranscript: transcript, refUrl: 'https://www.youtube.com/watch?v=abcdefghijk', targetSeconds: 30, sceneMode: 'imagenes', costLimit: 20 })).data.production;
  engine.kick();
  const refDone = await until(async () => { const p = (await call('GET', `/api/productions/${refP.id}`)).data.production; return ['failed', 'awaiting_approval', 'done'].includes(p.status) ? p : null; });
  assert.equal(refDone.status, 'awaiting_approval', refDone.error || '');
  assert.equal(refDone.steps.find((st) => st.type === 'Investigación').status, 'skipped');
  assert.match(refDone.steps.find((st) => st.type === 'Guion').summary, /basado en la referencia \(0 % de frases en común\)/);
});
