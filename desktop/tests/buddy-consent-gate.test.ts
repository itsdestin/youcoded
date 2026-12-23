import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

/** The buddy consent gate lives in MAIN, not the settings screen: launch also turns the buddy on from a
 *  saved preference. On KDE Wayland a window-manager script must move him, and refusing it means no buddy.
 *  Users who never needed it (Windows, macOS, X11, XWayland) must never be refused. */

// Same electron mock the ipc-handlers suite uses, and for the same reason:
// importing ipc-handlers transitively loads main.ts, which touches Electron at
// module scope. whenReady must never resolve or main.ts runs its whole launch.
vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  return {
    app: {
      isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'),
      whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(),
      setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() },
      getGPUInfo: vi.fn(() => new Promise(() => {})),
    },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: BrowserWindowMock,
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
    screen: { on: vi.fn(), getAllDisplays: vi.fn(() => []), getPrimaryDisplay: vi.fn(() => ({ id: 1 })) },
  };
});

// The real one talks to KDE over DBus. Every answer below is supplied by hand so
// the whole gate is testable on any machine, including CI, with no desktop.
const helperStatusMock = vi.fn();
vi.mock('../src/main/kwin-helper', () => ({
  helperStatus: () => helperStatusMock(),
  installHelper: vi.fn(async () => ({ ok: true })),
  removeHelper: vi.fn(async () => ({ ok: true })),
  syncHelperOnLaunch: vi.fn(async () => {}),
}));

type Gate = typeof import('../src/main/buddy-helper-status');

// The first import of ipc-handlers pulls in most of main, so it gets its own budget.
const IPC_HANDLERS_FIRST_IMPORT_BUDGET_MS = 120_000;

/** A fresh module registry, so the cached status starts empty in each test. */
async function freshGate(): Promise<Gate> {
  vi.resetModules();
  return import('../src/main/buddy-helper-status');
}

describe('BUDDY_SHOW consent gate — when the buddy is refused', () => {
  // buddyShowRefusal is PURE — it is handed the status rather than looking one
  // up — so these share one module. Only the test that exercises the remembered
  // answer needs a registry of its own.
  let gate: Gate;
  beforeAll(async () => { gate = await freshGate(); }, IPC_HANDLERS_FIRST_IMPORT_BUDGET_MS);
  beforeEach(() => { helperStatusMock.mockReset(); });

  it('refuses when a helper is needed and it is not running', () => {
    const refusal = gate.buddyShowRefusal({ needed: true, supported: true, installed: false });
    expect(refusal).toBeTruthy();
  });

  it('refuses when a helper is needed and the desktop cannot run one, and says why', () => {
    // This is the state a KDE Plasma 5 or GNOME user is in. The reason comes
    // from the support check itself — it is never a guess at a cause.
    const refusal = gate.buddyShowRefusal({
      needed: true, supported: false, installed: false,
      reason: 'KWin is not running a Wayland session.',
    });
    expect(refusal).toBe('KWin is not running a Wayland session.');
  });

  it('refuses when the status lookup failed, so the answer about the helper is unknown', () => {
    // KDE not answering over DBus means a helper is needed and not known to run: refuse, never treat "unknown"
    // as yes.
    const refusal = gate.buddyShowRefusal({
      needed: true, supported: false, installed: false,
      reason: 'KWin did not answer over DBus, so this desktop could not be checked.',
    });
    expect(refusal).toBe('KWin did not answer over DBus, so this desktop could not be checked.');
  });

  it('still refuses after a lookup THROWS, once we already knew a helper was needed', async () => {
    gate = await freshGate();
    helperStatusMock.mockResolvedValueOnce({ needed: true, supported: true, installed: true });
    expect(gate.buddyShowRefusal(await gate.refreshBuddyHelperStatus())).toBeNull();

    // KDE stops answering mid-session. The buddy must not keep being allowed on
    // the strength of a stale "yes, the helper is running".
    helperStatusMock.mockRejectedValueOnce(new Error('qdbus6 timed out after 4000ms'));
    const after = await gate.refreshBuddyHelperStatus();
    expect(after).toMatchObject({ needed: true, installed: false });
    expect(gate.buddyShowRefusal(after)).toContain('qdbus6 timed out');
  });

  it('never invents a cause it has not been told', () => {
    // No reason from the support check → a plain statement of the fact, and
    // nothing more (docs/error-message-standards.md).
    const refusal = gate.buddyShowRefusal({ needed: true, supported: true, installed: false });
    expect(refusal).toMatch(/KDE helper/);
    // Only the fact: no cause is made up.
    expect(refusal).not.toMatch(/because|due to|timed out|permission/i);
  });
});

describe('BUDDY_SHOW consent gate — when the buddy is NOT refused', () => {
  let gate: Gate;
  beforeAll(async () => { gate = await freshGate(); });
  beforeEach(() => { helperStatusMock.mockReset(); });

  // The regression this file exists to prevent. `needed: false` is what every
  // one of these platforms reports, and every one of them must behave exactly
  // as it did before this feature existed.
  const NO_HELPER_NEEDED = [
    'Windows',
    'macOS',
    'Linux on X11',
    'Linux on Wayland, but the app is running through XWayland',
    'a remote browser',
  ];
  for (const platform of NO_HELPER_NEEDED) {
    it(`allows the buddy on ${platform}`, () => {
      expect(gate.buddyShowRefusal({ needed: false, supported: false, installed: false })).toBeNull();
    });
  }

  it('allows the buddy where a helper is needed AND running', () => {
    expect(gate.buddyShowRefusal({ needed: true, supported: true, installed: true })).toBeNull();
  });

  it('allows the buddy when a helper is somehow installed on a desktop that does not need one', () => {
    // A script added on Wayland, then an X11 login: it is inert there, so no refusal.
    expect(gate.buddyShowRefusal({ needed: false, supported: false, installed: true })).toBeNull();
  });

  it('allows the buddy when there is no answer at all', async () => {
    gate = await freshGate();
    // Fail safe: if the first lookup throws, assume no helper is needed. The other error would take a working
    // buddy away from everyone else.
    helperStatusMock.mockRejectedValueOnce(new Error('profile directory unreadable'));
    const status = await gate.refreshBuddyHelperStatus();
    expect(status).toMatchObject({ needed: false });
    expect(gate.buddyShowRefusal(status)).toBeNull();
    expect(gate.buddyShowRefusal(null)).toBeNull();
  });
});

describe('the cached status the drag path reads', () => {
  let gate: Gate;
  beforeEach(async () => {
    helperStatusMock.mockReset();
    gate = await freshGate();   // the cache is module state; each case starts empty
  });

  it('is empty until something asks, and never calls out on its own', () => {
    expect(gate.cachedBuddyHelperStatus()).toBeNull();
    expect(helperStatusMock).not.toHaveBeenCalled();
  });

  it('remembers the last answer so the drag loop never has to wait', async () => {
    helperStatusMock.mockResolvedValue({ needed: true, supported: true, installed: true });
    await gate.refreshBuddyHelperStatus();
    const calls = helperStatusMock.mock.calls.length;
    for (let frame = 0; frame < 60; frame++) gate.cachedBuddyHelperStatus();
    expect(helperStatusMock.mock.calls.length).toBe(calls);
  });
});

// That main.ts applies the gate is pinned by ast-grep: buddy-show-consults-refusal-gate,
// buddy-show-refuses-before-creating, buddy-drag-reads-cached-helper-status and buddy-work-area-*.

describe('losing the helper under a live buddy', () => {
  let gate: Gate;
  beforeEach(async () => {
    helperStatusMock.mockReset();
    gate = await freshGate();   // the cache is module state; each case starts empty
  });

  it('puts the buddy away when the helper stops being live', async () => {
    // Losing the helper must hide the buddy: the caption channel must not flip true→false while buddy windows
    // exist (moves become silent no-ops on Wayland and the windows open in the corner, undraggable). The
    // on-show re-check notices the script being switched off mid-session.
    const hide = vi.fn();
    gate.setBuddyHelperLostHandler(hide);
    try {
      helperStatusMock.mockResolvedValueOnce({ needed: true, supported: true, installed: true });
      await gate.refreshBuddyHelperStatus();
      expect(hide).not.toHaveBeenCalled();

      helperStatusMock.mockResolvedValueOnce({ needed: true, supported: true, installed: false });
      await gate.refreshBuddyHelperStatus();
      expect(hide).toHaveBeenCalledTimes(1);
    } finally {
      gate.setBuddyHelperLostHandler(null);
    }
  });

  it('does not put the buddy away when the helper was never live', async () => {
    const hide = vi.fn();
    gate.setBuddyHelperLostHandler(hide);
    try {
      helperStatusMock.mockResolvedValueOnce({ needed: false, supported: false, installed: false });
      await gate.refreshBuddyHelperStatus();
      helperStatusMock.mockResolvedValueOnce({ needed: false, supported: false, installed: false });
      await gate.refreshBuddyHelperStatus();
      expect(hide).not.toHaveBeenCalled();
    } finally {
      gate.setBuddyHelperLostHandler(null);
    }
  });

  it('keeps a working buddy when KDE only failed to answer one check', async () => {
    // A busy desktop just after login, or a slow DBus call: no evidence the script stopped.
    const hide = vi.fn();
    gate.setBuddyHelperLostHandler(hide);
    try {
      helperStatusMock.mockResolvedValueOnce({ needed: true, supported: true, installed: true });
      await gate.refreshBuddyHelperStatus();
      helperStatusMock.mockResolvedValueOnce({ needed: true, supported: false, installed: false, unanswered: true, reason: "KDE didn't answer" });
      const after = await gate.refreshBuddyHelperStatus();
      expect(hide).not.toHaveBeenCalled();
      expect(gate.buddyShowRefusal(after)).toBeNull();
      expect(gate.cachedBuddyHelperStatus()?.installed).toBe(true);
    } finally {
      gate.setBuddyHelperLostHandler(null);
    }
  });
});
