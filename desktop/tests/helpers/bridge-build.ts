// Builds the object preload.ts hands the page (window.claude), for real, so tests can call it.
// Shared by bridge-surface.test.ts (does every call exist on both sides) and bridge-arguments.test.ts
// (what does each call actually send).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

export interface PreloadCall { kind: 'invoke' | 'send' | 'on'; channel: string; args: unknown[] }

export interface BuildPreloadOptions {
  /** process.env as the sandboxed preload sees it (the kill switches such as YOUCODED_NATIVE=0). */
  env?: Record<string, string>;
  /** Try every call once (default). Off, the object is only built, so a test can call what it wants. */
  trial?: boolean;
}

/** The object preload hands the page, plus every channel it used while each call was tried once. */
export function buildPreload({ env = {}, trial = true }: BuildPreloadOptions = {}) {
  const js = ts.transpileModule(readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'preload.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const used = new Map<string, Set<string>>(); // call path -> channels it asks on
  const listens = new Map<string, Set<string>>(); // call path -> pushed channels it listens to
  const calls: PreloadCall[] = []; // everything sent, with its arguments, in order
  let current = '';
  const note = (ch: unknown) => { if (typeof ch === 'string' && current) (used.get(current) ?? used.set(current, new Set()).get(current)!).add(ch); };
  const ipcRenderer = {
    invoke: (ch: string, ...args: unknown[]) => { calls.push({ kind: 'invoke', channel: ch, args }); note(ch); return Promise.resolve(undefined); },
    send: (ch: string, ...args: unknown[]) => { calls.push({ kind: 'send', channel: ch, args }); note(ch); },
    sendSync: (ch: string) => { note(ch); return undefined; },
    // Listening is not asking: a pushed channel has no handler to find, so it is kept apart.
    on: (ch: string) => { calls.push({ kind: 'on', channel: ch, args: [] }); if (current) (listens.get(current) ?? listens.set(current, new Set()).get(current)!).add(ch); }, once: () => {},
    removeListener: () => {}, removeAllListeners: () => {}, off: () => {},
  };
  const exposed: Record<string, any> = {};
  const sandbox: any = {
    exports: {}, console, URLSearchParams, Date, Promise, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    process: { env, platform: 'linux', argv: [] },
    location: { search: '', href: 'file:///app/index.html', protocol: 'file:' },
    performance: { timeOrigin: 0, now: () => 0, getEntriesByType: () => [], getEntriesByName: () => [], mark: () => {} },
    document: { visibilityState: 'visible', hasFocus: () => true, documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, getElementsByTagName: () => ({ length: 0 }), addEventListener() {} },
    window: { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    require: () => ({ contextBridge: { exposeInMainWorld: (name: string, api: any) => { exposed[name] = api; } }, ipcRenderer, webFrame: { setZoomFactor() {}, getZoomFactor: () => 1 }, webUtils: { getPathForFile: () => '' } }),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(js, sandbox);
  const api = exposed.claude;
  if (trial) for (const p of paths(api)) {
    current = p;
    const fn = p.split('.').reduce((o, k) => o?.[k], api);
    // Each call is tried once with a callback-shaped argument, which satisfies both "call" and "listen" shapes.
    try { const r = fn(() => {}, () => {}, () => {}); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* an argument check; the channel was already noted or is checked by its own test */ }
  }
  current = '';
  calls.length = 0; // the trial calls above are not what a test asked for
  return { api, used, listens, calls };
}

/** Dotted paths of every function on the object. */
export function paths(o: any, prefix = ''): string[] {
  if (!o || typeof o !== 'object') return [];
  return Object.keys(o).flatMap((k) => typeof o[k] === 'function' ? [prefix + k] : paths(o[k], `${prefix}${k}.`)).sort();
}
