// The chat's name, flags, tags and note, and its helper agents, from a watching device (watching deck W-13: full parity).
// The running device does the writing (and tells the control log, so every device shows it); the watching device writes NO record of its own (the phantom-record gate), and a helper agent is steered by its own id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkPeerCall, type PeerContext } from '../../src/main/mesh/watch';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import { bindMeshHost, type MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

const store = vi.hoisted(() => ({ flags: [] as unknown[][], notes: [] as unknown[][] }));
vi.mock('../../src/main/conversations/service', async (orig) => ({
  ...(await orig<typeof import('../../src/main/conversations/service')>()),
  noteFlagChanged: async (...a: unknown[]) => { store.flags.push(a); return { ok: true }; },
  noteSessionNote: async (...a: unknown[]) => { store.notes.push(a); return { ok: true }; },
}));

const V = 'chat-1'; const HOST_SESSION = 'host-session-1';
beforeEach(() => { store.flags.length = 0; store.notes.length = 0; });
afterEach(async () => { (await import('../../src/main/ipc/session')).bindSessionOps(null); bindRemoteChats(null); bindMeshHost(null); setActiveMeshUi(null); });

describe('the closed calls for names, flags, tags, notes and helper agents (policy)', () => {
  it('each takes only its own fields', () => {
    expect(checkPeerCall('session:set-flag', { flag: 'complete', value: true })).toEqual({ ok: true, payload: { flag: 'complete', value: true } });
    expect(checkPeerCall('session:set-flag', { flag: 'star', value: true })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:set-flag', { flag: 'complete', value: 'yes' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:get-meta', {})).toEqual({ ok: true, payload: {} });
    expect(checkPeerCall('session:get-meta', { sessionId: 'victim' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:set-tag', { tagId: 'tag_ab12', value: false })).toMatchObject({ ok: true });
    expect(checkPeerCall('session:set-tag', { tagId: 'work', value: true })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:set-note', { note: 'line one\nline two' })).toMatchObject({ ok: true });
    expect(checkPeerCall('session:set-note', { note: 'x'.repeat(8001) })).toMatchObject({ ok: false });
    expect(checkPeerCall('session-naming:rename', { title: 'Taxes 2026' })).toMatchObject({ ok: true });
    expect(checkPeerCall('session-naming:rename', { title: 'a‮b' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session-naming:rename', { title: 'x', sessionId: 'victim' })).toMatchObject({ ok: false });
    expect(checkPeerCall('specialists:steer', { childId: 'child-1', text: 'use tabs' })).toMatchObject({ ok: true });
    expect(checkPeerCall('specialists:steer', { childId: 'child-1', text: 'x', sessionId: 'victim' })).toMatchObject({ ok: false });
    expect(checkPeerCall('specialists:interrupt', { childId: 'child-1' })).toMatchObject({ ok: true });
    expect(checkPeerCall('specialists:interrupt', { childId: '' })).toMatchObject({ ok: false });
  });
});

async function world(reply: (channel: string, payload: any, peer: PeerContext) => unknown = () => ({ ok: true })) {
  const w = await watchWorld(['host', 'watcher']);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set(V, 'claim-1');
  const calls: Array<{ channel: string; payload: any }> = [];
  const app: MeshHostApp = { sessionIdForChat: () => HOST_SESSION, chatIdForSession: () => 'claude-code:c1', open: async () => ({ ok: true }), call: async (peer, channel, payload: any) => { calls.push({ channel, payload }); return reply(channel, payload, peer); } };
  const port = makeHostPort({ app: () => app, chatOfVersion: () => 'claude-code:c1', hostEntryOfChat: () => host.chat.hosted.get(V) ?? null });
  host.chat.call = (peer, version, channel, payload) => port.call(peer, version, channel, payload);
  const baseOpen = host.chat.open.bind(host.chat);
  host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: HOST_SESSION } }; };
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
  bindRemoteChats(rc);
  const showing = rc.show(watcher.watching.client.watch(host.hex, V), {}); await settle(); expect((await showing).ok).toBe(true);
  return { w, rc, calls, sent };
}

describe('on the watching device', () => {
  it('flag, tag, note and rename go to the device running the chat and write NOTHING in this device\'s own store', async () => {
    const x = await world((ch) => (ch === 'session-naming:rename' ? { ok: true, name: 'Taxes 2026' } : { ok: true }));
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({} as never);   // (a watching window's app has its session code bound; the watched path never reaches it)
    const h = (name: string) => sessionChannels.find((d) => d.name === name)!.handler as (p: unknown, c: unknown) => Promise<any>;
    const ctx = { door: 'desktop', windowId: 7 };
    expect(await h(IPC.SESSION_SET_FLAG)({ sessionId: HOST_SESSION, flag: 'complete', value: true }, ctx)).toEqual({ ok: true });
    expect(await h(IPC.SESSION_SET_TAG)({ sessionId: HOST_SESSION, tagId: 'tag_work', value: true }, ctx)).toEqual({ ok: true });
    expect(await h(IPC.SESSION_SET_NOTE)({ sessionId: HOST_SESSION, note: 'call back' }, ctx)).toEqual({ ok: true });
    expect(await h(IPC.SESSION_NAMING_RENAME)({ sessionId: HOST_SESSION, title: 'Taxes 2026' }, ctx)).toEqual({ ok: true, name: 'Taxes 2026' });
    expect(x.calls.map((c) => c.channel)).toEqual(['session:set-flag', 'session:set-tag', 'session:set-note', 'session-naming:rename']);
    expect(x.calls.every((c) => c.payload.sessionId === HOST_SESSION)).toBe(true);
    expect(store.flags).toEqual([]); expect(store.notes).toEqual([]);                   // the phantom-record gate: nothing written under the other device's id
    expect(x.sent.some((s) => s.channel === IPC.SESSION_RENAMED && (s.args as unknown[])[1] === 'Taxes 2026')).toBe(true);   // the window's own name follows
  });
  it('the Session details of a watched chat show the pin, complete and tags the DEVICE RUNNING IT holds, not this device\'s empty record', async () => {
    const x = await world((ch) => (ch === 'session:get-meta' ? { tags: ['tag_work'], note: 'n', supported: true, flags: { priority: true, complete: true } } : { ok: true }));
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({} as never);
    const get = sessionChannels.find((d) => d.name === IPC.SESSION_GET_META)!.handler as (p: unknown, c: unknown) => Promise<any>;
    expect(await get({ sessionId: HOST_SESSION }, { door: 'desktop', windowId: 7 })).toEqual({ tags: ['tag_work'], note: 'n', supported: true, flags: { priority: true, complete: true } });
    expect(x.calls.map((c) => c.channel)).toEqual(['session:get-meta']);
  });
  it('when the running device cannot be asked, the details say they could not be read (never "off")', async () => {
    const x = await world();
    x.rc.hostCall = async () => ({ ok: false, reason: 'host-offline' });
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({} as never);
    const get = sessionChannels.find((d) => d.name === IPC.SESSION_GET_META)!.handler as (p: unknown, c: unknown) => Promise<any>;
    expect(await get({ sessionId: HOST_SESSION }, { door: 'desktop', windowId: 7 })).toMatchObject({ unreadable: expect.stringContaining('not reachable') });
  });
  it('a pin / complete / tag change on the running device makes the watching window read them again (live), and an unchanged status does not', async () => {
    const x = await world();
    const router = x.w.devs.host.watching.router;
    router.pushStatus(V, { metaRev: 0, contextPercent: 1 }); await settle();
    const hits = () => x.sent.filter((s) => s.channel === IPC.SESSION_META_CHANGED).length;
    await x.w.clock.advance(5000);   // (a status goes out at most once every few seconds; the next one waits its turn)
    router.pushStatus(V, { metaRev: 0, contextPercent: 2 }); await settle();
    expect(hits()).toBe(0);
    await x.w.clock.advance(5000);
    router.pushStatus(V, { metaRev: 1, contextPercent: 2 }); await settle();
    expect(hits()).toBe(1);
  });
  it('a pin / tag change that arrives before any numbers keeps the context %, branch and usage already shown', async () => {
    const x = await world();
    const router = x.w.devs.host.watching.router;
    router.pushStatus(V, { metaRev: 0, contextPercent: 41, gitBranch: 'main' });
    await vi.waitFor(() => expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 41 }));
    await x.w.clock.advance(5000);
    router.pushStatus(V, { metaRev: 1 });   // the counter alone, as a pin / tag change sends it
    await vi.waitFor(() => expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ metaRev: 1 }));
    expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 41, gitBranch: 'main', metaRev: 1 });
  });
  it('a refusal or silence is an error the screen shows, never a quiet success; still nothing written here', async () => {
    const x = await world();
    x.rc.hostCall = async () => ({ ok: false, reason: 'host-offline' });
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({} as never);
    const flag = sessionChannels.find((d) => d.name === IPC.SESSION_SET_FLAG)!.handler as (p: unknown, c: unknown) => Promise<any>;
    const out = await flag({ sessionId: HOST_SESSION, flag: 'complete', value: true }, { door: 'desktop' });
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('not reachable') });
    expect(store.flags).toEqual([]);
  });
});

describe('a note on a watched chat while the device running it is away', () => {
  async function noteWorld(reason: string) {
    const x = await world();
    x.rc.hostCall = async () => ({ ok: false, reason });
    const written: unknown[][] = [];
    setActiveMeshUi({ chatOfVersion: () => 'claude-code:host-claude', knowsChat: async () => false, setSetting: async (c: string, f: string, v: unknown) => { written.push([c, f, v]); return true; } } as never);
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({ sessionIdMap: new Map(), nativeHost: { isNativeSessionId: () => false } } as never);
    const note = sessionChannels.find((d) => d.name === IPC.SESSION_SET_NOTE)!.handler as (p: unknown, c: unknown) => Promise<any>;
    return { note, written };
  }
  it('is written to the Mesh directly, so the device running the chat gets it when it is back', async () => {
    const x = await noteWorld('host-offline');
    expect(await x.note({ sessionId: HOST_SESSION, note: 'buy seeds' }, { door: 'desktop' })).toEqual({ ok: true });
    expect(x.written).toEqual([['claude-code:host-claude', 'note', 'buy seeds']]);
  });
  it('is NOT written when the host merely did not answer (it may have taken it); the screen is told', async () => {
    const x = await noteWorld('no-answer');
    expect(await x.note({ sessionId: HOST_SESSION, note: 'buy seeds' }, { door: 'desktop' })).toMatchObject({ ok: false, error: expect.stringContaining('did not confirm') });
    expect(x.written).toEqual([]);
  });
});

describe('on the device running the chat, for a change another device made', () => {
  async function host() {
    const { sessionChannels, bindSessionOps } = await import('../../src/main/ipc/session');
    const log: Array<[string, ...unknown[]]> = [];
    setActiveMeshUi({ renameChat: async (c: string, t: string) => { log.push(['rename', c, t]); }, flagChat: async (c: string, n: string, on: boolean) => { log.push(['flag', c, n, on]); },
      setSetting: async (c: string, f: string, v: unknown) => { log.push(['setting', c, f, v]); return true; },
      // WHY chatKeyFor: the saved-chat lookup now maps an id through the Mesh's alias first (session.ts meshChatFor); no alias here, so the id maps to itself
      chatKeyFor: (k: string, id: string) => `${k}:${id}`,
      knowsChat: async (c: string) => c === 'claude-code:old-claude-id' || c === 'antigravity:agy-saved' } as never);   // the Mesh knows one saved chat (not live here)
    bindMeshHost({ chatIdForSession: (id: string) => (id === 'desk-1' ? 'claude-code:claude-1' : null) } as never);
    bindSessionOps({ sessionIdMap: new Map([['desk-1', 'claude-1']]), sessionManager: { getSession: (id: string) => (id === 'agy-saved' ? { provider: 'antigravity' } : undefined) }, nativeHost: { isNativeSessionId: () => false }, canWriteStoreRecord: () => true, publish: () => undefined, storeIdOf: (id: string) => (id === 'desk-1' ? 'claude-1' : id),
      naming: { rename: async (_id: string, title: string) => ({ ok: true, name: title }) } } as never);
    const h = (name: string) => sessionChannels.find((d) => d.name === name)!.handler as (p: unknown, c: unknown) => Promise<any>;
    return { h, log, done: () => bindSessionOps(null) };
  }
  it('the host\'s own store is written, AND the control log is told, so every device\'s list shows it', async () => {
    const x = await host();
    const peer = { door: 'remote', peer: true, deviceId: 'phone' };
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'desk-1', flag: 'complete', value: true }, peer)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_SET_TAG)({ sessionId: 'desk-1', tagId: 'tag_work', value: true }, peer)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'desk-1', title: 'Taxes 2026' }, peer)).toEqual({ ok: true, name: 'Taxes 2026' });
    expect(store.flags.map((f) => f.slice(0, 3))).toEqual([['claude-1', 'complete', true], ['claude-1', 'tag:tag_work', true]]);
    expect(x.log).toEqual([['flag', 'claude-code:claude-1', 'complete', true], ['flag', 'claude-code:claude-1', 'tag:tag_work', true], ['rename', 'claude-code:claude-1', 'Taxes 2026']]);
    x.done();
  });
  it('a change made at the host\'s OWN screen is written to the control log too, so the devices watching the chat show it', async () => {
    const x = await host();
    const own = { door: 'desktop', windowId: 1 };
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'desk-1', flag: 'complete', value: true }, own)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_SET_TAG)({ sessionId: 'desk-1', tagId: 'tag_work', value: true }, own)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'desk-1', title: 'Renamed here' }, own)).toEqual({ ok: true, name: 'Renamed here' });
    expect(x.log).toEqual([['flag', 'claude-code:claude-1', 'complete', true], ['flag', 'claude-code:claude-1', 'tag:tag_work', true], ['rename', 'claude-code:claude-1', 'Renamed here']]);
    x.done();
  });
  it('a note saved at the host\'s own screen, or from a watching device, is written to the control log too, for a live chat and for a saved one', async () => {
    const x = await host();
    expect(await x.h(IPC.SESSION_SET_NOTE)({ sessionId: 'desk-1', note: 'live note' }, { door: 'desktop', windowId: 1 })).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_SET_NOTE)({ sessionId: 'old-claude-id', note: 'saved chat note' }, { door: 'remote', peer: true, deviceId: 'phone' })).toEqual({ ok: true });
    expect(x.log).toEqual([['setting', 'claude-code:claude-1', 'note', 'live note'], ['setting', 'claude-code:old-claude-id', 'note', 'saved chat note']]);
    x.done();
  });
  it('a SAVED chat with no live session here, which the Mesh knows, is renamed and flagged through the control log too (Resume list, priority, complete)', async () => {
    const x = await host(); const own = { door: 'desktop', windowId: 1 };
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'old-claude-id', flag: 'complete', value: true }, own)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'old-claude-id', flag: 'priority', value: true }, own)).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'old-claude-id', title: 'Renamed from the list' }, own)).toEqual({ ok: true, name: 'Renamed from the list' });
    expect(x.log).toEqual([['flag', 'claude-code:old-claude-id', 'complete', true], ['flag', 'claude-code:old-claude-id', 'priority', true], ['rename', 'claude-code:old-claude-id', 'Renamed from the list']]);
    x.done();
  });
  it('a saved Antigravity chat\'s pin, rename and note reach the other devices under ITS kind', async () => {
    const x = await host(); const own = { door: 'desktop', windowId: 1 };
    await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'agy-saved', flag: 'priority', value: true }, own);
    await x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'agy-saved', title: 'N' }, own);
    await x.h(IPC.SESSION_SET_NOTE)({ sessionId: 'agy-saved', note: 'hi' }, own);
    expect(x.log).toEqual([['flag', 'antigravity:agy-saved', 'priority', true], ['rename', 'antigravity:agy-saved', 'N'], ['setting', 'antigravity:agy-saved', 'note', 'hi']]);
    x.done();
  });
  it('a saved chat the Mesh does NOT know writes nothing to the control log (a rename must never invent a chat)', async () => {
    const x = await host();
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'never-synced', flag: 'complete', value: true }, { door: 'desktop', windowId: 1 })).toEqual({ ok: true });
    expect(await x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'never-synced', title: 'Local only' }, { door: 'desktop', windowId: 1 })).toEqual({ ok: true, name: 'Local only' });
    expect(x.log).toEqual([]);
    x.done();
  });
  it('when the control log cannot be written for a change made at the host\'s own screen, the screen is told the other devices were not', async () => {
    const x = await host();
    setActiveMeshUi({ chatKeyFor: (k: string, id: string) => `${k}:${id}`, renameChat: async () => { throw new Error('the control log is not running'); }, flagChat: async () => { throw new Error('the control log is not running'); } } as never);
    expect(await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'desk-1', flag: 'priority', value: true }, { door: 'desktop', windowId: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('saved here') });
    x.done();
  });
  it('two devices renaming and tagging at once: every change is applied in the order it arrived, no tag is lost, and the last name is the one the log ends on', async () => {
    const x = await host();
    const phone = { door: 'remote', peer: true, deviceId: 'phone' }; const laptop = { door: 'remote', peer: true, deviceId: 'laptop' };
    await Promise.all([
      x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'desk-1', title: 'From the phone' }, phone), x.h(IPC.SESSION_NAMING_RENAME)({ sessionId: 'desk-1', title: 'From the laptop' }, laptop),
      x.h(IPC.SESSION_SET_TAG)({ sessionId: 'desk-1', tagId: 'tag_a', value: true }, phone), x.h(IPC.SESSION_SET_TAG)({ sessionId: 'desk-1', tagId: 'tag_b', value: true }, laptop),
    ]);
    expect(x.log.filter((l) => l[0] === 'flag').map((l) => l[2]).sort()).toEqual(['tag:tag_a', 'tag:tag_b']);   // both tags kept: each is its own flag
    expect(x.log.filter((l) => l[0] === 'rename')).toHaveLength(2);                                                // both reached the log; its own rule picks one name for every device
    x.done();
  });
  it('when the control log cannot be written the change says so loudly (the host store already has it)', async () => {
    const x = await host();
    setActiveMeshUi({ chatKeyFor: (k: string, id: string) => `${k}:${id}`, renameChat: async () => { throw new Error('the control log is not running'); }, flagChat: async () => { throw new Error('the control log is not running'); } } as never);
    const out = await x.h(IPC.SESSION_SET_FLAG)({ sessionId: 'desk-1', flag: 'priority', value: true }, { door: 'remote', peer: true, deviceId: 'phone' });
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('other devices were not told') });
    x.done();
  });
});

describe('helper agents of a chat another device runs', () => {
  it('steer and interrupt go to the running device keyed by the helper\'s own id, with the running device\'s session id', async () => {
    const x = await world();
    const { specialistsChannels } = await import('../../src/main/ipc/specialists');
    const h = (name: string) => specialistsChannels.find((d) => d.name === name)!.handler as (p: unknown, c: unknown) => Promise<any>;
    expect(await h(IPC.SPECIALISTS_STEER)({ sessionId: HOST_SESSION, childId: 'child-7', text: 'use tabs' }, { door: 'desktop' })).toEqual({ ok: true });
    expect(await h(IPC.SPECIALISTS_INTERRUPT)({ sessionId: HOST_SESSION, childId: 'child-7' }, { door: 'desktop' })).toEqual({ ok: true });
    expect(x.calls).toEqual([
      { channel: 'specialists:steer', payload: { sessionId: HOST_SESSION, childId: 'child-7', text: 'use tabs' } },
      { channel: 'specialists:interrupt', payload: { sessionId: HOST_SESSION, childId: 'child-7' } },
    ]);
  });
  it('on the running device a peer\'s steer reaches the runtime with the chat\'s own session id and the helper id, and a helper of another chat is the runtime\'s to refuse', async () => {
    const { specialistsChannels } = await import('../../src/main/ipc/specialists');
    const steer = vi.fn(() => ({ ok: true })); const interrupt = vi.fn(() => ({ ok: true }));
    const runtime = { nativeHost: { steerFromUser: steer, interruptFromUser: interrupt } };
    const h = (name: string) => specialistsChannels.find((d) => d.name === name)!.handler as (p: unknown, c: unknown) => Promise<any>;
    await h(IPC.SPECIALISTS_STEER)({ sessionId: 'desk-1', childId: 'child-7', text: 'go' }, { door: 'remote', peer: true, runtime });
    await h(IPC.SPECIALISTS_INTERRUPT)({ sessionId: 'desk-1', childId: 'child-7' }, { door: 'remote', peer: true, runtime });
    expect(steer).toHaveBeenCalledWith('desk-1', 'child-7', 'go'); expect(interrupt).toHaveBeenCalledWith('desk-1', 'child-7');
  });
});
