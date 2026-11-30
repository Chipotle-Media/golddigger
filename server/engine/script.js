/**
 * Guion propio: el equipo pega o sube su texto y Golddigger lo divide en escenas sin cambiar ni una palabra.
 *
 * Formato (todo opcional salvo el texto):
 *   # Título del video
 *   Párrafos de narración. Una línea en blanco separa bloques.
 *   Visual: lo que debe verse en ese bloque   ← también [entre corchetes] o «Imagen:»
 *   ESCENA 2                                  ← los encabezados de escena se ignoran
 */
export const WORDS_PER_SECOND = 2.5; // ritmo de narración en español (~150 palabras por minuto)
export const MAX_SCRIPT_CHARS = 30000;
const TARGET_WORDS = 18;
const MAX_WORDS = 24;

const VISUAL_RE = /^\s*(?:visual|imagen|toma|plano|b-?roll|video)\s*[:：-]\s*(.+)$/i;
const BRACKET_RE = /^\s*[[(]\s*(?:visual\s*[:：-]\s*)?(.+?)\s*[\])]\s*$/i;
const HEADER_RE = /^\s*(?:escena|scene|parte|bloque)\s*\d+\s*[:.\-–—]?\s*$/i;
const TITLE_RE = /^\s*(?:#\s+|t[ií]tulo\s*[:：]\s*)(.+)$/i;

const words = (s) => s.split(/\s+/).filter(Boolean);
export const countWords = (text) => words(String(text || '')).length;

/** Parte un texto en trozos de ~18 palabras respetando oraciones; corta en comas o, si no hay, por palabras. */
function chunk(text) {
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?…»"”])\s+(?=[¿¡«"“A-ZÁÉÍÓÚÑ0-9])/u).filter(Boolean);
  const pieces = [];
  for (const s of sentences) {
    if (words(s).length <= MAX_WORDS) { pieces.push(s); continue; }
    let buf = [];
    for (const part of s.split(/(?<=[,;:])\s+/)) {
      if (buf.length && words([...buf, part].join(' ')).length > TARGET_WORDS) { pieces.push(buf.join(' ')); buf = []; }
      buf.push(part);
    }
    if (buf.length) pieces.push(buf.join(' '));
  }
  // Fragmentos todavía largos (sin comas): por palabras.
  const split = pieces.flatMap((p) => {
    const w = words(p);
    if (w.length <= MAX_WORDS) return [p];
    const out = [];
    const parts = Math.ceil(w.length / TARGET_WORDS);
    const size = Math.ceil(w.length / parts);
    for (let i = 0; i < w.length; i += size) out.push(w.slice(i, i + size).join(' '));
    return out;
  });
  // Junta oraciones cortas hasta ~18 palabras.
  const scenes = [];
  for (const p of split) {
    const last = scenes.at(-1);
    if (last && words(last).length + words(p).length <= TARGET_WORDS + 2) scenes[scenes.length - 1] = `${last} ${p}`;
    else scenes.push(p);
  }
  return scenes;
}

export function parseOwnScript(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n').slice(0, MAX_SCRIPT_CHARS);
  let title = '';
  const blocks = [];
  let cur = { lines: [], notes: [] };
  const flush = () => { if (cur.lines.length) blocks.push(cur); else if (cur.notes.length && blocks.length) blocks.at(-1).notes.push(...cur.notes); cur = { lines: [], notes: [] }; };
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) { flush(); continue; }
    if (!title && !blocks.length && !cur.lines.length && TITLE_RE.test(t)) { title = TITLE_RE.exec(t)[1].trim(); continue; }
    if (HEADER_RE.test(t)) { flush(); continue; }
    const v = VISUAL_RE.exec(t) || BRACKET_RE.exec(t);
    if (v) { cur.notes.push(v[1].trim()); continue; }
    cur.lines.push(t);
  }
  flush();
  const scenes = [];
  for (const b of blocks) {
    const note = b.notes.join(' ').slice(0, 600);
    chunk(b.lines.join(' ')).forEach((narration, i) => scenes.push({ narration, note, continues: i > 0 }));
  }
  const total = scenes.reduce((a, s) => a + countWords(s.narration), 0);
  return { title: title.slice(0, 100), scenes, words: total, seconds: Math.round(total / WORDS_PER_SECOND) };
}
