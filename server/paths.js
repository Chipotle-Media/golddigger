import path from 'node:path';

/** Carpeta de datos persistentes (llave maestra, archivos de producción). Fuera del código: los despliegues no la tocan. */
export function dataDir(env = process.env) {
  return env.GD_DATA_DIR || (env.NODE_ENV === 'production' ? '/opt/golddigger/data' : path.resolve('.data'));
}
