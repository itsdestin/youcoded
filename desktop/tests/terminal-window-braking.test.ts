// Terminal output braking: what a person sees when a program floods the terminal and their windows come and go
// (open, reload, tear off, second window, phone). Drives the real registerIpcHandlers with a real WindowRegistry;
// the session manager and the windows are doubles. "Released" = credit passed back to the PTY worker.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const wcs = vi.hoisted(() => new Map<number, any>());

vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn() }));
  return {
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: BrowserWindowMock,
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
    webContents: { fromId: vi.fn((id: number) => wcs.get(id)) },
  };
});

// Inert stub of the surface registerIpcHandlers touches at registration time; none of it runs on the code path under test.
vi.mock('../src/main/harness/native-session-host', () => {
  // Inert stand-in for the surface registerIpcHandlers touches at registration time; none of it runs on the path under test.
  const returns: Record<string, unknown> = { resume: true, getPermissionMode: 'normal', isNativeSessionId: true, getHistory: [], sessionsForModel: [], list: [] };
  const methods = ['resume', 'create', 'destroy', 'destroyAll', 'clear', 'compact', 'quiesce', 'interrupt', 'send', 'invokeSkill', 'getHarnessId', 'getBinding',
    'modelForSession', 'setModelReleasedHandler', 'getHistory', 'getPermissionMode', 'setPermissionMode', 'respondPermission', 'removeQueued', 'setBinding',
    'sessionsForModel', 'isNativeSessionId', 'list',
    'sweepLinkedOrphans']; // the startup sweep's timer fires when a test advances the clock
  class NativeSessionHostStub {
    on() { return this; }
    off() { return this; }
    removeAllListeners() { return this; }
  }
  for (const m of methods) (NativeSessionHostStub.prototype as any)[m] = async function () { return returns[m]; };
  // The synchronous getters must not hand back promises.
  for (const m of ['getHistory', 'getPermissionMode', 'isNativeSessionId', 'sessionsForModel', 'list', 'getBinding', 'getHarnessId', 'modelForSession']) (NativeSessionHostStub.prototype as any)[m] = () => returns[m];
  return { NativeSessionHost: NativeSessionHostStub };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { WindowRegistry } from '../src/main/window-registry';
import { IPC } from '../src/shared/types';
import { SessionManager } from '../src/main/session-manager';
import { SessionScreens } from '../src/main/session-screens';
import { registerWithRuntime } from './helpers/register-ipc';

function makeWc(id: number) {
  const wc: any = new EventEmitter();
  wc.id = id; wc.sent = [] as Array<{ channel: string; data: string }>;
  wc.isDestroyed = () => !!wc.dead;
  wc.send = (channel: string, data: string) => { wc.sent.push({ channel, data }); };
  wcs.set(id, wc);
  return wc;
}


const SID = 's1';
function world() {
  wcs.clear();
  const w1 = makeWc(1), w2 = makeWc(2), w3 = makeWc(3);
  const handlers = new Map<string, (...a: any[]) => void>();
  const ipcMain: any = { handle: vi.fn(), on: vi.fn((ch: string, fn: any) => { handlers.set(ch, fn); }) };
  const sm: any = new EventEmitter();
  sm.isShuttingDown = () => false;
  sm.createSession = vi.fn(); sm.destroySession = vi.fn(); sm.listSessions = vi.fn(() => []); sm.getSession = vi.fn();
  sm.sendInput = vi.fn(); sm.resizeSession = vi.fn(() => true);
  sm.ackOutput = vi.fn(); sm.bounceSize = vi.fn();
  const registry = new WindowRegistry();
  for (const id of [1, 2, 3]) registry.registerWindow(id, Date.now(), 'main');
  const mainWindow: any = { isDestroyed: () => false, webContents: w1 };
  registerWithRuntime(registerIpcHandlers, ipcMain, sm, mainWindow, { configStore: { getPackages: vi.fn(() => ({})) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() } as any,
    undefined as any, undefined, undefined, undefined, registry as any);
  // WHY object payloads: the channels are table entries (main/ipc/session.ts) taking the request object the window's
  // preload sends, with the sending window in event.sender.
  const send = (ch: string, from: any, p: object = {}) => handlers.get(ch)!({ sender: from }, { sessionId: SID, ...p });
  const sentTo = (w: any): string[] => w.sent.filter((s: any) => s.channel.startsWith('pty:output')).map((s: any) => s.data);
  return {
    w1, w2, w3, registry, sm, sentTo,
    ready: (from: any) => send(IPC.TERMINAL_READY, from),
    ack: (from: any, chars: number) => send(IPC.TERMINAL_ACK, from, { chars }),
    repaint: (from: any) => send(IPC.TERMINAL_REPAINT, from),
    resize: (from: any, cols: number, rows: number) => send(IPC.SESSION_RESIZE, from, { cols, rows }),
    out: (data: string) => sm.emit('pty-output', SID, data),
    reload: (w: any) => w.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
    /** Total credit passed back to the PTY worker so far. */
    released: () => sm.ackOutput.mock.calls.reduce((n: number, c: any[]) => n + c[1], 0),
  };
}
type World = ReturnType<typeof world>;
const OWNER_W2 = () => { const t = world(); t.registry.assignSession(SID, 2); return t; };
// A program that repaints the screen in place (erase-line + cursor-up): cutting its backlog loses the picture.
const INK = '\x1b[2K\x1b[1A\x1b[2K\x1b[Gframe ' + 'x'.repeat(1000) + '\n';
const floodInk = (t: World) => { for (let i = 0; i < 6; i++) t.out(INK.repeat(1000)); };

describe('output with no terminal to draw it', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('a session with no mounted terminal is never braked and nothing is sent to a window without one', () => {
    const t = OWNER_W2();
    t.out('x'.repeat(1000)); t.out('y'.repeat(500));
    expect(t.released()).toBe(1500);
    expect(t.w2.sent).toEqual([]);
  });

  it('what waits for a terminal to mount keeps the newest ~4 M characters, from a whole line, in order', () => {
    const t = OWNER_W2();
    const line = (n: number) => String(n).repeat(1023) + '\n';
    for (let i = 0; i < 6; i++) t.out(line(i).repeat(1024));         // 6 M in 1 M chunks
    t.ready(t.w2);
    const got = t.sentTo(t.w2);
    expect(got.reduce((n, d) => n + d.length, 0)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(got[got.length - 1][0]).toBe('5');                         // newest kept
    const first = got[0].replace(/^\x1b\[0m/, '');
    expect(first[0] >= '2').toBe(true);                               // oldest dropped
    expect(first.startsWith(first[0].repeat(1023) + '\n')).toBe(true);

    // One oversized chunk is cut too, and the terminal modes the dropped text switched on survive.
    const u = OWNER_W2();
    u.out('\x1b[?2004h\x1b[?25l' + 'row\n'.repeat(1_500_000));
    u.out('last line\n');
    u.ready(u.w2);
    const all = u.sentTo(u.w2).join('');
    expect(all.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(all.startsWith('\x1b[0m\x1b[?2004h\x1b[?25l')).toBe(true);
    expect(all.endsWith('last line\n')).toBe(true);
  });
});

describe('a mounted terminal brakes the program', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('releases exactly what the terminal confirmed, and ignores a window that is not a terminal for the session', () => {
    const t = OWNER_W2(); t.ready(t.w2);
    t.out('x'.repeat(1000));
    expect(t.sentTo(t.w2)).toHaveLength(1);
    t.ack(t.w3, 1000);
    expect(t.released()).toBe(0);
    t.ack(t.w2, 400);
    expect(t.released()).toBe(400);
    t.ack(t.w2, 600);
    expect(t.released()).toBe(1000);
  });

  it('with no owner, the window the output is routed to drives the brake and is never dropped for a long silence', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = world();
    t.registry.subscribe(SID, 3); t.ready(t.w3);
    t.out('x'.repeat(1000));
    expect(t.sentTo(t.w3)).toHaveLength(1);
    vi.setSystemTime(Date.now() + 30_000);                            // a long task: no ack for 30 s
    t.out('y'.repeat(10));
    expect(t.released()).toBe(0);
    t.ack(t.w3, 1010);
    expect(t.released()).toBe(1010);
  });

  it('a window that mounts mid-flood owes nothing of the past, and from then on the slower window paces the stream', () => {
    const t = OWNER_W2(); t.registry.subscribe(SID, 3);
    t.ready(t.w2);
    t.out('x'.repeat(1000));
    t.ready(t.w3);
    expect(t.released()).toBe(0);                                     // the owner's books were not zeroed
    t.ack(t.w2, 1000);
    expect(t.released()).toBe(1000);
    t.out('y'.repeat(500));
    t.ack(t.w2, 500);
    expect(t.released()).toBe(1000);
    t.ack(t.w3, 500);
    expect(t.released()).toBe(1500);
  });

  it('a second window that goes quiet for 5 s stops holding the owner back, and counts again as soon as it answers', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = OWNER_W2(); t.registry.subscribe(SID, 3);
    t.ready(t.w2); t.ready(t.w3);
    t.out('x'.repeat(1000));
    t.ack(t.w2, 1000);
    expect(t.released()).toBe(0);                                     // waiting for the subscriber too
    vi.setSystemTime(Date.now() + 5100);
    t.out('y'.repeat(10)); t.ack(t.w2, 10);
    expect(t.released()).toBe(1010);
    t.out('z'.repeat(100));                                           // w3 now owes 1110
    t.ack(t.w3, 1000);                                                // answering revives it, 110 still owed
    t.ack(t.w2, 100);
    expect(t.released()).toBe(1010);
    t.ack(t.w3, 110);
    expect(t.released()).toBe(1110);
  });

  it('a window that leaves the routing and returns without remounting does not bring a stale debt back', () => {
    const t = OWNER_W2(); t.registry.subscribe(SID, 3);
    t.ready(t.w2); t.ready(t.w3);
    t.out('x'.repeat(1000));
    t.ack(t.w2, 1000);
    expect(t.released()).toBe(0);
    t.registry.unsubscribe(SID, 3);
    expect(t.released()).toBe(1000);
    t.registry.subscribe(SID, 3);
    t.out('y'.repeat(10));
    t.ack(t.w2, 10); t.ack(t.w3, 10);
    expect(t.released()).toBe(1010);
  });
});

describe('windows coming and going while the program is braked', () => {
  it('the owner closing lets the program go at once, and nothing more is sent into the dead window', () => {
    const t = OWNER_W2(); t.ready(t.w2);
    t.out('x'.repeat(1000));
    expect(t.released()).toBe(0);
    t.w2.dead = true; t.registry.unregisterWindow(2); t.w2.emit('destroyed');
    expect(t.released()).toBe(1000);
    t.out('z'.repeat(10));
    expect(t.sentTo(t.w2)).toHaveLength(1);
    expect(t.released()).toBe(1010);
  });

  it('a reload releases the brake, holds output until the new page is ready, then re-arms; an iframe loading changes nothing', () => {
    const t = OWNER_W2(); t.ready(t.w2);
    t.out('x'.repeat(1000));
    t.w2.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(t.released()).toBe(0);
    t.reload(t.w2);
    expect(t.released()).toBe(1000);
    t.out('after');
    expect(t.sentTo(t.w2)).toHaveLength(1);                           // held, not sent into the loading page
    t.ready(t.w2);
    expect(t.sentTo(t.w2)).toContain('after');
    t.out('y'.repeat(300));
    expect(t.released()).toBe(1005);                                  // 'after' was released while unmounted; the new 300 are owed
    t.ack(t.w2, 305);
    expect(t.released()).toBe(1305);
  });

  it('ownership moving to another window releases what the old owner owed, and the new owner gets the buffered output', () => {
    const t = OWNER_W2(); t.ready(t.w2);
    t.out('x'.repeat(1000));
    t.registry.assignSession(SID, 3);
    expect(t.released()).toBe(1000);
    t.out('y'.repeat(50));
    expect(t.released()).toBe(1050);
    t.ready(t.w3);
    expect(t.sentTo(t.w3)).toEqual(['y'.repeat(50)]);
  });

  it('a terminal that says ready before routing includes it is not lost, whether it then becomes owner or subscriber', () => {
    const t = world();
    t.ready(t.w2); t.out('early');                                    // main has not assigned window 2 yet
    t.registry.assignSession(SID, 2);
    t.out('later');
    expect(t.sentTo(t.w2)).toEqual(expect.arrayContaining(['early', 'later']));
    expect(t.released()).toBe(5);                                     // 'early' went nowhere drawable; 'later' is owed
    t.ack(t.w2, 10);
    expect(t.released()).toBe(10);

    const u = world();
    u.ready(u.w3); u.out('hello');
    u.registry.subscribe(SID, 3);
    expect(u.sentTo(u.w3)).toEqual(['hello']);
    expect(u.released()).toBe(5);
    u.out('x'.repeat(100));
    u.ack(u.w3, 40);                                                  // owes 105: 65 left, so 35 of the 100 are free
    expect(u.released()).toBe(40);
    u.ack(u.w3, 65);
    expect(u.released()).toBe(105);
  });

  it('a stale ready never blocks or leaks: a vanished waiter, a reloaded page, or a finished session', () => {
    const a = world();
    a.ready(a.w3); a.w3.dead = true;
    a.registry.assignSession(SID, 2);
    a.ready(a.w2); a.out('ok');
    expect(a.sentTo(a.w2)).toEqual(['ok']);

    const b = world();
    b.ready(b.w3);
    b.reload(b.w3);                                                   // that ready died with the page
    b.registry.subscribe(SID, 3);
    b.out('interim');
    expect(b.sentTo(b.w3)).toEqual([]);
    b.ready(b.w3);
    expect(b.sentTo(b.w3)).toEqual(['interim']);

    const c = OWNER_W2(); c.ready(c.w2); c.out('x');
    c.sm.emit('session-exit', SID, 0);
    c.ready(c.w2); c.out('ghost');
    expect(c.sentTo(c.w2)).toEqual(['x']);
  });
});

describe('a terminal mounted after the session already drew is given a picture', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('repaints once per re-mount (reload, tear-off, buddy window, cut backlog) and never for a first mount or an ended session', () => {
    const bounces = (t: World) => t.sm.bounceSize.mock.calls.length;
    // first mounts: nothing drawn yet, or only the startup prompt
    const a = OWNER_W2(); a.out('trust prompt'); a.ready(a.w2);
    const b = OWNER_W2(); b.ready(b.w2);
    expect([bounces(a), bounces(b)]).toEqual([0, 0]);
    // reload: the replay is queued BEFORE the repaint request, so the repaint lands on top of the replayed text
    const c = OWNER_W2(); c.ready(c.w2); c.out('screen'); c.reload(c.w2); c.out('held');
    let heldSentAtBounce = -1;
    c.sm.bounceSize.mockImplementation(() => { heldSentAtBounce = c.sentTo(c.w2).filter((d) => d === 'held').length; });
    c.ready(c.w2);
    expect(c.sm.bounceSize).toHaveBeenCalledTimes(1);
    expect(c.sm.bounceSize).toHaveBeenCalledWith(SID);
    expect(heldSentAtBounce).toBe(1);
    // ownership moves to a new window
    const d = OWNER_W2(); d.ready(d.w2); d.out('screen'); d.registry.assignSession(SID, 3); d.ready(d.w3);
    expect(bounces(d)).toBe(1);
    // a buddy mounting later: repaint only if the session already drew
    const e = OWNER_W2(); e.registry.subscribe(SID, 3); e.ready(e.w2); e.out('screen'); e.ready(e.w3);
    const f = OWNER_W2(); f.registry.subscribe(SID, 3); f.ready(f.w2); f.ready(f.w3);
    expect([bounces(e), bounces(f)]).toEqual([1, 0]);
    // a cut backlog AND a re-mount together: still one
    const g = OWNER_W2(); g.ready(g.w2); g.out('screen'); g.reload(g.w2); floodInk(g); g.ready(g.w2);
    expect(bounces(g)).toBe(1);
    // a late ready for an ended session
    const h = OWNER_W2(); h.ready(h.w2); h.out('x'); h.sm.emit('session-exit', SID, 0); h.reload(h.w2); h.ready(h.w2);
    expect(bounces(h)).toBe(0);
  });

  it('cutting the backlog of a screen-repainting program asks for one repaint; a plain line flood or nothing cut asks for none', () => {
    const t = OWNER_W2();
    floodInk(t);
    t.ready(t.w2);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(1);
    expect(t.sm.bounceSize).toHaveBeenCalledWith(SID);
    const u = OWNER_W2();
    for (let i = 0; i < 6; i++) u.out(('plain line ' + 'x'.repeat(1000) + '\n').repeat(1000));
    u.ready(u.w2);
    const v = OWNER_W2(); v.out('short\n'); v.ready(v.w2);
    expect(u.sm.bounceSize).not.toHaveBeenCalled();
    expect(v.sm.bounceSize).not.toHaveBeenCalled();
  });

  it('a window may ask for a repaint only if the session is routed to it, at most one a second, and none is lost or fires after the session ends', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const t = OWNER_W2(); t.ready(t.w2); t.out('x');
    t.repaint(t.w3);
    expect(t.sm.bounceSize).not.toHaveBeenCalled();                   // a stranger
    t.repaint(t.w2); t.repaint(t.w2); t.repaint(t.w2);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(1);                 // a buggy renderer cannot loop the PTY
    vi.advanceTimersByTime(1100);
    t.repaint(t.w2);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(2);
    // a request landing inside the window is deferred to one trailing repaint, not dropped
    t.reload(t.w2); t.ready(t.w2); t.ready(t.w2);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1100);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(5000);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(3);
    // a deferred one dies with the session
    t.repaint(t.w2); t.repaint(t.w2);
    const before = t.sm.bounceSize.mock.calls.length;
    t.sm.emit('session-exit', SID, 0);
    vi.advanceTimersByTime(5000);
    expect(t.sm.bounceSize).toHaveBeenCalledTimes(before);
  });

  it("the worker's size reports reach the computer's screen copy, but a window's resize request alone does not", () => {
    // session-screens.ts lays the terminal out at the size it is told; the repaint nudge changes the PTY size without
    // session:resize, so the worker's own 'pty-size' event (in stream order) is what keeps that copy right.
    const spy = vi.spyOn(SessionScreens.prototype, 'noteResize');
    try {
      const t = OWNER_W2();
      t.sm.emit('pty-size', SID, 79, 24);
      t.sm.emit('pty-size', SID, 80, 24);
      expect(spy.mock.calls.map((c) => c.join('x'))).toEqual([`${SID}x79x24`, `${SID}x80x24`]);
      spy.mockClear();
      t.resize(t.w2, 100, 30);
      expect(t.sm.resizeSession).toHaveBeenCalledWith(SID, 100, 30);
      expect(spy).not.toHaveBeenCalled();                              // old-size output is still draining
      t.sm.emit('pty-size', SID, 100, 30);
      expect(spy.mock.calls.map((c) => c.join('x'))).toEqual([`${SID}x100x30`]);
    } finally { spy.mockRestore(); }
  });

  // The router calls these on the session manager; every test above uses a hand-made double, so a method the real
  // class lacks would pass them all (that is how the repaint nudge once shipped as a silent no-op).
  it.each(['on', 'ackOutput', 'bounceSize'])('the real SessionManager has %s', (name) => {
    expect(typeof (SessionManager.prototype as any)[name]).toBe('function');
  });
});
