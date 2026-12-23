// The registry of the app's windows and which chats each one shows: leadership, ownership, who watches what,
// phones as audience members, and the "what is the desktop showing" answer a newly connected phone opens.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { WindowRegistry } from '../src/main/window-registry';
import { startSessionSummaryPush } from '../src/main/session-summary-push';
import { SessionRecords } from '../src/main/session-record';
import type { SessionInfo } from '../src/shared/types';

const info = (id: string): SessionInfo => ({
  id, name: `s-${id}`, cwd: '/', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, provider: 'claude',
});
const dirIds = (reg: WindowRegistry) => reg.getDirectory(() => undefined).windows.map((w) => w.window.id);

describe('windows, leadership and the switcher directory', () => {
  it('windows are listed oldest first with labels that buddies never use up; the oldest main window leads and the next takes over when it closes', () => {
    const reg = new WindowRegistry();
    expect(reg.getDirectory(() => undefined).leaderWindowId).toBe(-1);
    const announced = vi.fn();
    reg.on('changed', announced);
    reg.registerWindow(0, 0, 'buddy');
    reg.assignSession('w', 0); // window id 0 is a real owner
    expect(reg.resolveAudience('w').windowIds).toEqual([0]);
    expect(announced).toHaveBeenCalledTimes(2); // registering and assigning each announce
    reg.releaseSession('w');
    expect(announced).toHaveBeenCalledTimes(3);
    reg.unregisterWindow(0);
    reg.registerWindow(200, 200, 'buddy'); // older than every main window, still never the leader
    expect(reg.getLeaderId()).toBeUndefined();
    reg.registerWindow(102, 300);
    reg.registerWindow(100, 100);
    reg.registerWindow(101, 200);
    reg.registerWindow(100, 5); // already known: no second entry, no new label
    expect(dirIds(reg)).toEqual([100, 101, 102]); // buddy omitted
    expect(reg.getDirectory(() => undefined).windows.map((w) => w.window.createdAt)).toEqual([100, 200, 300]);
    expect(reg.getMainWindowIds()).toEqual([100, 101, 102]);
    expect(reg.getDirectory(() => undefined).windows.map((w) => w.window.label)).toEqual(['window 2', 'window 3', 'window 1']);
    expect(reg.getKind(100)).toBe('main');
    expect(reg.getKind(200)).toBe('buddy');
    expect(reg.getKind(999)).toBeUndefined();
    expect(reg.getLeaderId()).toBe(100);
    reg.unregisterWindow(100);
    expect(reg.getLeaderId()).toBe(101);
    expect(reg.getDirectory(() => undefined).leaderWindowId).toBe(101);
  });

  it('the directory shows each window\'s chats, dropping ones that no longer resolve; closing a window releases its chats and its watches in one announcement', () => {
    const reg = new WindowRegistry();
    reg.registerWindow(100, 1);
    reg.registerWindow(101, 2);
    reg.registerWindow(200, 3, 'buddy');
    const changed = vi.fn();
    reg.on('changed', changed);
    reg.assignSession('s1', 100);
    reg.assignSession('s2', 100);
    reg.assignSession('s3', 101);
    reg.subscribe('s3', 100);
    reg.subscribe('s1', 200);
    expect(reg.sessionsForWindow(100).sort()).toEqual(['s1', 's2']);
    const live = new Map([['s1', info('s1')], ['s3', info('s3')]]);
    const dir = reg.getDirectory((id) => live.get(id));
    expect(dir.windows.map((w) => w.sessions)).toEqual([[info('s1')], [info('s3')]]); // s2 dropped
    changed.mockClear();
    reg.unregisterWindow(100);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(reg.getOwner('s1')).toBeUndefined();
    expect(reg.getOwner('s2')).toBeUndefined();
    expect(reg.getSubscribers('s3')).toEqual(new Set());
    expect(reg.getSubscribers('s1')).toEqual(new Set([200])); // the buddy's own watch is untouched
    reg.unregisterWindow(100); // already gone: nothing announced
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('moving a chat between windows is refused unless the sender really owns it, and unknown windows cannot be given chats', () => {
    const reg = new WindowRegistry();
    reg.registerWindow(1, 1);
    reg.registerWindow(2, 2);
    expect(() => reg.assignSession('s', 999)).toThrow(/unknown window/);
    reg.assignSession('s', 1);
    expect(reg.transferSession('s', 2, 1)).toBe(false);
    expect(reg.getOwner('s')).toBe(1);
    expect(reg.transferSession('s', 1, 2)).toBe(true);
    expect(reg.getOwner('s')).toBe(2);
    reg.releaseSession('s');
    expect(reg.getOwner('s')).toBeUndefined();
  });
});

describe('who watches a chat', () => {
  let reg: WindowRegistry;
  beforeEach(() => {
    reg = new WindowRegistry();
    reg.registerWindow(100, 1);
    reg.registerWindow(200, 2, 'buddy');
  });

  it('windows (including a buddy that owns nothing) subscribe and unsubscribe; each change is announced once, repeats are not, strangers are refused', () => {
    const changed = vi.fn();
    reg.on('changed', changed);
    reg.subscribe('s1', 100);
    reg.subscribe('s1', 100);
    reg.subscribe('s1', 200);
    expect(reg.getSubscribers('s1')).toEqual(new Set([100, 200]));
    expect(changed).toHaveBeenCalledTimes(2);
    reg.unsubscribe('s1', 100);
    reg.unsubscribe('s1', 100);
    expect(reg.getSubscribers('s1')).toEqual(new Set([200]));
    expect(changed).toHaveBeenCalledTimes(3);
    expect(reg.getSubscribers('nobody')).toEqual(new Set());
    expect(() => reg.subscribe('s1', 999)).toThrow(/unknown window 999/);
    expect(() => reg.subscribe('s1', -9)).toThrow(/unknown window/);
  });

  it('releasing every watch of one window (quietly or not) leaves the other windows alone', () => {
    reg.subscribe('a', 100);
    reg.subscribe('b', 100);
    reg.subscribe('b', 200);
    const changed = vi.fn();
    reg.on('changed', changed);
    reg.releaseAllSubscriptionsForWindow(100, true);
    expect(changed).not.toHaveBeenCalled();
    expect(reg.getSubscribers('a').size).toBe(0);
    expect(reg.getSubscribers('b')).toEqual(new Set([200]));
    reg.subscribe('c', 100);
    changed.mockClear();
    reg.releaseAllSubscriptionsForWindow(100);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('letting go of a chat drops its window watchers, but a phone\'s watch survives until the chat truly ends', () => {
    reg.registerSocket(-1000);
    reg.assignSession('s1', 100);
    reg.subscribe('s1', 200);
    reg.subscribe('s1', -1000);
    reg.subscribePty('s1', -1000);
    reg.releaseSession('s1');
    expect(reg.getOwner('s1')).toBeUndefined();
    expect(reg.getSubscribers('s1')).toEqual(new Set());
    expect(reg.getSocketWatchers('s1')).toEqual([-1000]); // WHY: the phone is only told a chat ended by the global destroyed push
    reg.assignSession('s1', 100);
    reg.endSession('s1');
    expect(reg.getOwner('s1')).toBeUndefined();
    expect(reg.getSocketWatchers('s1')).toEqual([]);
    expect(reg.getSocketWatchers('s1')).toEqual([]);
    expect(reg.getPtyWatchers('s1')).toEqual([]);
  });

  it('resolves who a push goes to: owner plus subscribers plus phones that opened it, falling back to the primary window only when no window is there', () => {
    reg.registerSocket(-1);
    reg.registerSocket(-2);
    expect(reg.resolveAudience('s1')).toEqual({ windowIds: [], socketIds: [], fallbackToPrimary: true });
    reg.subscribe('s1', -2);
    reg.assignSession('s1', 100);
    reg.subscribe('s1', 200);
    expect(reg.resolveAudience('s1')).toEqual({ windowIds: [100, 200], socketIds: [-2], fallbackToPrimary: false });
    expect(reg.resolveAudience('other').socketIds).toEqual([]); // a phone that has not opened it gets nothing
  });
});

describe('phones as audience members', () => {
  let reg: WindowRegistry;
  beforeEach(() => {
    reg = new WindowRegistry();
    reg.registerWindow(10, 1);
    reg.registerWindow(11, 2, 'buddy');
  });

  it('a phone has a negative id, is never a window, announces nothing, and leaving takes its watches (chat and terminal-only) with it', () => {
    expect(() => reg.registerSocket(5)).toThrow(/negative/);
    expect(() => reg.registerSocket(0)).toThrow(/negative/);
    const changed = vi.fn();
    reg.on('changed', changed);
    reg.registerSocket(-1);
    reg.registerSocket(-2);
    expect(reg.isSocket(-1)).toBe(true);
    expect(reg.isSocket(10)).toBe(false);
    expect(reg.isSocket(-50)).toBe(false); // negative but never registered
    expect(() => reg.registerSocket(-1.5)).toThrow(/negative/);
    expect(reg.getWindowIds()).toEqual([10, 11]);
    expect(reg.getMainWindowIds()).toEqual([10]);
    expect(reg.getLeaderId()).toBe(10);
    reg.subscribe('s1', 11);
    changed.mockClear();
    reg.subscribe('s1', -1);
    reg.subscribePty('s1', -2); // terminal only
    reg.subscribePty('s1', -77); // not a registered phone: ignored
    expect(reg.getSubscribers('s1')).toEqual(new Set([11])); // callers treat these as webContents ids
    expect(reg.getSocketWatchers('s1')).toEqual([-1]);
    expect(new Set(reg.getPtyWatchers('s1'))).toEqual(new Set([-1, -2]));
    reg.unsubscribe('s1', -1);
    expect(reg.getSocketWatchers('s1')).toEqual([]);
    reg.subscribe('s1', -1);
    reg.unregisterSocket(-1);
    reg.unregisterSocket(-2);
    reg.unregisterSocket(-3);
    expect(reg.getSocketWatchers('s1')).toEqual([]);
    expect(reg.getPtyWatchers('s1')).toEqual([]);
    expect(reg.getSocketIds()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });
});

// Remote access: which chat is the desktop showing, for a phone that connects for the first time.
describe('what the desktop is showing', () => {
  it('is the last-focused main window\'s chat, else the leader\'s, else nothing; buddies, strangers and absurd ids never count', () => {
    const reg = new WindowRegistry();
    reg.registerWindow(1, 1);
    reg.registerWindow(2, 2);
    reg.registerWindow(9, 9, 'buddy');
    expect(reg.getFocusSessionId()).toBeNull();
    reg.setSelectedSession(1, 'a');
    expect(reg.getFocusSessionId()).toBe('a'); // nothing focused yet: the leader's
    reg.noteFocused(2);
    expect(reg.getFocusSessionId()).toBe('a'); // focused window shows nothing: leader's
    reg.setSelectedSession(2, 'b');
    expect(reg.getFocusSessionId()).toBe('b');
    reg.noteFocused(9);
    reg.setSelectedSession(9, 'buddy-sel');
    expect(reg.getFocusSessionId()).toBe('b');
    reg.setSelectedSession(404, 'x');
    reg.noteFocused(404);
    reg.setSelectedSession(2, 'x'.repeat(10_000)); // too long to be a session id: ignored, 'b' stays
    expect(reg.getFocusSessionId()).toBe('b');
    reg.unregisterWindow(2);
    expect(reg.getFocusSessionId()).toBe('a');
    reg.registerWindow(2, 2); // a new window re-using the id starts with no selection and no focus
    reg.noteFocused(2);
    expect(reg.getFocusSessionId()).toBe('a');
    reg.setSelectedSession(1, null);
    expect(reg.getFocusSessionId()).toBeNull();
  });
});

describe('RemoteServer — a connected phone joins and leaves the registry', () => {
  async function makeServer(audience: WindowRegistry) {
    const { RemoteServer } = await import('../src/main/remote-server');
    return new RemoteServer(Object.assign(new EventEmitter(), { getAllSessions: () => [] }) as never, new EventEmitter() as never, { enabled: true, port: 9900, toSafeObject: () => ({}) } as never, undefined, { audience }) as any;
  }
  function connect(server: any, deviceId = 'device-1') {
    const ws: any = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [] as any[], send(raw: string) { this.sent.push(JSON.parse(raw)); }, close: vi.fn() });
    server.addClient(ws, deviceId, '127.0.0.1');
    return { ws, client: [...server.clients].find((c: any) => c.ws === ws) };
  }

  it('phones get distinct negative ids clear of the buddy\'s -1 stand-in, are removed on drop or on stop, and broadcasts reach the phones named (or all)', async () => {
    const reg = new WindowRegistry();
    reg.registerWindow(10, 1, 'buddy');
    const server = await makeServer(reg);
    const a = connect(server, 'a');
    const b = connect(server, 'b');
    const ids = [...reg.getSocketIds(), server.watchSubscriberId(a.client)];
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id: number) => id <= -1000)).toBe(true);
    // WHY: the buddy subscribe handler uses sender?.id ?? -1; with a phone connected it must still refuse.
    expect(() => reg.subscribe('s1', -1)).toThrow(/unknown window/);
    // A client record added straight to the set predates the registry: it has no audience id and is always reached.
    const legacyWs: any = { readyState: 1, bufferedAmount: 0, sent: [] as string[], send(raw: string) { this.sent.push(raw); }, close: vi.fn() };
    server.clients.add({ id: 'x', ws: legacyWs, deviceId: 'd', ip: 'i', connectedAt: 0, phase: 'live' });
    server.broadcast({ type: 'x:y', payload: 1 });
    expect([a.ws.sent.length, b.ws.sent.length, legacyWs.sent.length]).toEqual([1, 1, 1]);
    server.broadcast({ type: 'x:y', payload: 2 }, [a.client.audienceId]);
    expect([a.ws.sent.length, b.ws.sent.length, legacyWs.sent.length]).toEqual([2, 1, 2]);
    a.ws.emit('close', 1000, Buffer.from(''));
    expect(reg.getSocketIds()).toHaveLength(1);
    server.stop(true);
    expect(reg.getSocketIds()).toEqual([]);
  });

  it('a record that throws never costs a phone or a window its event (publish sends it unnumbered)', async () => {
    const { createPublish } = await import('../src/main/publish');
    const sent: any[] = []; const windows: any[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const publish = createPublish({
      records: { note: () => { throw new Error('record bug'); }, epochOf: () => null },
      toWindows: (sid, ch, args) => { windows.push([sid, ch, args]); },
      toSockets: (m) => { sent.push(m); },
    });
    expect(() => publish('s1', 'hook:event', { type: 'PermissionRequest' })).not.toThrow();
    expect(windows).toHaveLength(1);
    expect(sent).toEqual([{ type: 'hook:event', payload: { type: 'PermissionRequest' } }]);
    warn.mockRestore();
  });
});

describe('the per-session summary push', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the facts once, again only when they change, to a phone that joins later too, and never while nobody looks', async () => {
    const records = new SessionRecords();
    expect(JSON.stringify(records.summaries())).not.toMatch(/lastActivity/); // it would make every push differ
    const deliver = vi.fn();
    let looking = false;
    let phoneConnected: () => void = () => {};
    const push = startSessionSummaryPush({ records, deliver, hasAudience: () => looking, onPhoneConnected: (l) => { phoneConnected = l; return () => {}; } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deliver).not.toHaveBeenCalled(); // no session yet
    records.begin('s1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deliver).not.toHaveBeenCalled(); // changed, but nobody is looking
    looking = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0]).toEqual({ summaries: { s1: expect.objectContaining({ working: false, awaitingCount: 0, attention: 'ok' }) } });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(deliver).toHaveBeenCalledTimes(1); // nothing changed
    records.note('s1', 'transcript:event', { sessionId: 's1', type: 'user-message', uuid: 'u', timestamp: 1, data: { text: 'go' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1][0].summaries.s1.working).toBe(true);
    phoneConnected();
    expect(deliver).toHaveBeenCalledTimes(3);
    push.stop();
  });
});
