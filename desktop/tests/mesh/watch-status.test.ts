// The status numbers of a chat another device runs (watching deck W-13: full parity): context %, usage windows, git branch and session stats are the RUNNING device's own, pushed for that chat only,
// bounded in rate, never this device's. A device that is not watching gets nothing; numbers from a device that is no longer reachable are not shown.
import { afterEach, describe, expect, it } from 'vitest';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats, type WatchStateEvent } from '../../src/main/mesh-remote-chats';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

const V = 'chat-1'; const HOST_SESSION = 'host-session-1';
afterEach(() => bindRemoteChats(null));

async function world(names = ['host', 'watcher']) {
  const w = await watchWorld(names);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set(V, 'claim-1');
  const baseOpen = host.chat.open.bind(host.chat);
  host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: HOST_SESSION } }; };
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
  bindRemoteChats(rc);
  const showing = rc.show(watcher.watching.client.watch(host.hex, V), {}); await settle(); expect((await showing).ok).toBe(true);
  const states = (): WatchStateEvent[] => sent.filter((s) => s.channel === IPC.SESSION_WATCH_STATE).map((s) => s.args[0] as WatchStateEvent);
  const push = (n: number) => host.watching.router.pushStatus(V, { contextPercent: n, gitBranch: 'main', sessionStats: { costUsd: n }, usage: { five_hour: { utilization: n } }, chatgptUsage: null });
  return { w, host, watcher, rc, states, push, sent };
}

describe('the running device\'s numbers for a watched chat', () => {
  it('none are known before the first set arrives (this device\'s own are never put in their place), then the host\'s own are shown', async () => {
    const x = await world();
    expect(x.rc.stateOf(HOST_SESSION)?.status).toBeUndefined();
    x.push(61); await settle();
    expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 61, gitBranch: 'main', sessionStats: { costUsd: 61 }, usage: { five_hour: { utilization: 61 } } });
    expect(x.states().some((s) => s.status?.contextPercent === 61)).toBe(true);   // the window is told
  });
  it('is bounded: the same numbers are not resent, and a change within a few seconds waits its turn (the newest wins) instead of flooding', async () => {
    const x = await world();
    x.push(10); await settle();
    const frames = () => x.watcher.framesSeen.filter((k) => k === 'watch-status').length;
    expect(frames()).toBe(1);
    x.push(10); await settle(); expect(frames()).toBe(1);                       // same numbers: nothing
    x.push(11); x.push(12); x.push(13); await settle(); expect(frames()).toBe(1); // changes inside the window are held, not sent
    expect(x.rc.stateOf(HOST_SESSION)?.status?.contextPercent).toBe(10);
    await x.w.clock.advance(5000); await settle();
    expect(frames()).toBe(2);                                                    // one frame, the newest
    expect(x.rc.stateOf(HOST_SESSION)?.status?.contextPercent).toBe(13);
  });
  it('a device that is not watching the chat is sent nothing', async () => {
    const x = await world(['host', 'watcher', 'bystander']);
    x.push(70); await settle();
    expect(x.w.devs.bystander.framesSeen.filter((k) => k === 'watch-status')).toEqual([]);
  });
  it('a device that starts watching later is given the latest numbers right away', async () => {
    const x = await world(['host', 'watcher', 'late']);
    x.push(42); await settle();
    const late = x.w.devs.late; const rc2 = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 9 });
    const showing = rc2.show(late.watching.client.watch(x.host.hex, V), {}); await settle();
    expect((await showing).ok).toBe(true); await settle();
    expect(rc2.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 42 });
  });
  it('numbers from a host that is no longer reachable are not shown (they would be stale)', async () => {
    const x = await world();
    x.push(55); await settle();
    expect(x.rc.stateOf(HOST_SESSION)?.status?.contextPercent).toBe(55);
    x.watcher.watching.client.setDevicePresent(x.host.hex, false); await settle();
    expect(x.rc.stateOf(HOST_SESSION)?.state).toBe('host-offline');
    expect(x.rc.stateOf(HOST_SESSION)?.status).toBeUndefined();
  });
  it('a frame that is not from the chat\'s own current host entry is ignored', async () => {
    const x = await world();
    const proxy = x.watcher.watching.client.proxy(V)!;
    proxy.onStatus({ version: V, hostEntry: 'some-old-claim', json: JSON.stringify({ contextPercent: 99 }) });
    expect(x.rc.stateOf(HOST_SESSION)?.status).toBeUndefined();
  });
});
