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

const wizard = vi.hoisted(() => ({ usable: true, marked: vi.fn(async () => {}), built: 0, checks: 0, detectAuth: null as null | (() => Promise<{ installed: boolean }>) }));
vi.mock('../src/main/first-run', () => ({
  setupIsUsable: vi.fn(async (io: { detectAuth: () => Promise<{ installed: boolean }> }) => { wizard.checks++; wizard.detectAuth = io.detectAuth; return wizard.usable; }),
  setupDownloadPending: () => false,
  markSetupCompleted: wizard.marked,
  FirstRunManager: class { step = ''; constructor() { wizard.built++; } forceStep(s: string) { this.step = s; } getState() { return { currentStep: this.step }; } },
}));
const cliAuth = vi.hoisted(() => vi.fn(async () => ({ installed: false })));
vi.mock('../src/main/prerequisite-installer', () => ({ detectAuth: cliAuth }));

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
  const make = (onReopened = vi.fn(), over: Partial<Parameters<typeof createLateFirstRun>[0]> = {}) => createLateFirstRun({
    side: 'Main', chatgptAuth: {} as never, hasUsableProvider: async () => true, antigravitySignedInLastTime: async () => false, onReopened,
    claudeAccount: { status: async () => ({ state: 'signed-out' as const }), invalidate: () => {} }, ...over,
  });

  it('askNow starts the check at launch, and the window\'s question shares it', async () => {
    wizard.usable = true; wizard.checks = 0;
    const late = make(vi.fn(), { askNow: true });
    await late.getState();
    await late.getState();
    expect(wizard.checks).toBe(1);
  });

  it('runs `claude auth status` a second time only when the shared reader does not say signed in', async () => {
    wizard.usable = true;
    const invalidate = vi.fn();
    await make(vi.fn(), { claudeAccount: { status: async () => ({ state: 'signed-in' as const, apiKey: false }), invalidate } }).getState();
    await expect(wizard.detectAuth!()).resolves.toEqual({ installed: true });
    expect(cliAuth).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    await make(vi.fn(), { claudeAccount: { status: async () => ({ state: 'signed-out' as const }), invalidate } }).getState();
    await wizard.detectAuth!();
    expect(cliAuth).toHaveBeenCalledTimes(1);
    // A sign-in made next (the reopened wizard) must not meet the launch check's cached "signed out".
    expect(invalidate).toHaveBeenCalledTimes(1);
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
