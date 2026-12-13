// Two-computer run 13: the engine tells a window that lost a chat to a move which tab now shows it, as the THIRD argument of `session:destroyed`. The desktop preload dropped it
// ("a desktop window never receives it"), so the window never carried the typed text and stayed on the moved chat's tab. Runs the real preload in a vm, like hitch-preload.test.ts.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const preload = ts.transpileModule(readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

describe('the preload\'s session:destroyed listener', () => {
  it('hands the renderer the id, the exit code AND the tab that now shows the chat', () => {
    const listeners: Record<string, Array<(...a: unknown[]) => void>> = {};
    const exposed: any[] = [];
    const sandbox: any = {
      exports: {}, process: { env: {}, platform: 'linux' }, location: { search: '', href: 'file:///x/index.html' }, URLSearchParams,
      performance: { timeOrigin: 0, getEntriesByType: () => [], getEntriesByName: () => [], now: () => 0 }, PerformanceObserver: class { static supportedEntryTypes: string[] = []; observe() {} },
      document: { visibilityState: 'visible', hasFocus: () => true, documentElement: { dataset: {} }, querySelector: () => null, getElementsByTagName: () => ({ length: 0 }) },
      window: { devicePixelRatio: 1, addEventListener: () => {} }, Date, setTimeout, clearTimeout,
      require: () => ({
        contextBridge: { exposeInMainWorld: (_n: string, api: any) => exposed.push(api) },
        ipcRenderer: { on: (ch: string, h: (...a: unknown[]) => void) => { (listeners[ch] ??= []).push(h); }, invoke: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
        webFrame: { setZoomFactor: vi.fn() },
      }),
    };
    vm.runInNewContext(preload, sandbox);
    const api = exposed.find((a) => a?.on?.sessionDestroyed);
    const got: unknown[][] = [];
    api.on.sessionDestroyed((...a: unknown[]) => got.push(a));
    for (const h of listeners['session:destroyed'] ?? []) h({}, 'old-tab', 0, 'new-watch-tab');
    expect(got).toEqual([['old-tab', 0, 'new-watch-tab']]);
  });
});
