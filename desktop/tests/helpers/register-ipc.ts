// Test entry to registerIpcHandlers: builds the runtime as main.ts does (createRuntime over the test's mocked Electron
// `app`) and passes it as argument 11, so tests keep their positional call shape.
import os from 'os';
import { app } from 'electron';
import { createRuntime } from '../../src/main/create-runtime';
import { createElectronPlatform } from '../../src/main/electron-platform';

export function registerWithRuntime(register: (...args: any[]) => any, ...args: any[]): any {
  const padded = [...args];
  while (padded.length < 12) padded.push(undefined);
  const [, sessionManager, window] = padded;
  // Real WebContents has its own liveness API; the window-only fakes predate recovery.
  if (window?.webContents && typeof window.webContents.isDestroyed !== 'function') {
    window.webContents.isDestroyed = () => window.isDestroyed?.() ?? false;
  }
  const registry = padded[8];
  // The status push now also fires when a background update download lands (#183 T2), so a hand-made registry needs the id list the push gate reads.
  if (registry && typeof registry.getWindowIds !== 'function') registry.getWindowIds = () => [];
  if (registry && typeof registry.getMainWindowIds !== 'function') {
    registry.getMainWindowIds = () => registry.getWindowIds?.() ?? [];
  }
    // Fills in the session-manager methods the core calls on terminal chunks, when a test's fake lacks them.
  if (sessionManager && typeof sessionManager.setChunkNoter !== 'function') sessionManager.setChunkNoter = () => {};
  if (sessionManager && typeof sessionManager.getPtySize !== 'function') sessionManager.getPtySize = () => null;
  const runtime = createRuntime({
    userDataDir: (app as any)?.getPath?.('userData') ?? os.tmpdir(),
    appVersion: (app as any)?.getVersion?.() ?? '0.0.0-test',
    platform: createElectronPlatform(),
    chatgptAuth: padded[10] ?? null, // argument 11 was chatgptAuth; it is the runtime's input now
    sessionManager,
  });
  padded[10] = runtime;
  return register(...padded);
}
