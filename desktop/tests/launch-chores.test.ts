// The launch order both boot files share is load-bearing: hooks, relay, old-clone cleanup, settings, MCP.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
const chores = vi.hoisted(() => ({
  runInstallHooksChore: vi.fn(async () => { order.push('install-hooks'); return { refused: undefined, repaired: 0 }; }),
  runSettingsChores: vi.fn(async (_o?: unknown) => { order.push('settings'); return { promptSuggestion: {}, retention: {} }; }),
  startLaunchSettingsRetry: vi.fn(),
}));
vi.mock('../src/main/launch-settings-chores', () => chores);
vi.mock('../src/main/mcp-reconciler', () => ({ reconcileMcp: vi.fn(async () => { order.push('mcp'); return {}; }) }));
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0', getPath: () => '/tmp' }, ipcMain: {}, BrowserWindow: { getAllWindows: () => [] } }));

const wizard = vi.hoisted(() => ({ usable: true, marked: vi.fn(async () => {}), built: 0 }));
vi.mock('../src/main/first-run', () => ({
  setupIsUsable: vi.fn(async () => wizard.usable),
  setupDownloadPending: () => false,
  markSetupCompleted: wizard.marked,
  FirstRunManager: class { step = ''; constructor() { wizard.built++; } forceStep(s: string) { this.step = s; } getState() { return { currentStep: this.step }; } },
}));
vi.mock('../src/main/prerequisite-installer', () => ({ detectAuth: vi.fn() }));

const { runLaunchChores, createLateFirstRun } = await import('../src/main/launch-chores');

const parts = (over: Record<string, unknown> = {}) => ({
  side: 'Main' as const, packaged: true, installHooks: true,
  sessionManager: { setPipeName: vi.fn() } as never,
  hookRelay: { start: vi.fn(async () => { order.push('relay'); }) } as never,
  afterHookRelay: () => { order.push('cleanup'); },
  ...over,
});

beforeEach(() => { order.length = 0; vi.clearAllMocks(); });

describe('runLaunchChores', () => {
  it('runs hooks, relay, cleanup, settings, then MCP', async () => {
    await runLaunchChores(parts());
    expect(order).toEqual(['install-hooks', 'relay', 'cleanup', 'settings', 'mcp']);
  });

  it('never installs hooks when told not to (dev profile)', async () => {
    await runLaunchChores(parts({ installHooks: false }));
    expect(chores.runInstallHooksChore).not.toHaveBeenCalled();
    expect(order).toEqual(['relay', 'cleanup', 'settings', 'mcp']);
  });

  it('keeps going and withholds the socket name when the relay cannot start', async () => {
    const sessionManager = { setPipeName: vi.fn() };
    await runLaunchChores(parts({ sessionManager, hookRelay: { start: async () => { throw new Error('nope'); } } }));
    expect(sessionManager.setPipeName).toHaveBeenCalledWith('');
    expect(order).toEqual(['install-hooks', 'cleanup', 'settings', 'mcp']);
  });

  it("passes the phone's settings flag through", async () => {
    await runLaunchChores(parts({ phone: true, side: 'Headless' }));
    expect(chores.runSettingsChores).toHaveBeenCalledWith({ phone: true });
  });
});

describe('createLateFirstRun', () => {
  const make = (onReopened = vi.fn()) => createLateFirstRun({
    side: 'Main', chatgptAuth: {} as never, hasUsableProvider: async () => true, antigravitySignedInLastTime: async () => false, onReopened,
  });

  it('answers COMPLETE and opens no wizard when a session can start', async () => {
    wizard.usable = true; wizard.built = 0;
    await expect(make().getState()).resolves.toEqual({ currentStep: 'COMPLETE' });
    expect(wizard.built).toBe(0);
  });

  it('records setup as done, then reopens one wizard at sign-in for concurrent callers', async () => {
    wizard.usable = false; wizard.built = 0;
    const onReopened = vi.fn();
    const late = make(onReopened);
    const [a, b] = await Promise.all([late.getState(), late.getState()]);
    expect(a).toEqual({ currentStep: 'AUTHENTICATE' });
    expect(b).toBe(a);
    expect(wizard.built).toBe(1);
    expect(wizard.marked).toHaveBeenCalled();
    expect(onReopened).toHaveBeenCalledWith(late.getManager());
    expect(late.getState()).toEqual({ currentStep: 'AUTHENTICATE' });
  });
});
