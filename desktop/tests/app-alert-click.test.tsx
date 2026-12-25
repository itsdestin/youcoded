// @vitest-environment jsdom
// A clicked computer alert (and the buddy's "open main app") lands on that chat, even when Settings is over it.
// The real App over the workbench's fake backend (tests/helpers/busy-app.tsx).
import { it, expect, vi, beforeAll, afterEach } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The harness learns which chat is on screen from this probe.
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

beforeAll(async () => {
  await import('../src/renderer/App');
  await import('../src/renderer/components/SettingsPanel');
}, 120_000);
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('shows the asked-for chat, not the screen that was over it', async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  let focus: ((id: string) => void) | undefined;
  /** What the window last told the computer it shows: null while something covers the chat. */
  let shown: string | null = null;
  const app: BusyApp = await mountBusyApp({
    sessions: 2,
    beforeMount: (claude) => {
      const { buddy, attention } = claude as any;
      (claude as any).buddy = new Proxy({}, { get: (_t, k: string) => (k === 'onFocusSession' ? (cb: (id: string) => void) => { focus = cb; return () => {}; } : buddy?.[k]) });
      (claude as any).attention = new Proxy({}, { get: (_t, k: string) => (k === 'presence' ? (p: { sessionId: string | null }) => { shown = p.sessionId; } : attention?.[k]) });
    },
  });
  const first = app.visibleId();
  const gear = [...document.querySelectorAll<HTMLElement>('button')].find((b) => /settings/i.test(b.getAttribute('aria-label') ?? ''));
  expect(gear).toBeTruthy();
  await act(async () => { fireEvent.click(gear!); });
  await app.wait(600);
  expect(shown).toBeNull();

  const ids: string[] = (window as any).__workbenchStore.getState().sessions.map((s: { id: string }) => s.id);
  const other = ids.find((id) => id !== first)!;
  expect(other).toBeTruthy();
  await act(async () => { focus!(other); });
  await app.wait(600);
  expect(shown).toBe(other);
  expect(app.crashes()).toEqual([]);
});
