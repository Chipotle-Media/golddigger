/**
 * Estrategia de canales de referencia: busca los videos que más destacan en canales que ya funcionan en el nicho
 * (los que superan por mucho las vistas normales de su canal) para inspirar temas propios.
 * Solo se leen datos públicos (título, vistas, fecha); nunca se copian guiones ni recursos.
 */
const API = 'https://www.googleapis.com/youtube/v3';
const T = () => AbortSignal.timeout(15000);
export const MAX_REF_CHANNELS = 5;

/** Saca canales de YouTube de un texto libre: @handle, enlaces /@handle, /channel/UC…, /user/… o enlaces de videos. */
export function parseRefs(text) {
  const out = [];
  const add = (kind, value) => { if (!out.some((r) => r.kind === kind && r.value.toLowerCase() === value.toLowerCase())) out.push({ kind, value }); };
  const s = String(text || '');
  for (const m of s.matchAll(/youtube\.com\/channel\/(UC[\w-]{22})/g)) add('id', m[1]);
  for (const m of s.matchAll(/youtube\.com\/user\/([\w.-]{2,60})/g)) add('user', m[1]);
  for (const m of s.matchAll(/(?:youtube\.com\/(?:watch\?(?:[^ \n]*&)?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/g)) add('video', m[1]);
  for (const m of s.matchAll(/(?:^|[\s(,;]|youtube\.com\/)@([\w.-]{3,40})/g)) add('handle', m[1].replace(/\.$/, ''));
  return out.slice(0, MAX_REF_CHANNELS * 2);
}

export function isoSeconds(d) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(d || ''));
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}

const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : 0; };

async function get(f, token, pathAndQuery) {
  const res = await f(`${API}/${pathAndQuery}`, { headers: { Authorization: `Bearer ${token}` }, signal: T() });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body.error?.errors?.[0]?.reason;
    const err = new Error(reason === 'quotaExceeded' ? 'Se agotó la cuota diaria de la YouTube Data API.' : `YouTube: ${body.error?.message || res.status}`);
    err.reason = reason;
    throw err;
  }
  return body;
}

async function resolveChannel(f, token, ref) {
  const part = 'part=snippet,contentDetails,statistics';
  let q;
  if (ref.kind === 'id') q = `id=${ref.value}`;
  else if (ref.kind === 'handle') q = `forHandle=${encodeURIComponent('@' + ref.value)}`;
  else if (ref.kind === 'user') q = `forUsername=${encodeURIComponent(ref.value)}`;
  else if (ref.kind === 'video') {
    const v = (await get(f, token, `videos?part=snippet&id=${ref.value}`)).items?.[0];
    if (!v) return null;
    q = `id=${v.snippet.channelId}`;
  }
  const ch = (await get(f, token, `channels?${part}&${q}`)).items?.[0];
  return ch ? { id: ch.id, name: ch.snippet?.title || ch.id, uploads: ch.contentDetails?.relatedPlaylists?.uploads, subscribers: Number(ch.statistics?.subscriberCount || 0) } : null;
}

/**
 * Videos que destacan en los canales de referencia. `short` = formato vertical (≤ 3 min); si no, videos largos (≥ 2 min).
 * Devuelve { channels: [...], outliers: [{ title, views, score, channel, ageDays, url }], errors: [] }.
 */
export async function findOutliers(f, token, refs, { short = false, now = Date.now(), perChannel = 50, top = 10 } = {}) {
  const channels = [], videos = [], errors = [];
  for (const ref of refs) {
    if (channels.length >= MAX_REF_CHANNELS) break;
    try {
      const ch = await resolveChannel(f, token, ref);
      if (!ch?.uploads || channels.some((c) => c.id === ch.id)) { if (!ch) errors.push(`No se encontró el canal ${ref.kind === 'handle' ? '@' + ref.value : ref.value}.`); continue; }
      const ids = ((await get(f, token, `playlistItems?part=contentDetails&maxResults=${perChannel}&playlistId=${ch.uploads}`)).items || []).map((i) => i.contentDetails?.videoId).filter(Boolean);
      if (!ids.length) { channels.push({ ...ch, videos: 0 }); continue; }
      const items = (await get(f, token, `videos?part=snippet,statistics,contentDetails&id=${ids.join(',')}`)).items || [];
      const list = items.map((v) => ({
        id: v.id, title: v.snippet?.title || '', channel: ch.name, views: Number(v.statistics?.viewCount || 0),
        seconds: isoSeconds(v.contentDetails?.duration), ageDays: Math.max(0, (now - new Date(v.snippet?.publishedAt || now)) / 864e5),
        description: String(v.snippet?.description || '').slice(0, 300)
      })).filter((v) => (short ? v.seconds > 0 && v.seconds <= 180 : v.seconds >= 120));
      // Vistas «normales» del canal: mediana de los videos con al menos 3 días (los recientes aún no acumulan).
      const settled = list.filter((v) => v.ageDays >= 3);
      const base = median(settled.map((v) => v.views)) || 1;
      for (const v of settled) videos.push({ ...v, score: Math.round((v.views / base) * 10) / 10 });
      channels.push({ id: ch.id, name: ch.name, subscribers: ch.subscribers, videos: list.length, medianViews: Math.round(base) });
    } catch (err) {
      errors.push(err.message);
      if (err.reason === 'quotaExceeded') break;
    }
  }
  // Solo lo que de verdad destaca (1.5× o más); si nada destaca, los 3 más vistos como referencia.
  const sorted = videos.sort((a, b) => b.score - a.score || b.views - a.views);
  const strong = sorted.filter((v) => v.score >= 1.5);
  const outliers = (strong.length ? strong : sorted.slice(0, 3))
    .slice(0, top)
    .map(({ id, title, views, score, channel, ageDays, seconds, description }) => ({ title, views, score, channel, ageDays: Math.round(ageDays), minutes: Math.round(seconds / 6) / 10, description, url: `https://youtu.be/${id}` }));
  return { channels, outliers, errors };
}
