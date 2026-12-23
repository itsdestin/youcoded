// Where the engine's compiled-code cache lives (bootstrap.ts turns the cache on).
//
// Not Node's default (os.tmpdir()): /tmp empties at reboot, and the launch at computer start matters most.
// Plain path logic only: this runs before Electron's app is ready and before anything else loads.
import os from 'os';
import path from 'path';

export function compileCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'YouCoded', 'compile-cache');
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'YouCoded', 'compile-cache');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'youcoded', 'compile-cache');
}

/**
 * Flush the compile cache once startup code has loaded. Node only writes it on a normal exit, which
 * Electron's quit and a phone killing the backend skip, so the cache would never be reused.
 */
export function saveCompileCache(): void {
  try {
    (require('module') as { flushCompileCache?: () => void }).flushCompileCache?.();
  } catch { /* benign: an unsaved cache only means the next launch compiles again, as it did before the cache */ }
}
