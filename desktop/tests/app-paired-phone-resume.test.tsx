// @vitest-environment jsdom
// The REAL App on a phone with no chat of its own, paired with a computer that has some: the empty screen offers "Resume session", also when the chats arrive after it was drawn.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/device', async (real) => ({ ...(await real<typeof import('../src/renderer/device')>()), inPhoneApp: () => true }));

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { mountAgyApp } from './helpers/mount-agy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

describe('a phone that has just paired', () => {
  it('offers Resume session once the computer\'s chats have arrived', async () => {
    let rows: unknown[] = [];
    const listeners = new Set<() => void>();
    await mountAgyApp({ sessions: [], beforeRender: () => {
      const c = window.claude as any;
      const over = (target: any, parts: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in parts ? parts[k as string] : Reflect.get(t, k)) });
      (window as any).claude = over(c, {
        session: over(c.session, { browse: async () => rows }),
        mesh: over(c.mesh, { onNoticesChanged: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); } }),
      });
    } });
    await screen.findByRole('heading', { name: 'Create your first session' }, { timeout: 15_000 });
    expect(screen.queryByRole('button', { name: 'Resume session' })).toBeNull();
    rows = [{ sessionId: 'a', name: 'from the computer', projectSlug: 'p', projectPath: '/p', lastModified: 1, size: 1, provider: 'claude', mesh: { isThisDevice: false } }];
    await act(async () => { for (const cb of [...listeners]) cb(); });
    await screen.findByRole('button', { name: 'Resume session' });
    expect(screen.getByRole('heading', { name: 'Create a session' })).toBeTruthy();
  });
});
