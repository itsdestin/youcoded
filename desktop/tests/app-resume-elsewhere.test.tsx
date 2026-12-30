// @vitest-environment jsdom
// The REAL App: resuming a chat that another window is showing. That window is brought forward; this one adds no tab,
// because a second tab would never update and its X would end the chat running over there.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, waitFor } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
const seam = vi.hoisted(() => ({ sessions: [] as any[], active: null as string | null }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => {
  const real = await importOriginal<any>(); const Real = real.default;
  return { ...real, default: (props: any) => { seam.sessions = props.sessions; seam.active = props.activeSessionId; return <Real {...props} />; } };
});

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { AGY_ID, mountAgyApp } from './helpers/mount-agy-app';
import { FRONT_TAB_EVENT } from '../src/renderer/components/mesh/resume-elsewhere';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

describe('resuming a chat open in another window', () => {
  it.each([{ elsewhere: true, tabs: [AGY_ID] }, { elsewhere: false, tabs: [AGY_ID, 'there'] }])('elsewhere: $elsewhere', async ({ elsewhere, tabs }) => {
    const create = vi.fn(async () => ({ id: 'there', name: 'Over there', cwd: '/p', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, provider: 'claude', reused: true, ...(elsewhere ? { elsewhere: true } : {}) }));
    await mountAgyApp({ beforeRender: () => {
      const { session } = window.claude as any;
      window.claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? create : Reflect.get(t, k)) });
    } });
    await waitFor(() => expect(seam.sessions.map((s) => s.id)).toEqual([AGY_ID]));
    await act(async () => { window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'there', projectSlug: 'p', projectPath: '/p' } })); });
    await waitFor(() => expect(create).toHaveBeenCalled());
    await act(async () => {});
    expect(seam.sessions.map((s) => s.id)).toEqual(tabs);
  });
});

describe('a press on a chat that already has a tab here', () => {
  it('brings that tab to the front, and ignores a tab this window does not have', async () => {
    const create = vi.fn(async () => ({ id: 'there', name: 'Over there', cwd: '/p', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, provider: 'claude' }));
    await mountAgyApp({ beforeRender: () => {
      const { session } = window.claude as any;
      window.claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? create : Reflect.get(t, k)) });
    } });
    await waitFor(() => expect(seam.sessions.map((s) => s.id)).toEqual([AGY_ID]));
    await act(async () => { window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'there', projectSlug: 'p', projectPath: '/p' } })); });
    await waitFor(() => expect(seam.active).toBe('there'));
    await act(async () => { window.dispatchEvent(new CustomEvent(FRONT_TAB_EVENT, { detail: AGY_ID })); });
    expect(seam.active).toBe(AGY_ID);
    await act(async () => { window.dispatchEvent(new CustomEvent(FRONT_TAB_EVENT, { detail: 'in-another-window' })); });
    expect(seam.active).toBe(AGY_ID);
  });
});

describe('a view tab put back at launch', () => {
  it('goes to its old place and leaves the chat on screen alone', async () => {
    const listening: Array<(info: unknown) => void> = [];
    const announce = (info: unknown): void => { listening.forEach((cb) => cb(info)); };
    await mountAgyApp({ beforeRender: () => {
      const c = window.claude as any; const on = c.on;
      c.on = new Proxy(on, { get: (t, k) => (k === 'sessionCreated' ? (cb: (info: unknown) => void) => { listening.push(cb); return t.sessionCreated(cb); } : Reflect.get(t, k)) });
    } });
    await waitFor(() => expect(seam.sessions.map((s) => s.id)).toEqual([AGY_ID]));
    await act(async () => { announce({ id: 'viewed', name: 'There', cwd: '/p', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, provider: 'claude', restored: { place: 0 } }); });
    expect(listening.length).toBeGreaterThan(0);
    await waitFor(() => expect(seam.sessions.map((s) => s.id)).toEqual(['viewed', AGY_ID]));
    expect(seam.active).toBe(AGY_ID);
  });
});
