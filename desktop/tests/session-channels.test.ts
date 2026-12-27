// The session, session-naming and transcript channels that moved into the channel table (one-core R3-4).
// The generic checks in channel-table-doors.test.ts already prove every entry runs ONE handler for both
// doors and that no hand-written copy is left behind; the meta / browse / create behaviour is pinned in
// remote-access-server.test.ts and window-requests.test.ts. This file pins what those cannot see: who may call
// what, the two hot channels, and the places the two doors legitimately differ.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { IPC } from '../src/shared/backend-contract';
import { CHANNEL_TABLE, findChannel, registerDesktopChannels, serveRemoteChannel } from '../src/main/ipc/channel-table';
import { bindSessionOps } from '../src/main/ipc/session';
import { SessionRecords } from '../src/main/session-record';

const FAMILY = /^(session|session-naming|transcript):/;
// Not part of THIS family's count: the drag / detach messages are computer-window plumbing, table entries of their own
// (main/ipc/detach.ts; pinned in detach-handlers.test.ts);
// the ownership and attention messages are pushes, which are never entries.
const NOT_YET = new Set<string>([
  IPC.SESSION_DETACH_START, IPC.SESSION_DETACH_LIVE,
  IPC.SESSION_DRAG_WINDOW_MOVE, IPC.SESSION_DRAG_STARTED, IPC.SESSION_DRAG_ENDED, IPC.SESSION_DRAG_DROPPED,
  IPC.SESSION_DRAG_ADOPT, IPC.SESSION_DRAG_RELEASE_STUCK, IPC.SESSION_DROP_RESOLVE, IPC.SESSION_FOCUS_REQUEST, IPC.SESSION_SEEN_IN_BUDDY, IPC.SESSION_ATTENTION_SUMMARY,
  IPC.SESSION_OWNERSHIP_ACQUIRED, IPC.SESSION_OWNERSHIP_LOST, IPC.CROSS_WINDOW_CURSOR,
]);
const PUSHES = new Set<string>([
  IPC.SESSION_CREATED, IPC.SESSION_DESTROYED, IPC.SESSION_REPLACED, IPC.SESSION_MOVED, IPC.SESSION_RENAMED, IPC.SESSION_META_CHANGED,
  IPC.TRANSCRIPT_EVENT, IPC.SESSION_REFILL, IPC.SESSION_WATCH_STATE, IPC.SESSION_SUMMARY, IPC.SESSION_LIVE, IPC.SESSION_PERMISSION_MODE,
]);

const desktopCtx = (extra: any = {}): any => ({ door: 'desktop', runtime: null, broadcast: () => {}, ...extra });
const phoneCtx: any = { door: 'remote', runtime: null, broadcast: () => {} };

afterEach(() => bindSessionOps(null));

describe('session channels: what is in the table and who may call it', () => {
  it('every session, naming and transcript request name in the contract has an entry, except the desktop window plumbing left for its own group', () => {
    const inTable = new Set(CHANNEL_TABLE.map((d) => d.name));
    const names = Object.values(IPC).filter((v) => FAMILY.test(v) && !PUSHES.has(v) && !NOT_YET.has(v));
    // 23 = create destroy list selected switch input resize terminal-ready terminal-ack terminal-repaint terminal-looked menu-lock browse
    //      page open unwatch prompt-report set-flag set-tag set-note get-meta + 4 naming; a new one must be decided here.
    // +2: peer-titles (your titles for other sessions' codes) and workflow-stop (the workflow card's Stop button).
    // +1: export-document (Session details' "Save as document").
    // +1: terminal-programs (the new-chat form's Terminal).
    // +1: limit-resume ("Continue when it resets" on a chat stopped by a plan limit).
    // +1: resume-mode (the Resume screen's Skip permissions switch shows what will happen).
    // +1: note-send-refused (one log line when a press of Send goes nowhere).
    // +2 (Mesh): session:replaced and session:watch-state. -2: the Welcome back pair is gone.
    // +1 (Mesh): session:terminal-key, one key pressed in a watched chat; a paired device only.
    expect(names.length).toBe(37); // +2: reopen-list and forget-reopen, for chats that could not start // explicit Claude controls plus provider-neutral queue action; raw input stays unchanged
    expect(names.filter((n) => !inTable.has(n))).toEqual([]);
  });

  it('a phone may use exactly what it could before plus set-flag and Welcome back; the window-only ones stay computer-only', () => {
    const entries = CHANNEL_TABLE.filter((d) => FAMILY.test(d.name) && !NOT_YET.has(d.name));
    const refused = entries.filter((d) => d.desktopOnly || d.remoteAllowed === false).map((d) => d.name).sort();
    expect(refused).toEqual(['session:note-send-refused', 'session:selected', 'session:terminal-ack', 'session:terminal-key', 'session:terminal-looked', 'session:terminal-programs', 'session:terminal-ready', 'session:terminal-repaint']);
  });

  it('a phone asking for the refused ones gets what it always got: silence', async () => {
    const answer = async (name: string) => serveRemoteChannel(findChannel(name)!, {}, phoneCtx);
    expect(await answer('session:selected')).toEqual({ reply: false });
    expect(await answer('session:terminal-ready')).toEqual({ reply: false });
    // Flow control is the desktop window's alone: a phone's copy is dropped before any handler runs, so a slow phone can never brake the desktop's program.
    expect(await answer('session:terminal-ack')).toEqual({ reply: false });
    expect(await answer('session:terminal-repaint')).toEqual({ reply: false });
  });

  it('a phone is never offered a terminal, and cannot open one', async () => {
    const createSession = vi.fn();
    bindSessionOps({ createSession } as any);
    expect(await serveRemoteChannel(findChannel('session:terminal-programs')!, {}, phoneCtx)).toEqual({ reply: true, payload: [] });
    const out: any = await serveRemoteChannel(findChannel('session:create')!, { provider: 'shell', startWith: 'codex', cwd: '/p', name: 'x', skipPermissions: false }, phoneCtx);
    expect(out.payload).toEqual({ ok: false, error: 'A terminal session can only be opened from the app itself.' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('a phone may set a session flag: the old refusal is gone and the handler runs', async () => {
    const def = findChannel('session:set-flag')!;
    expect(def.desktopOnly).toBeFalsy();
    expect(def.remoteAllowed).not.toBe(false);
    // An unknown flag name must reach the handler's own check.
    bindSessionOps({ sessionIdMap: new Map(), nativeHost: { isNativeSessionId: () => false } } as any);
    const out: any = await serveRemoteChannel(def, { sessionId: 's', flag: 'bogus', value: true }, phoneCtx);
    expect(out.payload).toEqual({ ok: false, error: 'unknown flag: bogus' });
    expect(out.payload.unsupported).toBeUndefined();
  });
});

describe('explicit Claude controls', () => {
  it('declines mods Stop before dispatch so older screens can use their legacy Escape fallback', async () => {
    const def = findChannel('session:claude-control')!;
    const control = vi.fn(async () => ({ status: 'accepted', requestId: 'stop' }));
    const sendInput = vi.fn();
    bindSessionOps({ sessionManager: { control, sendInput } } as any);
    const payload = { sessionId: 's', request: { kind: 'stop' } };
    expect(await def.handler(payload, desktopCtx())).toEqual({ status: 'unavailable' });
    expect(await serveRemoteChannel(def, payload, phoneCtx)).toMatchObject({ payload: { status: 'unavailable' } });
    expect(control).not.toHaveBeenCalled();
    expect(sendInput).not.toHaveBeenCalled(); // Exactly one caller-owned fallback, not a second host-side write.
  });
  it('keeps a dispatched send uncertain until acceptance, on the same window/phone handler', async () => {
    const def = findChannel('session:claude-control'); expect(def).toBeDefined();
    const records = new SessionRecords(); records.begin('s');
    let finish!: (r: any) => void;
    const control = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    bindSessionOps({ sessionManager: { control, isControlReady: () => true } } as any);
    const request = { kind: 'send-text', text: 'hello', sendId: 'send-direct' };
    const pending = def!.handler({ sessionId: 's', request }, desktopCtx({ runtime: { records } }));
    await vi.waitFor(() => expect(control).toHaveBeenCalledWith('s', request));
    expect(records.sendOutcomes('s', ['send-direct'], records.epochOf('s')).outcomes['send-direct']).toBe('unknown');
    finish({ status: 'accepted', requestId: 'r' });
    expect(await pending).toMatchObject({ status: 'accepted' });
    expect(records.sendOutcomes('s', ['send-direct'], records.epochOf('s')).outcomes['send-direct']).toBe('received');
  });
  it.each(['unknown', 'unavailable', 'rejected'])('records %s without typing a fallback itself', async (status) => {
    const def = findChannel('session:claude-control'); expect(def).toBeDefined();
    const records = new SessionRecords(); records.begin('s');
    const sendInput = vi.fn(); const control = vi.fn(async () => ({ status, message: 'test' }));
    bindSessionOps({ sessionManager: { control, sendInput, isControlReady: () => false } } as any);
    const result = await serveRemoteChannel(def!, { sessionId: 's', request: { kind: 'send-text', text: 'hello', sendId: 'send-direct' } }, { ...phoneCtx, runtime: { records } });
    expect(result).toMatchObject({ reply: true, payload: { status } });
    expect(sendInput).not.toHaveBeenCalled();
    expect(records.sendOutcomes('s', ['send-direct'], records.epochOf('s')).outcomes['send-direct']).toBe(status === 'unknown' ? 'unknown' : 'not-received');
  });
  it('does not erase the original uncertainty when different text reuses its send ID', async () => {
    const def = findChannel('session:claude-control')!;
    const records = new SessionRecords(); records.begin('s');
    let finish!: (r: any) => void;
    const control = vi.fn((_id: string, request: any) => request.text === 'original'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ status: 'rejected', message: 'Send ID was already used for different text' }));
    bindSessionOps({ sessionManager: { control, isControlReady: () => true } } as any);
    const ctx = desktopCtx({ runtime: { records } });
    const original = def.handler({ sessionId: 's', request: { kind: 'send-text', text: 'original', sendId: 'same-id' } }, ctx);
    await def.handler({ sessionId: 's', request: { kind: 'send-text', text: 'different', sendId: 'same-id' } }, ctx);
    expect(records.sendOutcomes('s', ['same-id'], records.epochOf('s')).outcomes['same-id']).toBe('unknown');
    finish({ status: 'accepted', requestId: 'original' }); await original;
    expect(records.sendOutcomes('s', ['same-id'], records.epochOf('s')).outcomes['same-id']).toBe('received');
  });

  it('refuses unrecognized commands before contacting Claude', async () => {
    const def = findChannel('session:claude-control'); expect(def).toBeDefined();
    const control = vi.fn(); bindSessionOps({ sessionManager: { control } } as any);
    expect(await def!.handler({ sessionId: 's', request: { kind: 'command', command: 'logout' } }, desktopCtx())).toMatchObject({ status: 'rejected' });
    expect(control).not.toHaveBeenCalled();
  });
});

describe('the terminal channels run at typing speed and gain no overhead', () => {
  it('the computer\'s door calls session:input straight through: the write has happened before any other work runs', () => {
    const sendInput = vi.fn();
    bindSessionOps({ sessionManager: { sendInput } } as any);
    const listeners = new Map<string, (...a: any[]) => void>();
    registerDesktopChannels({ handle: vi.fn(), on: (c: string, l: any) => listeners.set(c, l) }, () => null, () => {});
    listeners.get('session:input')!({ sender: { id: 1 } }, { sessionId: 's1', text: 'a' });
    // No await between the call and the check: the old wrapper deferred it behind a promise.
    expect(sendInput).toHaveBeenCalledWith('s1', 'a');
  });

  it('keystrokes and resizes keep their order, and a failing one is warned about, never thrown into the main process', async () => {
    const calls: string[] = [];
    bindSessionOps({ sessionManager: { sendInput: (_s: string, t: string) => { calls.push(t); if (t === 'boom') throw new Error('pty gone'); }, resizeSession: (_s: string, c: number) => { calls.push(`resize${c}`); } } } as any);
    const listeners = new Map<string, (...a: any[]) => void>();
    registerDesktopChannels({ handle: vi.fn(), on: (c: string, l: any) => listeners.set(c, l) }, () => null, () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const input = listeners.get('session:input')!; const resize = listeners.get('session:resize')!;
      input({}, { sessionId: 's', text: 'a' }); resize({}, { sessionId: 's', cols: 80, rows: 24 }); input({}, { sessionId: 's', text: 'boom' }); input({}, { sessionId: 's', text: 'b' });
      expect(calls).toEqual(['a', 'resize80', 'boom', 'b']);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('a phone\'s keystroke reaches the same session manager call, with no answer sent', async () => {
    const sendInput = vi.fn();
    bindSessionOps({ sessionManager: { sendInput } } as any);
    const out = serveRemoteChannel(findChannel('session:input')!, { sessionId: 's1', text: 'x' }, phoneCtx);
    expect(sendInput).toHaveBeenCalledWith('s1', 'x'); // synchronously, before the returned promise settles
    expect(await out).toEqual({ reply: false });
  });
});

describe('session:list: the computer\'s window sees its own sessions, a phone sees them all', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const bind = () => bindSessionOps({
    sessionManager: { listSessions: () => rows },
    stampProviderTypes: async (r: any[]) => r.map((x) => ({ ...x, providerType: 'stamped' })),
    // window 1 owns a, window 2 owns b, c has no owner yet (a phone started it); window 1 is the primary.
    windowRegistry: { getLeaderId: () => 1, getOwner: (id: string) => ({ a: 1, b: 2 } as any)[id] },
  } as any);
  it('a window gets its own sessions (and the ownerless ones only if it is the primary window)', async () => {
    bind();
    const list = findChannel('session:list')!;
    expect((await list.handler(undefined, desktopCtx({ windowId: 1 }))).map((r: any) => r.id)).toEqual(['a', 'c']);
    expect((await list.handler(undefined, desktopCtx({ windowId: 2 }))).map((r: any) => r.id)).toEqual(['b']);
  });
  it('a phone gets every session, each stamped with its provider type like the computer\'s', async () => {
    bind();
    const out = await serveRemoteChannel(findChannel('session:list')!, undefined, phoneCtx);
    expect(out).toEqual({ reply: true, payload: rows.map((r) => ({ ...r, providerType: 'stamped' })) });
  });
});

describe('transcript:page: one entry, one body', () => {
  it('a window and a phone are asked through the SAME body (a page depends on the session, not on who asks)', async () => {
    const transcriptPage = vi.fn(async () => ({ events: [], cursor: null, hasMore: false }));
    bindSessionOps({ transcriptPage } as any);
    const def = findChannel('transcript:page')!;
    await def.handler({ sessionId: 's1', beforeCursor: null }, desktopCtx({ windowId: 4 }));
    expect(transcriptPage).toHaveBeenCalledWith({ sessionId: 's1', beforeCursor: null });
    transcriptPage.mockClear();
    const phone = await serveRemoteChannel(def, { sessionId: 's1', beforeCursor: null, toEnd: true }, phoneCtx);
    expect(phone).toEqual({ reply: true, payload: { events: [], cursor: null, hasMore: false } });
    expect(transcriptPage).toHaveBeenCalledWith({ sessionId: 's1', beforeCursor: null, toEnd: true });
  });
});

describe('a phone-side guard is table policy, not a check buried in a handler', () => {
  it('a guard answers for the phone and the handler never runs; the computer\'s own door is not guarded', async () => {
    const handler = vi.fn(() => 'ran');
    const def: any = { name: 'x:y', kind: 'handle', handler, remoteGuard: (p: any) => (p?.bad ? { refused: true } : undefined) };
    expect(await serveRemoteChannel(def, { bad: true }, phoneCtx)).toEqual({ reply: true, payload: { refused: true } });
    expect(handler).not.toHaveBeenCalled();
    expect(await serveRemoteChannel(def, {}, phoneCtx)).toEqual({ reply: true, payload: 'ran' });
    // Registered for the computer's windows, the guard is not consulted.
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const before = CHANNEL_TABLE.length;
    CHANNEL_TABLE.push(def);
    try {
      registerDesktopChannels(ipc, () => null, () => {});
      const registered = ipc.handle.mock.calls.find((c: any[]) => c[0] === 'x:y')![1];
      expect(await registered({}, { bad: true })).toBe('ran');
    } finally { CHANNEL_TABLE.length = before; }
  });

  it('session:create declares the shell refusal on the entry itself', () => {
    const guard = findChannel('session:create')!.remoteGuard!;
    const phoneCtx: any = { door: 'remote', runtime: null, broadcast: () => {} };
    expect(guard({ provider: 'shell', cwd: '/' }, phoneCtx)).toMatchObject({ ok: false });
    expect(guard({ provider: 'claude' }, phoneCtx)).toBeUndefined();
    expect(guard(undefined, phoneCtx)).toBeUndefined();
  });

  it('session:create refuses the Mesh-only start fields from a phone (talk-only, the Mesh start mark, the assistant note)', () => {
    const guard = findChannel('session:create')!.remoteGuard!;
    const phoneCtx: any = { door: 'remote', runtime: null, broadcast: () => {} };
    for (const extra of [{ talkOnly: { transcriptCwd: null } }, { meshStart: true }, { contextNote: 'x' }]) {
      expect(guard({ provider: 'claude', cwd: '/', ...extra }, phoneCtx)).toEqual({ ok: false, error: 'This kind of start can only be made by the app itself.' });
    }
  });
});

// A phone's call arriving before the session operations are bound waits for the bind, ending in "Sessions
// are not ready yet" if it never comes.
describe('a phone call that arrives before the sessions are bound waits for them', () => {
  it('runs once the bind lands, with the real answer', async () => {
    vi.useFakeTimers();
    try {
      const out = serveRemoteChannel(findChannel('session:list')!, undefined, phoneCtx);
      await vi.advanceTimersByTimeAsync(2_000);
      bindSessionOps({ sessionManager: { listSessions: () => [{ id: 'a' }] }, stampProviderTypes: async (r: any[]) => r } as any);
      expect(await out).toEqual({ reply: true, payload: [{ id: 'a' }] });
    } finally { vi.useRealTimers(); }
  });
  // A request whose phone disconnected during that wait must NOT run.
  it('skips a queued request whose phone disconnected during the wait, and still runs one whose phone stayed', async () => {
    vi.useFakeTimers();
    try {
      const createSession = vi.fn(async () => ({ id: 'made' }));
      let connected = true;
      const gone = serveRemoteChannel(findChannel('session:create')!, { cwd: '/' }, { ...phoneCtx, isConnected: () => connected });
      const stayed = serveRemoteChannel(findChannel('session:create')!, { cwd: '/' }, { ...phoneCtx, isConnected: () => true });
      await vi.advanceTimersByTimeAsync(2_000);
      connected = false; // the first phone drops while waiting
      bindSessionOps({ createSession } as any);
      await gone; await stayed;
      expect(createSession).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('gives up with the plain sentence after 15 seconds (the computer own door registers after the bind, so it never waits)', async () => {
    vi.useFakeTimers();
    try {
      const out = serveRemoteChannel(findChannel('session-naming:get')!, undefined, phoneCtx);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await out).toMatchObject({ reply: true, payload: { ok: false, error: 'Sessions are not ready yet. Try again.' } });
    } finally { vi.useRealTimers(); }
  });
  it('a bound call still runs synchronously, so session:create claims its window before its first await', () => {
    const createSession = vi.fn(async () => ({ id: 'x' }));
    bindSessionOps({ createSession } as any);
    void findChannel('session:create')!.handler({ cwd: '/' }, { door: 'desktop', runtime: null, broadcast: () => {}, sender: { id: 3 } } as any);
    expect(createSession).toHaveBeenCalledTimes(1); // no await between the call and the check
  });
});
