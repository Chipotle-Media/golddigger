import { spawn } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

/** Utilidades de audio y video con ffmpeg/ffprobe (deben estar instalados en el servidor). */
const FFMPEG = process.env.GD_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.GD_FFPROBE || 'ffprobe';

function run(bin, args, { timeoutMs = 20 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-6000); });
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${bin} tardó demasiado.`)); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error(`${bin} no está instalado en el servidor.`) : e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${bin} falló: ${err.split('\n').filter(Boolean).slice(-3).join(' · ')}`));
    });
  });
}

export const ffmpeg = (args, opts) => run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], opts);

export async function hasFfmpeg() {
  try { await run(FFMPEG, ['-version'], { timeoutMs: 5000 }); return true; } catch { return false; }
}

export async function duration(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 30000 });
  const d = Number(out.trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error(`No se pudo leer la duración de ${path.basename(file)}.`);
  return d;
}

export async function hasAudio(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file], { timeoutMs: 30000 });
  return out.trim().length > 0;
}

const dims = (resolution) => (resolution === '720p' ? [1280, 720] : resolution === '1080x1920' ? [1080, 1920] : [1920, 1080]);

/** Escena: ajusta el clip a la duración exacta (recorta o congela el último cuadro), sin audio. Sin clip, fondo liso. */
export async function sceneSegment({ clip, seconds, out, resolution, clipSeconds }) {
  const [w, h] = dims(resolution);
  // Si la voz dura un poco más que el clip (hasta 35 %), se alarga el clip; si es mucho más, se congela el último cuadro.
  const ratio = clip && clipSeconds ? seconds / clipSeconds : 1;
  const stretch = ratio > 1.02 && ratio <= 1.35 ? `setpts=${ratio.toFixed(3)}*PTS,` : '';
  const vf = `${stretch}scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=30,tpad=stop_mode=clone:stop_duration=${Math.ceil(seconds) + 1},format=yuv420p`;
  const input = clip ? ['-i', clip] : ['-f', 'lavfi', '-i', `color=c=0x111111:s=${w}x${h}:r=30`];
  await ffmpeg([...input, '-t', seconds.toFixed(3), '-vf', vf, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', out]);
}

/** Imagen fija → clip con acercamiento lento (efecto Ken Burns). */
export async function imageToClip({ image, seconds, out, resolution, variant = 0 }) {
  const [w, h] = dims(resolution);
  const frames = Math.max(2, Math.ceil(seconds * 30));
  const D = frames - 1;
  // Movimiento suave tipo «Ken Burns», alternando acercar, alejar y paneos para que no se vea repetido.
  const moves = [
    `z='min(1+0.15*on/${D},1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
    `z='max(1.15-0.15*on/${D},1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
    `z='1.12':x='(iw-iw/zoom)*on/${D}':y='ih/2-(ih/zoom/2)'`,
    `z='1.12':x='(iw-iw/zoom)*(1-on/${D})':y='ih/2-(ih/zoom/2)'`
  ];
  await ffmpeg(['-loop', '1', '-i', image, '-t', seconds.toFixed(3),
    '-vf', `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},zoompan=${moves[variant % moves.length]}:d=${frames}:s=${w}x${h}:fps=30,format=yuv420p`,
    '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', out]);
}

/** Une segmentos y pistas: narración por escena (rellenada a su duración) + música de fondo con salida suave. */
export async function assemble({ segments, narrations, durations, music, out, workDir }) {
  await mkdir(workDir, { recursive: true });
  const list = path.join(workDir, 'segments.txt');
  await writeFile(list, segments.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join('\n'));
  const video = path.join(workDir, 'video.mp4');
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);

  const total = durations.reduce((a, b) => a + b, 0);
  const inputs = [], parts = [];
  let idx = -1;
  const add = (...args) => { inputs.push(...args); idx++; return idx; };
  narrations.forEach((file, i) => {
    const d = durations[i].toFixed(3);
    if (file) {
      const k = add('-i', file);
      parts.push(`[${k}:a]aresample=44100,aformat=channel_layouts=stereo,apad=whole_dur=${d},atrim=0:${d}[n${i}]`);
    } else {
      const k = add('-f', 'lavfi', '-t', d, '-i', 'anullsrc=r=44100:cl=stereo');
      parts.push(`[${k}:a]atrim=0:${d}[n${i}]`);
    }
  });
  parts.push(`${narrations.map((_, i) => `[n${i}]`).join('')}concat=n=${narrations.length}:v=0:a=1[voice]`);
  let mix = '[voice]';
  if (music) {
    const m = add('-stream_loop', '-1', '-i', music);
    parts.push(`[${m}:a]aresample=44100,aformat=channel_layouts=stereo,atrim=0:${total.toFixed(3)},volume=0.12,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, total - 3).toFixed(3)}:d=3[bg]`);
    parts.push('[voice][bg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]');
    mix = '[mix]';
  }
  const audio = path.join(workDir, 'audio.m4a');
  await ffmpeg([...inputs, '-filter_complex', parts.join(';'), '-map', mix, '-c:a', 'aac', '-b:a', '192k', '-t', total.toFixed(3), audio]);
  await ffmpeg(['-i', video, '-i', audio, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'copy', '-shortest', '-movflags', '+faststart', out]);
  return total;
}

/** Corta un tramo de audio (re-codificado para que el corte sea exacto). */
export async function cutAudio({ input, start, end, out }) {
  const args = ['-i', input, '-ss', Math.max(0, start).toFixed(3)];
  if (end !== null && end !== undefined) args.push('-to', end.toFixed(3));
  await ffmpeg([...args, '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '160k', out]);
}

/** Miniatura de YouTube: 1280×720 JPG (Google pide menos de 2 MB). */
export async function thumbnail({ input, out, atSeconds }) {
  const pre = atSeconds !== undefined ? ['-ss', String(atSeconds)] : [];
  await ffmpeg([...pre, '-i', input, '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-q:v', '3', out]);
}

/** Subtítulos SRT: reparte el texto de cada escena en frases cortas a lo largo de su duración. */
export function buildSrt(scenes) {
  const ts = (t) => {
    const ms = Math.round(t * 1000);
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
  };
  let t = 0, n = 1;
  const out = [];
  for (const sc of scenes) {
    const words = String(sc.narration || '').split(/\s+/).filter(Boolean);
    const chunks = [];
    for (let i = 0; i < words.length; i += 8) chunks.push(words.slice(i, i + 8).join(' '));
    const speak = Math.max(0.5, (sc.audioSeconds || sc.seconds) - 0.1);
    const totalChars = chunks.reduce((a, c) => a + c.length, 0) || 1;
    let local = t;
    for (const c of chunks) {
      const d = speak * (c.length / totalChars);
      out.push(`${n++}\n${ts(local)} --> ${ts(local + d)}\n${c}\n`);
      local += d;
    }
    t += sc.seconds;
  }
  return out.join('\n');
}
