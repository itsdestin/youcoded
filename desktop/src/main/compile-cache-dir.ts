// Where the engine's compiled-code cache lives (bootstrap.ts turns the cache on).
//
// WHY not Node's default (os.tmpdir()): /tmp is emptied at every reboot on most Linux systems, and the launch that
// matters most — the app starting with the computer — is exactly the first one after a reboot. The platform's
// per-user cache folder survives reboots and is the place each OS expects throwaway caches. Plain path logic only:
// this runs before Electron's app object is ready, and before anything else is loaded.
import os from 'os';
import path from 'path';

export function compileCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'YouCoded', 'compile-cache');
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'YouCoded', 'compile-cache');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'youcoded', 'compile-cache');
}
