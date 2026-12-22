// Mounts the REAL App against the workbench fake backend with one Antigravity chat already open (the same lightweight mount
// tests/app-welcome-back-gating.test.tsx uses). The chat is seeded straight into the fake's session list, so no `agy` process
// is involved. Callers must `vi.mock` the four xterm modules themselves (vi.mock is hoisted per test file).
import React from 'react';
import { act, render } from '@testing-library/react';
import { afterAll } from 'vitest';
import { installMock } from '../../src/renderer/dev/workbench/install-mock';
import { getLatency } from '../../src/renderer/dev/workbench/mock-shim';

export const AGY_ID = 'agy-1';

// WHY (2026-12-21): the fake backend answers a moment late, so a panel that asked just before a file's last test ended got its answer after
// the page was gone: "window is not defined", with every test passing. A timer set now fires after the ones already waiting; three rounds,
// because an answer can lead to another question.
afterAll(async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, getLatency())); });

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(),
  };
}

export function agySession(over: Record<string, unknown> = {}) {
  return { id: AGY_ID, name: 'Antigravity chat', cwd: '/tmp/agy', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: Date.now(), provider: 'antigravity', ...over };
}

export async function mountAgyApp(opts: { sessions?: unknown[]; beforeRender?: () => void; keepStorage?: boolean; /** the buddy's chat window instead of the main one */ buddy?: boolean } = {}): Promise<void> {
  // keepStorage: the same window loaded again (a reload), which keeps what it had saved.
  if (!opts.keepStorage) for (const name of ['localStorage', 'sessionStorage'] as const) {
    const store = memoryStorage();
    Object.defineProperty(window, name, { value: store, configurable: true, writable: true });
    Object.defineProperty(globalThis, name, { value: store, configurable: true, writable: true });
  }
  HTMLElement.prototype.scrollIntoView = () => {};
  (globalThis as any).IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() => null) as any;
  delete (window as any).claude;
  delete (window as any).__workbenchStore;
  window.history.pushState({}, '', `/?scenario=default${opts.buddy ? '&view=buddy-chat' : ''}`);
  installMock();
  (window as any).__workbenchStore.setState((s: any) => ({ ...s, sessions: opts.sessions ?? [agySession()] }));
  opts.beforeRender?.();
  const App: React.ComponentType = opts.buddy ? (await import('../../src/renderer/components/buddy/BuddyChatApp')).BuddyChatApp : (await import('../../src/renderer/App')).default;
  document.getElementById('root')?.remove();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  await act(async () => { render(<App />, { container: root }); });
}

