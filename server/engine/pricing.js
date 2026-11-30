/**
 * Precios aproximados (USD) para estimar y llevar el costo de cada pieza.
 * Son referencias: el cobro real lo hace cada proveedor en su propia cuenta.
 */
export const PRICES = {
  claude: { input: 3 / 1e6, output: 15 / 1e6 },
  openaiText: { input: 2.5 / 1e6, output: 10 / 1e6 },
  elevenSpeechPerChar: 0.00018,
  openaiSpeechPerChar: 0.000015,
  elevenMusicPerMinute: 0.8,
  openaiImage: 0.07,
  geminiImage: 0.07,
  // Veo (Gemini API), por segundo generado.
  veo: { lite: { '720p': 0.05, '1080p': 0.08 }, fast: { '720p': 0.10, '1080p': 0.12 }, standard: { '720p': 0.40, '1080p': 0.40 } }
};

export const SCENE_SECONDS = 8;
export const sceneCount = (targetSeconds) => Math.max(2, Math.round(targetSeconds / SCENE_SECONDS));

export function veoRate(settings = {}) {
  const tier = PRICES.veo[settings.veoModel] || PRICES.veo.fast;
  return tier[settings.resolution] ?? tier['1080p'];
}

export const tokenCost = (provider, usage) => {
  const p = provider === 'anthropic' ? PRICES.claude : PRICES.openaiText;
  return usage.input * p.input + usage.output * p.output;
};

/** Estimación antes de iniciar, según las herramientas del flujo. */
export function estimate({ nodes, targetSeconds, settings }) {
  const scenes = sceneCount(targetSeconds);
  const items = [];
  const has = (type) => nodes.find((n) => n.type === type);
  const textSteps = nodes.filter((n) => ['Investigación', 'Guion', 'Revisión', 'Metadatos', 'Personalizado'].includes(n.type) && n.tool !== 'Manual').length;
  if (textSteps) items.push({ label: `Texto con IA (${textSteps} pasos)`, usd: 0.06 * textSteps });
  const voice = has('Narración');
  if (voice && voice.tool !== 'Manual') {
    const chars = targetSeconds * 15;
    items.push({ label: `Voz · ${voice.tool}`, usd: chars * (voice.tool.startsWith('OpenAI') ? PRICES.openaiSpeechPerChar : PRICES.elevenSpeechPerChar) });
  }
  const sc = has('Escenas');
  if (sc?.tool === 'Google Veo (API)') {
    items.push({ label: `Escenas con Veo · ${scenes} × ${SCENE_SECONDS} s (${settings.veoModel || 'fast'}, ${settings.resolution || '1080p'})`, usd: scenes * SCENE_SECONDS * veoRate(settings) });
  } else if (sc?.tool === 'Gemini Imágenes' || sc?.tool === 'OpenAI Imágenes') {
    items.push({ label: `Escenas con imágenes · ${scenes}`, usd: scenes * PRICES.geminiImage });
  }
  const music = has('Música');
  if (music?.tool === 'ElevenLabs Music') items.push({ label: 'Música · ElevenLabs', usd: (targetSeconds / 60) * PRICES.elevenMusicPerMinute });
  const thumb = has('Miniatura');
  if (thumb?.tool === 'Gemini Imágenes') items.push({ label: 'Miniatura · Gemini', usd: PRICES.geminiImage });
  const total = items.reduce((a, b) => a + b.usd, 0);
  return { scenes, items: items.map((i) => ({ ...i, usd: Math.round(i.usd * 100) / 100 })), total: Math.round(total * 100) / 100 };
}
