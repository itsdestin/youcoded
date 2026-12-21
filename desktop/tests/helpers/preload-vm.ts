// The desktop preload, run as a window runs it (transpiled, in a VM sandbox) with a real event emitter as `ipcRenderer`.
// Shared by tests/preload-session-play.test.ts and tests/agy-ipc-wiring.test.ts.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { vi } from 'vitest';

const preloadJs = ts.transpileModule(
  readFileSync(new URL('../../src/main/preload.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } },
).outputText;

/** Boot the preload with a real event emitter as `ipcRenderer`; return the `window.claude` it exposes and the emitter. */
export function bootPreload(): { claude: any; ipc: EventEmitter } {
  const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn(async () => undefined), send: vi.fn(), sendSync: vi.fn() });
  ipc.setMaxListeners(0);
  const exposed: Record<string, any> = {};
  vm.runInNewContext(preloadJs, {
    exports: {}, console, process: { env: {}, platform: 'linux', versions: {} }, location: { search: '' }, URLSearchParams, setTimeout, clearTimeout,
    require: () => ({
      contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed[name] = api; } },
      ipcRenderer: ipc, webFrame: { setZoomFactor: () => {} }, webUtils: { getPathForFile: () => '' },
    }),
  });
  return { claude: exposed.claude, ipc };
}

