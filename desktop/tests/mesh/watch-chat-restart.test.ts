// A watch follows the CHAT, not one running session: when the device running a watched chat starts it again (its program died, a message or a setting
// restarted it), under the same session id or another, every window and phone watching it is carried over by itself, and its tab never changes.
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
import { AudienceFills } from '../../src/main/audience-fill';
import { PHONE_VIEW, RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { IPC } from '../../src/shared/backend-contract';
import { K } from '../../src/main/mesh/watch/wire';
import { settle, watchWorld } from './watch-world';

afterEach(() => { bindRemoteChats(null); });

async function world(first: { sessionId: string; instance: string } | null = { sessionId: 'run-1', instance: 'a' }, phone = false) {
  const w = await watchWorld(['host', 'watcher']);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set('chat-1', 'claim-1');
  host.chat.running.set('chat-1', { sessionId: 'run-1', instance: 'a' });
  const sent: Array<{ window: number; channel: string; args: any[] }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (window, channel, args) => { sent.push({ window, channel, args: args as any[] }); }, isLocalSession: () => false, defaultWindowId: () => 7, ...(phone ? { phoneView: PHONE_VIEW } : {}), reopen: async () => ({ ok: false, reason: 'should-not-be-asked' }) });
  bindRemoteChats(rc);
  const proxy = watcher.watching.client.watch(host.hex, 'chat-1');
  const showing = rc.show(proxy, {}); await settle(); await showing;
  host.chat.running.set('chat-1', first);
  /** The chat starts again on its device: a new session record, so its event numbers start over. */
  const restart = async (sessionId: string, instance: string): Promise<void> => { host.chat.running.set('chat-1', { sessionId, instance }); host.chat.seq.set('chat-1', 0); await w.clock.advance(2_000); await settle(); };
  const lines = (window: number) => sent.filter((m) => m.window === window && m.channel === 'transcript:event').map((m) => m.args[0]);
  const gone = () => sent.filter((m) => m.channel === IPC.SESSION_DESTROYED || m.channel === IPC.SESSION_CREATED).slice(phone ? 2 : 1);
  return { w, host, rc, sent, proxy, restart, lines, gone };
}

describe('a watched chat that is started again on its device', () => {
  for (const [what, id, instance] of [['under a new session id (its program died, a restart by a message or a setting)', 'run-2', 'b'], ['under the same session id (an assistant or Antigravity chat)', 'run-1', 'b']] as const) {
    it(`${what}: the watcher is filled again and shows the new lines in the SAME tab`, async () => {
      const x = await world();
      // some lines before, so the watcher's count is ahead of the new session's
      for (let i = 0; i < 5; i++) x.host.chat.emit('chat-1', 'transcript:event', { sessionId: 'run-1', n: i });
      await settle();
      await x.restart(id, instance);
      x.host.chat.emit('chat-1', 'transcript:event', { sessionId: id, text: 'the reply', data: { parentSessionId: id } }); await settle();
      expect(x.lines(7).at(-1)).toEqual({ sessionId: 'run-1', text: 'the reply', data: { parentSessionId: 'run-1' } });
      expect(x.sent.some((m) => m.channel === IPC.SESSION_REFILL && m.args[0] === 'run-1')).toBe(true);
      expect(x.gone()).toEqual([]);
      expect(x.rc.stateOf('run-1')?.state).toBe('live');
      const opened = x.rc.open('run-1', 7) as any;
      expect(opened.hostSessionId).toBe('run-1');
    });
  }
  it('a phone showing it is carried over the same way', async () => {
    const x = await world(undefined, true);
    await x.restart('run-2', 'b');
    x.host.chat.emit('chat-1', 'transcript:event', { sessionId: 'run-2', text: 'on the phone' }); await settle();
    expect(x.lines(PHONE_VIEW).at(-1)).toEqual({ sessionId: 'run-1', text: 'on the phone' });
    expect(x.gone()).toEqual([]);
  });
  it('first event of the new session arrives before the next beat: the watcher is filled again, nothing is filed under the dead id', async () => {
    const x = await world();
    x.host.chat.running.set('chat-1', { sessionId: 'run-2', instance: 'b' }); x.host.chat.seq.set('chat-1', 0);
    x.host.chat.emit('chat-1', 'transcript:event', { sessionId: 'run-2', text: 'early' }); await settle();
    expect(x.sent.some((m) => m.channel === IPC.SESSION_REFILL)).toBe(true);
    expect(x.lines(7).every((l) => l.sessionId === 'run-1')).toBe(true);
  });
  it('a watcher told the chat was not running (it could not be started then) is filled by itself once it runs', async () => {
    const x = await world(null);
    x.proxy.ask(); await settle();
    expect(x.rc.stateOf('run-1')?.state).toBe('gone');
    await x.restart('run-3', 'c');
    expect(x.rc.stateOf('run-1')?.state).toBe('live');
    x.host.chat.emit('chat-1', 'transcript:event', { sessionId: 'run-3', text: 'back' }); await settle();
    expect(x.lines(7).at(-1)).toEqual({ sessionId: 'run-1', text: 'back' });
  });
});

// a third computer: the chat moved on to another one. The window is told which tab takes the old one's place, so the box (and a message waiting in it) goes along.
describe('a watched chat that moved to another computer', () => {
  it('the reopened tab is named as the replacement of the old one', async () => {
    const w = await watchWorld(['host', 'watcher']);
    const host = w.devs.host;
    host.chat.hosted.set('chat-1', 'claim-1'); host.chat.running.set('chat-1', { sessionId: 'run-1', instance: 'a' });
    const sent: Array<{ channel: string; args: any[] }> = []; const asked: unknown[][] = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args: args as any[] }); }, isLocalSession: () => false, defaultWindowId: () => 7, reopen: async (...a) => { asked.push(a); return { ok: true, sessionId: 'run-9' }; } });
    bindRemoteChats(rc);
    const showing = rc.show(w.devs.watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle(); await showing;
    host.watching.router.chatMoved('chat-1'); await settle(); await settle();
    expect(asked[0]?.[2]).toBe('run-1');
    expect(sent.find((m) => m.channel === IPC.SESSION_REPLACED)?.args.slice(0, 2)).toEqual(['run-1', 'run-9']);
  });
});

describe('a watched chat whose program ends on its device', () => {
  const crash = (x: Awaited<ReturnType<typeof world>>) => { x.host.chat.running.set('chat-1', null); x.host.watching.router.afterExit('chat-1', { type: IPC.SESSION_DESTROYED, payload: { sessionId: 'run-1', exitCode: 1 } }); };
  it('a crash reaches the watching tab as the end of its own chat, with the waiting messages that follow, and a restart fills it again', async () => {
    const x = await world();
    crash(x); await settle();
    expect(x.sent.filter((m) => m.channel === IPC.SESSION_DESTROYED).map((m) => m.args.slice(0, 2))).toEqual([['run-1', 1]]);
    x.host.watching.router.afterExit('chat-1', { type: IPC.SESSION_LIVE, payload: { sessionId: 'run-1', kind: 'queue' } }); await settle();
    expect(x.sent.filter((m) => m.channel === IPC.SESSION_LIVE).at(-1)?.args[0]).toMatchObject({ sessionId: 'run-1', kind: 'queue' });
    await x.restart('run-2', 'b');
    expect(x.sent.some((m) => m.channel === IPC.SESSION_REFILL && m.args[0] === 'run-1')).toBe(true);
    expect(x.rc.owns('run-1')).toBe(true);
  });
  it('closing the crashed chat there closes the watching tab', async () => {
    const x = await world();
    crash(x); await settle();
    x.host.watching.router.afterExit('chat-1', { type: IPC.SESSION_DESTROYED, payload: { sessionId: 'run-1', exitCode: 0 } }); await settle();
    expect(x.rc.owns('run-1')).toBe(false);
  });
});

describe('an ask that is lost while a person waits', () => {
  it('is repeated within a few seconds, and again, though the computer keeps beating', async () => {
    const x = await world();
    let lost = 2; const asks: number[] = [];
    const heard = x.host.watching.router.onFrame.bind(x.host.watching.router);
    vi.spyOn(x.host.watching.router, 'onFrame').mockImplementation(async (f) => {
      if (f.header.kind === K.ask) { asks.push(x.w.clock.now()); if (lost-- > 0) return true; }
      return heard(f);
    });
    x.proxy.wake = true; x.proxy.ask(); await settle();
    for (let i = 0; i < 20; i++) { await x.w.clock.advance(1_000); await settle(); }
    expect(x.proxy.state).toBe('live');
    expect(asks).toHaveLength(3);
    expect(asks[2] - asks[0]).toBeLessThanOrEqual(16_000);
  });
});
