// Two-computer run 13: the engine tells a window that lost a chat to a move which tab now shows it. The desktop preload dropped the third argument of `session:destroyed`
// ("a desktop window never receives it"), so the window never carried the typed text and stayed on the moved chat's tab. Runs the real preload in a vm, like hitch-preload.test.ts.
// A move now has its OWN event (`session:handed-over`: old tab, new tab), because the third value of session:destroyed means the DESKTOP's focus for a phone or the web.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { tabNamedByDestroy } from '../src/renderer/state/hand-over-follow';

const preload = ts.transpileModule(readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

function boot() {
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
  return { api: exposed.find((a) => a?.on?.sessionDestroyed), listeners };
}

describe('the preload\'s move events', () => {
  it('session:destroyed hands the renderer the id, the exit code AND the tab named with it (a watch tab replaced by this device\'s own session)', () => {
    const { api, listeners } = boot();
    const got: unknown[][] = [];
    api.on.sessionDestroyed((...a: unknown[]) => got.push(a));
    for (const h of listeners['session:destroyed'] ?? []) h({}, 'old-tab', 0, 'new-tab', true, 'claude-code:c1');
    // (the last two: the end is a hand-over, and which chat moved; App.tsx keeps the old tab on screen with them)
    expect(got).toEqual([['old-tab', 0, 'new-tab', true, 'claude-code:c1']]);
  });
  it('session:handed-over hands the renderer the old tab and the tab that shows the chat now', () => {
    const { api, listeners } = boot();
    const got: unknown[][] = [];
    api.on.sessionHandedOver((...a: unknown[]) => got.push(a));
    for (const h of listeners['session:handed-over'] ?? []) h({}, 'old-tab', 'new-watch-tab');
    expect(got).toEqual([['old-tab', 'new-watch-tab']]);
  });
});

describe('what a session:destroyed third value means', () => {
  it('a replacement tab on a computer\'s own window; the desktop\'s focus (nothing to do with a move) on a phone or the web', () => {
    expect(tabNamedByDestroy(false, 'new-tab')).toBe('new-tab');
    expect(tabNamedByDestroy(false, undefined)).toBeNull();
    expect(tabNamedByDestroy(true, 'desktop-focus')).toBeNull();
  });
});
