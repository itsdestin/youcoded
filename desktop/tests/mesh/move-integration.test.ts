// The move (device menu) and watching parity (model, status, /fast /effort) working as one:
//   * a message sent to a chat that is being moved is held for BOTH kinds of chat, text kept, naming the device;
//   * a window watching a chat that moved is shown the chat again on the device that runs it now, and nothing of the old device's numbers carries over;
//   * /fast and /effort of a watched chat are a closed `mode:set` call that the running device types itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// WHY a longer test budget: these tests pair and fill over real timers; on a starved machine (load average 400, 2026-12-09) the default 30 s ran out although each passes alone in seconds. A wall-clock budget, not a hang.
vi.setConfig({ testTimeout: 120_000 });
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { checkPeerCall } from '../../src/main/mesh/watch';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import { IPC } from '../../src/shared/backend-contract';
import { movingSentence } from '../../src/renderer/utils/notice-words';
import { settle, watchWorld } from './watch-world';

afterEach(() => { bindRemoteChats(null); bindMeshHost(null); setActiveMeshUi(null); });

describe('a message sent while a chat is being moved away', () => {
  it('an assistant chat refuses it with the same hold Claude Code chats have, naming the device, and nothing reaches the runtime', async () => {
    bindMeshHost({ chatIdForSession: (id: string) => (id === 'ns1' ? 'native:c1' : null) } as never);
    setActiveMeshUi({ sendHeld: (c: string) => (c === 'native:c1' ? { why: 'moving', to: 'Desktop' } : null) } as never);
    const { nativeChannels } = await import('../../src/main/ipc/native');
    const send = vi.fn(() => ({ status: 'sent' }));
    const ctx = { door: 'desktop', runtime: { nativeHost: { inputAdmission: () => ({ n: 1 }), inputAdmissionCurrent: () => true, startupStateFor: () => null, send }, records: { noteSend: () => undefined } } };
    const h = nativeChannels.find((d) => d.name === IPC.NATIVE_SEND)!.handler as (p: unknown, c: unknown) => Promise<any>;
    expect(await h({ sessionId: 'ns1', text: 'hello', attachments: [] }, ctx)).toEqual({ status: 'failed', reason: 'moving', to: 'Desktop' });
    expect(send).not.toHaveBeenCalled();
    expect(movingSentence('Desktop')).toBe('Moving this chat to Desktop. Your message is still here. Try again in a moment.');
    expect(movingSentence()).toContain('another device');
  });
  it('a Claude Code chat\'s queue answers with the device name too, so both kinds say the same sentence', async () => {
    bindMeshHost({ chatIdForSession: () => 'claude-code:c2' } as never);
    setActiveMeshUi({ sendHeld: () => ({ why: 'moving', to: 'Laptop' }) } as never);
    const { queueChannels } = await import('../../src/main/ipc/queue');
    const h = queueChannels[0].handler as (p: unknown, c: unknown) => Promise<any>;
    const out = await h({ sessionId: 's2', action: { kind: 'enqueue', queueId: '11111111-2222-4333-8444-555555555555', payload: { sendEpoch: '66666666-7777-4888-9999-aaaaaaaaaaaa', sendId: 'send-1', originalText: 'hi', displayContent: 'hi', attachments: [] } } }, { door: 'desktop' });
    expect(out).toMatchObject({ status: 'rejected', retryable: true, heldFor: 'Laptop' });
  });
});

describe('the other queue actions while a chat is being moved away', () => {
  it('clear, send-now and remove are refused like a new message, so the old session does nothing more', async () => {
    bindMeshHost({ chatIdForSession: () => 'claude-code:c3' } as never);
    setActiveMeshUi({ sendHeld: () => ({ why: 'moving', to: 'Laptop' }) } as never);
    const { queueChannels } = await import('../../src/main/ipc/queue');
    const h = queueChannels[0].handler as (p: unknown, c: unknown) => Promise<any>;
    for (const action of [{ kind: 'clear' }, { kind: 'send-now', itemId: 'i1' }, { kind: 'remove', itemId: 'i1' }]) {
      expect(await h({ sessionId: 's3', action }, {})).toMatchObject({ status: 'rejected', retryable: true, heldFor: 'Laptop' });
    }
  });
});

describe('/fast and /effort of a watched chat', () => {
  it('are a closed pair: one setting, one of its fixed values, nothing else', () => {
    expect(checkPeerCall('mode:set', { setting: 'fast', value: 'on' })).toEqual({ ok: true, payload: { setting: 'fast', value: 'on' } });
    expect(checkPeerCall('mode:set', { setting: 'effort', value: 'high' })).toMatchObject({ ok: true });
    for (const bad of [{ setting: 'fast', value: 'maybe' }, { setting: 'effort', value: 'extreme' }, { setting: 'model', value: 'on' }, { setting: 'fast', value: 'on', keys: 'x' }, {}]) expect(checkPeerCall('mode:set', bad)).toMatchObject({ ok: false });
  });
  it('reach the running device with ITS session id, never the watcher\'s', async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const port = makeHostPort({ app: () => ({ sessionIdForChat: () => 'host-1', chatIdForSession: () => 'claude-code:c', open: async () => ({ ok: true }), call: async (_p: unknown, channel: string, payload: unknown) => { calls.push({ channel, payload }); return { status: 'done' }; } }) as never, chatOfVersion: () => 'claude-code:c', hostEntryOfChat: () => 'claim' });
    await port.call({ deviceId: 'd', name: 'Phone' } as never, 'v1', 'mode:set', { setting: 'effort', value: 'max' });
    expect(calls).toEqual([{ channel: 'mode:set', payload: { sessionId: 'host-1', setting: 'effort', value: 'max' } }]);
  });
  it('the running device types the command itself, records it in its own settings, and refuses while a question holds the keyboard', async () => {
    const { findChannel } = await import('../../src/main/ipc/channel-table');   // (the table is the front door; importing peer-actions first would load it half-built)
    const h = findChannel(IPC.MODE_SET)!.handler as (p: unknown, c: unknown) => Promise<any>;
    const typed: string[] = []; let blocked: string | null = null;
    const ctx = { door: 'remote', peer: true, runtime: {}, sessionOps: undefined };
    const { bindSessionOps } = await import('../../src/main/ipc/session');
    bindSessionOps({ sessionIdMap: new Map([['s1', 'conv-1']]), sessionManager: { getSession: () => ({ provider: 'claude' }), sendInput: (_id: string, t: string) => { typed.push(t); return true; } }, screens: { queueInputBlock: () => blocked, boxDraft: () => '' } } as never);
    try {
      expect(await h({ sessionId: 's1', setting: 'fast', value: 'on' }, ctx)).toEqual({ status: 'done' });
      expect(typed).toEqual(['/fast on\r']);
      expect(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'youcoded-model-modes.json'), 'utf8'))).toMatchObject({ fast: true });   // the running device's own file (the test's temp home)
      // and for THAT chat (per chat since 2026-12-18): a watcher asking for the chat's modes gets the chat's own value, not the device's last choice
      expect(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'youcoded-chat-modes.json'), 'utf8')).chats['conv-1']).toEqual({ fast: true });
      const answer = findChannel(IPC.MODELS_AVAILABLE)!.handler as (p: unknown, c: unknown) => Promise<any>;
      await fs.promises.writeFile(path.join(os.homedir(), '.claude', 'youcoded-model-modes.json'), JSON.stringify({ fast: false, effort: 'max' }));   // the device's last choice moved on since
      expect((await answer({ sessionId: 's1' }, ctx)).modes).toEqual({ fast: true, effort: 'max' });
      blocked = 'menu';
      expect(await h({ sessionId: 's1', setting: 'effort', value: 'low' }, ctx)).toMatchObject({ status: 'refused', reason: 'keyboard-busy' });
      expect(typed).toEqual(['/fast on\r']);
    } finally { bindSessionOps(null); }
  });
});

describe('a window watching a chat that moves to another device', () => {
  async function world(reopen: (version: string, windowId: number) => Promise<{ ok: true } | { ok: false; reason: string }>, more: { repointSlowTries?: number; repointSlowWaitMs?: number; untilVisible?: (ids: number[], signal: AbortSignal) => Promise<void> } = {}, chatEnded?: (id: string) => Promise<'complete' | 'deleted' | null>) {
    const w = await watchWorld(['host', 'watcher']);
    const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const sent: Array<{ channel: string; args: unknown[] }> = []; const logs: string[] = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7, reopen, repointTries: 3, repointWaitMs: 1, ...more, ...(chatEnded ? { chatEnded } : {}), log: (l) => { logs.push(l); } });
    bindRemoteChats(rc);
    const proxy = watcher.watching.client.watch(host.hex, 'chat-1');
    const showing = rc.show(proxy, {}); await settle(); await showing;
    return { host, rc, sent, proxy, logs, watcher, clock: w.clock };
  }
  it('is shown the chat again where it runs now; the old entry closes only after the new one opened', async () => {
    const order: string[] = [];
    const x = await world(async (version, windowId) => { order.push(`reopen ${version} in ${windowId}`); return { ok: true }; });
    x.host.watching.router.chatMoved('chat-1'); await settle();
    expect(order).toEqual(['reopen chat-1 in 7']);
    expect(x.rc.owns('host-session-1')).toBe(false);                                        // the old watch is closed
    expect(x.sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(true);
  });
  it('keeps its plain "no longer open there" state when the new device cannot be reached, and tries again a few times first', async () => {
    let tries = 0;
    const x = await world(async () => { tries++; return { ok: false, reason: 'device-offline' }; });
    x.host.watching.router.chatMoved('chat-1'); for (let i = 0; i < 6; i++) await settle();
    expect(tries).toBeGreaterThanOrEqual(3);   // (the slow looks start after the three quick ones)
    expect(x.rc.owns('host-session-1')).toBe(true);
    expect(x.rc.stateOf('host-session-1')?.state).toBe('not-hosted');
  });
  it('keeps looking after the quick tries: a chat resumed on the other device LATER brings the tab back (it says "not connected" meanwhile)', async () => {
    let tries = 0;
    // the device is on but the chat is not open there yet for the first five looks (three quick, two slow); then the person resumes it
    const x = await world(async () => { tries++; return tries <= 5 ? { ok: false, reason: 'device-offline' } : { ok: true }; }, { repointSlowTries: 10, repointSlowWaitMs: 150 });
    x.host.watching.router.chatMoved('chat-1');
    for (let i = 0; i < 3; i++) await settle();
    expect(x.rc.stateOf('host-session-1')?.state).toBe('not-hosted');            // after the quick tries it already says so
    expect(x.logs.some((l) => l.includes('gave up (tries-used-up)'))).toBe(true);
    // WHY a wait on the count, not a fixed sleep: the slow looks run on a real timer, and a busy machine outruns any fixed pause
    await vi.waitFor(() => expect(tries).toBe(6), { timeout: 10_000 }); await settle();
    await vi.waitFor(() => expect(x.rc.owns('host-session-1')).toBe(false), { timeout: 10_000 });
    expect(x.rc.owns('host-session-1')).toBe(false);                             // the old entry was replaced once the chat could be opened
  });
  it('a new device whose copy is announced late (copy-not-here-yet) is waited for, quick and slow phases, and the tab comes back by itself', async () => {
    let tries = 0;
    const x = await world(async () => { tries++; return tries <= 5 ? { ok: false, reason: 'copy-not-here-yet' } : { ok: true }; }, { repointSlowTries: 10, repointSlowWaitMs: 150 });
    x.host.watching.router.chatMoved('chat-1');
    await vi.waitFor(() => expect(tries).toBe(6), { timeout: 10_000 }); await settle();
    await vi.waitFor(() => expect(x.rc.owns('host-session-1')).toBe(false), { timeout: 10_000 });   // the old entry was replaced by the re-opened one
  });
  it('the slow looks wait while the window is hidden and use up no tries, then go on when it is shown', async () => {
    let tries = 0; let asked = 0; let show: () => void = () => undefined; const shownP = new Promise<void>((res) => { show = res; });
    const x = await world(async () => { tries++; return tries <= 4 ? { ok: false as const, reason: 'device-offline' } : { ok: true as const }; }, { repointSlowTries: 10, repointSlowWaitMs: 20, untilVisible: () => { asked++; return shownP; } });
    x.host.watching.router.chatMoved('chat-1');
    await vi.waitFor(() => expect(tries).toBe(3), { timeout: 10_000 });                 // the quick looks run whatever the window shows
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });                 // asked once, and waits on the answer: nothing more is tried while hidden
    expect(tries).toBe(3);
    show();
    await vi.waitFor(() => expect(tries).toBe(5), { timeout: 10_000 });
    await vi.waitFor(() => expect(x.rc.owns('host-session-1')).toBe(false), { timeout: 10_000 });
  });
  // Destin (questions-4 Q-6): a chat the person ended on one device closes in every window; one that was NOT ended keeps its tab.
  it.each([['complete', 'not-hosted'], ['deleted', 'not-hosted'], ['complete', 'gone'], ['deleted', 'gone']] as const)('a chat that was %s closes the tab (state %s), with no look for it elsewhere', async (ended, why) => {
    let tries = 0;
    const x = await world(async () => { tries++; return { ok: true }; }, {}, async () => ended);
    if (why === 'not-hosted') x.host.watching.router.chatMoved('chat-1'); else (x.proxy as any).set('gone');   // (the state a device that no longer has the chat open reports)
    for (let i = 0; i < 3; i++) await settle();
    expect(x.rc.owns('host-session-1')).toBe(false);
    expect(x.sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(true);
    expect(tries).toBe(0);
  });
  it('a chat that was NOT ended and went away with its device keeps its tab (strip + Continue here), and is not closed', async () => {
    const x = await world(async () => ({ ok: false as const, reason: 'device-offline' }), {}, async () => null);
    x.host.watching.router.chatMoved('chat-1'); for (let i = 0; i < 4; i++) await settle();
    expect(x.rc.owns('host-session-1')).toBe(true);
    expect(x.sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(false);
  });
  it('does not try again for an answer that waiting cannot change (the chat now runs on this device)', async () => {
    let tries = 0;
    const x = await world(async () => { tries++; return { ok: false, reason: 'runs-here' }; });
    x.host.watching.router.chatMoved('chat-1'); await settle();
    expect(tries).toBe(1);
  });
  it('shows no number of the old device after the move: the old entry\'s status is never part of a new entry\'s state', async () => {
    const x = await world(async () => ({ ok: true }));
    x.host.watching.router.pushStatus('chat-1', { contextPercent: 41, gitBranch: 'old-branch', sessionStats: null, usage: null, chatgptUsage: null }); await settle();
    expect(x.rc.stateOf('host-session-1')?.status).toMatchObject({ contextPercent: 41 });
    x.host.watching.router.chatMoved('chat-1'); await settle();
    expect(x.rc.stateOf('host-session-1')).toBeNull();
  });
  it('is shown the chat again when the device running it comes back with the chat as a NEW conversation (the old id is dead)', async () => {
    const order: string[] = [];
    const x = await world(async (version, windowId) => { order.push(`reopen ${version} in ${windowId}`); return { ok: true }; });
    // the device restarted and resumed the chat: it now names a different session id in its fill
    const baseOpen = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-2' } }; };
    x.proxy.ask(); await settle(); await settle();
        expect(order).toEqual(['reopen chat-1 in 7']);
    expect(x.rc.owns('host-session-1')).toBe(false);
  });
  it('a device that restarts and resumes the SAME conversation brings the tab back: the window is shown the chat again through the real watch (which the app reuses while it is live)', async () => {
    const holder: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world(async () => {
      const w = holder.x!;
      // the app's own "show it again": a watch of the same conversation (the client hands back the SAME live watch if the old one is still open)
      const showing = w.rc.show(w.watcher.watching.client.watch(w.host.hex, 'chat-1'), {}); await settle();
      const out = await Promise.race([showing, new Promise<{ ok: false; reason: string }>((r) => setTimeout(() => r({ ok: false, reason: 'never-filled' }), 1500))]);
      return out.ok ? { ok: true as const } : { ok: false as const, reason: out.reason };
    }, { repointSlowTries: 0 });
    holder.x = x;
    // the device restarted: the same conversation now runs under a NEW session id there
    const baseOpen = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-2' } }; };
    x.proxy.ask(); for (let i = 0; i < 8; i++) await settle();
    expect(x.rc.owns('host-session-2')).toBe(true);
    expect(x.rc.owns('host-session-1')).toBe(false);
    expect(x.rc.stateOf('host-session-2')?.state).toBe('live');
  });
  it('the first fill after the device comes back is shown to the window (it is not swallowed as "the first fill"), with no reopen', async () => {
    const order: string[] = [];
    const x = await world(async (version) => { order.push(version); return { ok: true }; });
    x.proxy.ask(); await settle(); await settle();
    expect(order).toEqual([]);
    expect(x.rc.owns('host-session-1')).toBe(true);
    expect(x.sent.some((m) => m.channel === IPC.SESSION_REFILL)).toBe(true);
  });
  it('a send that was never confirmed stays in doubt on the re-opened chat (the new watch is told; nothing is resent)', async () => {
    const holder: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world(async () => {
      const w = holder.x!;
      w.host.chat.hosted.set('chat-1', 'claim-2');   // the chat now runs on the device the re-point opens it on
      const base = w.host.chat.open.bind(w.host.chat);
      w.host.chat.open = async (v: string) => { const o = await base(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-2' } }; };
      w.proxy.close();   // (this test's one host device stands in for both; the client reuses a live proxy of the same chat, so end the old one first)
      await settle();   // (the real reopen is asynchronous too: the old watch's "not hosted" frame must be fully handled before the new watch starts)
      const showing = w.rc.show(w.watcher.watching.client.watch(w.host.hex, 'chat-1'), {}); await settle(); await showing;
      return { ok: true };
    });
    holder.x = x;
    x.host.chat.onCall = () => new Promise(() => undefined);   // the old device never answers the typed line
    const typed = x.rc.control('host-session-1', { kind: 'send-text', text: 'hello', sendId: 's-doubt' } as never);
    await x.clock.advance(14_100);   // a send also waits for the chat to be started (proxy.ts)
    expect(await typed).toMatchObject({ status: 'unknown' });
    const callsBefore = x.host.chat.calls.length;
    x.host.watching.router.chatMoved('chat-1'); for (let i = 0; i < 6; i++) await settle();
    expect(x.rc.owns('host-session-1')).toBe(false);
    expect(x.rc.owns('host-session-2')).toBe(true);
    const told = x.sent.filter((m) => m.channel === IPC.SESSION_WATCH_STATE).map((m) => m.args[0] as any).filter((e) => e.inDoubt);
    expect(told).toEqual([expect.objectContaining({ sessionId: 'host-session-2', inDoubt: ['s-doubt'] })]);
    expect(x.host.chat.calls.length).toBe(callsBefore);   // never resent by itself
  });
  it('a send still waiting for its answer when the chat moves is shown in doubt on the re-opened chat, never as "not sent"', async () => {
    const holder: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world(async () => {
      const w = holder.x!;
      w.host.chat.hosted.set('chat-1', 'claim-2');
      const base = w.host.chat.open.bind(w.host.chat);
      w.host.chat.open = async (v: string) => { const o = await base(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-2' } }; };
      w.proxy.close();   // (one host device stands in for both and the client reuses a live proxy of the same chat, so end the old one first, as the other test does)
      await settle();
      const showing = w.rc.show(w.watcher.watching.client.watch(w.host.hex, 'chat-1'), {}); await settle(); await showing;
      return { ok: true };
    });
    holder.x = x;
    x.host.chat.onCall = () => new Promise(() => undefined);   // the old device took the line but never answered before it went
    const typed = x.rc.control('host-session-1', { kind: 'send-text', text: 'hello', sendId: 's-pending' } as never);
    await settle();   // the line is on the link, unanswered
    x.host.watching.router.chatMoved('chat-1'); for (let i = 0; i < 6; i++) await settle();
    // not "rejected": a rejected line puts the words back as unsent and a resend would deliver it twice
    expect(await typed).toMatchObject({ status: 'unknown' });
    const told = x.sent.filter((m) => m.channel === IPC.SESSION_WATCH_STATE).map((m) => m.args[0] as any).filter((e) => e.inDoubt);
    expect(told).toEqual([expect.objectContaining({ sessionId: 'host-session-2', inDoubt: ['s-pending'] })]);
  });
  it('a re-point that gives up is logged and the view says it is not connected, even when the trigger was a refill under a new id', async () => {
    const x = await world(async () => ({ ok: false, reason: 'device-offline' }));
    const base = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { const o = await base(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-2' } }; };
    x.proxy.ask(); await settle(); await settle();
    expect(x.rc.owns('host-session-1')).toBe(true);
    expect(x.rc.stateOf('host-session-1')?.state).toBe('not-hosted');
    expect(x.logs.some((l) => l.includes('gave up'))).toBe(true);
  });
});
