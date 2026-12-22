// @vitest-environment jsdom
//
// What a launch does with a buddy the user left on.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// jsdom in this suite ships NO localStorage — `window.localStorage` is undefined
// (the gap the retired tests/app-resume-session-listener.test.ts ran into), and on
// Node 26 the bare `localStorage` global is the runtime's own, disabled unless
// --localstorage-file is passed. The launch path reads and writes it, so the
// test supplies a real one.
const store = new Map<string, string>();
const localStorageShim = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => { store.clear(); },
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
for (const target of [globalThis, window]) {
  Object.defineProperty(target, 'localStorage', {
    value: localStorageShim, configurable: true, writable: true,
  });
}

type Calls = { show: number; helperStatus: number; installHelper: number };

/** The Electron-shaped bridge. `window` (window controls) is the marker the boot
 *  path uses to tell a real desktop app from a remote browser or Android. */
function installFakeClaude(opts: { electron?: boolean } = {}): Calls {
  const calls: Calls = { show: 0, helperStatus: 0, installHelper: 0 };
  (window as any).claude = {
    ...(opts.electron === false ? {} : { window: {} }),
    buddy: {
      show: async () => { calls.show++; return { ok: true }; },
      helperStatus: async () => { calls.helperStatus++; return { needed: true, installed: false }; },
      installHelper: async () => { calls.installHelper++; return { ok: true }; },
    },
  };
  return calls;
}

const ENABLED = 'youcoded-buddy-enabled';

/** Loads App.tsx fresh at a given URL. `buddyMode` is read from the query string
 *  at module scope, so a buddy-window test has to re-import. */
async function loadApp(search = '') {
  window.history.replaceState({}, '', search ? `/?${search}` : '/');
  vi.resetModules();
  return import('../src/renderer/App');
}

// The FIRST import of App.tsx transforms the whole renderer: measured 18.4 s
// alone on 2026-09-23 (32 cores, load average 77 from parallel suites), and past
// the suite's 30 s test budget inside a full run at that load. It is a one-time
// cost, so it is paid here under its own budget; each test's loadApp re-imports
// from the warm transform cache (~120 ms, same measurement).
const APP_FIRST_IMPORT_BUDGET_MS = 120_000;
beforeAll(async () => { await import('../src/renderer/App'); }, APP_FIRST_IMPORT_BUDGET_MS);

beforeEach(() => {
  localStorage.clear();
  delete (window as any).claude;
});

describe('bootBuddyOnLaunch', () => {
  it('re-opens a buddy that was on, without asking about or installing the helper', async () => {
    const { bootBuddyOnLaunch } = await loadApp();
    const calls = installFakeClaude();
    localStorage.setItem(ENABLED, '1');

    await bootBuddyOnLaunch();

    expect(calls).toEqual({ show: 1, helperStatus: 0, installHelper: 0 });
    expect(localStorage.getItem(ENABLED)).toBe('1');
  });

  it('clears the stored preference when the desktop says no', async () => {
    // Otherwise Settings → Buddy floater reads "On" with nothing on the desktop.
    const { bootBuddyOnLaunch } = await loadApp();
    installFakeClaude();
    (window as any).claude.buddy.show = async () => ({ ok: false, reason: 'no helper' });
    localStorage.setItem(ENABLED, '1');

    await bootBuddyOnLaunch();

    expect(localStorage.getItem(ENABLED)).toBe('0');
  });

  it('shows nothing in buddy windows, remote browsers or on Android', async () => {
    for (const [search, electron] of [['mode=buddy-chat', true], ['', false]] as const) {
      const { bootBuddyOnLaunch } = await loadApp(search);
      const calls = installFakeClaude({ electron });
      localStorage.setItem(ENABLED, '1');

      await bootBuddyOnLaunch();

      expect(calls.show).toBe(0);
    }
  });

  it('ignores the marker the old one-time hide left behind', async () => {
    const { bootBuddyOnLaunch } = await loadApp();
    const calls = installFakeClaude();
    localStorage.setItem('youcoded-buddy-linux-hidden-once', '1');
    localStorage.setItem(ENABLED, '1');

    await bootBuddyOnLaunch();

    expect(calls.show).toBe(1);
    expect(localStorage.getItem('youcoded-buddy-linux-hidden-once')).toBe('1');
  });
});
