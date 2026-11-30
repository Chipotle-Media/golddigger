import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOwnScript, countWords } from '../server/engine/script.js';

test('guion propio: título, notas visuales y escenas sin cambiar el texto', () => {
  const text = `# El faro que nadie enciende

ESCENA 1
En 1911, el faro de Isla Negra se apagó por última vez. Nadie volvió a subir sus escaleras.
Visual: faro abandonado al atardecer, niebla

[El Archivista revisa una caja de documentos]
El Archivista encontró la bitácora del último guardián, con páginas arrancadas, manchas de cera y una fecha subrayada tres veces, como si el guardián quisiera advertir algo que nunca se atrevió a escribir completo. ¿Qué vio esa noche?`;
  const r = parseOwnScript(text);
  assert.equal(r.title, 'El faro que nadie enciende');
  const narr = r.scenes.map((s) => s.narration).join(' ');
  const original = 'En 1911, el faro de Isla Negra se apagó por última vez. Nadie volvió a subir sus escaleras. El Archivista encontró la bitácora del último guardián, con páginas arrancadas, manchas de cera y una fecha subrayada tres veces, como si el guardián quisiera advertir algo que nunca se atrevió a escribir completo. ¿Qué vio esa noche?';
  assert.equal(narr, original, 'el texto se conserva palabra por palabra');
  assert.ok(r.scenes.every((s) => countWords(s.narration) <= 24), r.scenes.map((s) => countWords(s.narration)).join(','));
  assert.equal(r.scenes[0].note, 'faro abandonado al atardecer, niebla');
  const second = r.scenes.filter((s) => s.note.includes('Archivista'));
  assert.ok(second.length >= 2 && second.slice(1).every((s) => s.continues));
  assert.equal(r.words, countWords(original));
  assert.equal(r.seconds, Math.round(r.words / 2.5));
});

test('guion propio: texto corrido sin formato', () => {
  const words = Array.from({ length: 300 }, (_, i) => `palabra${i}`);
  const r = parseOwnScript(words.join(' '));
  assert.equal(r.scenes.map((s) => s.narration).join(' '), words.join(' '));
  assert.ok(r.scenes.length >= 12 && r.scenes.length <= 20, String(r.scenes.length));
  assert.equal(r.title, '');
});
