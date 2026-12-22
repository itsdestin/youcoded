// The desktop preload, run as a window runs it (built, in a VM sandbox) with a real event emitter as `ipcRenderer`.
// Shared by tests/preload-session-play.test.ts and tests/agy-ipc-wiring.test.ts.
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { vi } from 'vitest';

/** The preload exactly as the build ships it: one bundled file that may require only `electron`. */
export const preloadJs = (() => {
  const out = mkdtempSync(path.join(tmpdir(), 'yc-preload-'));
  execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'build-preload.mjs'), out], { stdio: 'pipe' });
  const code = readFileSync(path.join(out, 'preload.js'), 'utf8');
  rmSync(out, { recursive: true, force: true });
  return code;
})();

/** Boot the preload with a real event emitter as `ipcRenderer`; return the `window.claude` it exposes and the emitter. */
export function bootPreload(): { claude: any; ipc: EventEmitter } {
  const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn(async () => undefined), send: vi.fn(), sendSync: vi.fn() });
  ipc.setMaxListeners(0);
  const exposed: Record<string, any> = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed[name] = api; } },
    ipcRenderer: ipc, webFrame: { setZoomFactor: () => {} }, webUtils: { getPathForFile: () => '' },
  };
  vm.runInNewContext(preloadJs, {
    exports: {}, console, process: { env: {}, platform: 'linux', versions: {} }, location: { search: '' }, URLSearchParams, setTimeout, clearTimeout,
    require: (id: string) => { if (id !== 'electron') throw new Error(`a sandboxed preload cannot require ${id}`); return electron; },
  });
  return { claude: exposed.claude, ipc };
}

