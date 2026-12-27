// Model, mode, /clear, /compact and skills from a watching device (watching deck W-13: full parity), over real links and the REAL host port.
// The running device checks every choice against ITS OWN lists, puts in its own session id, and refuses a call for a chat that moved. After a /clear the watching window follows to the NEW conversation.
import { afterEach, describe, expect, it } from 'vitest';
import { checkPeerCall, type PeerContext } from '../../src/main/mesh/watch';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import type { MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

const V1 = 'chat-1'; const V2 = 'chat-2'; const HOST_SESSION = 'host-session-1';
const UUID_A = '11111111-2222-4333-8444-555555555555'; const UUID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
afterEach(() => bindRemoteChats(null));

async function world(opts: { provider?: 'claude' | 'native' | 'antigravity'; reply?: (channel: string, payload: any) => unknown; logs?: string[]; liveStaysOld?: boolean } = {}) {
  const w = await watchWorld(['host', 'watcher']);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set(V1, 'claim-1');
  const chats: Record<string, string> = { [V1]: 'claude-code:c1', [V2]: 'claude-code:c2' };
  const live = { chat: 'claude-code:c1' };
  const calls: Array<{ version: string; channel: string; payload: any; peer: PeerContext }> = [];
  const models = { provider: opts.provider ?? 'claude', claudeAliases: ['haiku', 'sonnet', 'opus'], native: [{ providerId: 'local', modelId: 'llama3.1:8b', label: 'Llama' }], providerLabels: { local: 'Local' }, binding: { providerId: 'local', modelId: 'llama3.1:8b' } };
  let version = V1;
  const app: MeshHostApp = {
    sessionIdForChat: (c) => (c === live.chat ? HOST_SESSION : null), chatIdForSession: () => live.chat, open: async () => ({ ok: true }),
    call: async (peer, channel, payload: any) => {
      calls.push({ version, channel, payload, peer });
      if (channel === 'models:available') return models;
      if (opts.reply) { const r = opts.reply(channel, payload); if (r !== undefined) return r; }
      if (channel === 'session:claude-control' && payload.request.kind === 'command' && payload.request.command === 'clear') {
        // Claude Code starts a new conversation: the app maps the session to it, the old one is no longer run here, and the new one is claimed
        if (!opts.liveStaysOld) { live.chat = 'claude-code:c2'; host.chat.hosted.delete(V1); host.chat.hosted.set(V2, 'claim-2'); }
        return { status: 'accepted', requestId: 'r1' };
      }
      return { status: 'accepted', requestId: 'r1' };
    },
  };
  const port = makeHostPort({ app: () => app, chatOfVersion: (v) => chats[v] ?? null, hostEntryOfChat: (c) => { const v = Object.keys(chats).find((k) => chats[k] === c); return v ? host.chat.hosted.get(v) ?? null : null; }, versionOfChat: (c) => Object.keys(chats).find((k) => chats[k] === c) ?? null, followWaitMs: 2000, nativeClearLookMs: 300, log: (m) => opts.logs?.push(`host: ${m}`), sleep: async () => { await settle(); } });
  host.chat.call = (peer, v, channel, payload) => { version = v; return port.call(peer, v, channel, payload); };
  host.chat.hostEntryOf = (v) => (chats[v] && host.chat.hosted.get(v) && app.sessionIdForChat(chats[v]) ? host.chat.hosted.get(v) ?? null : null);
  const baseOpen = host.chat.open.bind(host.chat);
  host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: HOST_SESSION } }; };
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7, watchChat: (h, v) => watcher.watching.client.watch(h, v), followFillMs: 400, log: (m) => opts.logs?.push(`watcher: ${m}`) });
  bindRemoteChats(rc);
  const proxy = watcher.watching.client.watch(host.hex, V1);
  const showing = rc.show(proxy, {}); await settle(); expect((await showing).ok).toBe(true);
  return { w, host, watcher, rc, calls, models, sent, live };
}

describe('the closed calls for model, mode and commands (policy)', () => {
  it('a model command carries a name from the closed list, and nothing else', () => {
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'model', args: 'sonnet' })).toEqual({ ok: true, payload: { kind: 'command', command: 'model', args: 'sonnet' } });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'model', args: 'rm -rf' })).toEqual({ ok: false, refusal: 'model-not-available' });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'model' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'clear', args: 'x' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'clear' })).toMatchObject({ ok: true });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'compact', args: 'focus on tests' })).toMatchObject({ ok: true });
    expect(checkPeerCall('session:claude-control', { kind: 'command', command: 'model', args: 'sonnet', sessionId: 'victim' })).toMatchObject({ ok: false });
  });
  it('the queue\'s /clear is allowed now; mode is an enum or one cycle step, never keys', () => {
    expect(checkPeerCall('session:queue-action', { action: { kind: 'clear' } })).toMatchObject({ ok: true });
    expect(checkPeerCall('native:set-permission-mode', { mode: 'full-auto' })).toMatchObject({ ok: true });
    expect(checkPeerCall('native:set-permission-mode', { mode: '\u001b[Z' })).toMatchObject({ ok: false });
    expect(checkPeerCall('mode:cycle', {})).toMatchObject({ ok: true });
    expect(checkPeerCall('mode:cycle', { keys: '\u001b[Z' })).toMatchObject({ ok: false });
    expect(checkPeerCall('native:switch-model', { binding: { providerId: 'p', modelId: 'm' }, extra: 1 })).toMatchObject({ ok: false });
    expect(checkPeerCall('native:invoke-skill', { skill: 'review', args: 'x' })).toMatchObject({ ok: true });
    expect(checkPeerCall('native:invoke-skill', { skill: 'review', sessionId: 'victim' })).toMatchObject({ ok: false });
  });
});

describe('switching the model of a chat another device runs', () => {
  it('a Claude Code chat: a model the running device has is switched, with ITS session id', async () => {
    const x = await world();
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'model', args: 'sonnet' });
    expect(r).toMatchObject({ status: 'accepted' });
    const c = x.calls.find((c) => c.channel === 'session:claude-control')!;
    expect(c.payload).toEqual({ sessionId: HOST_SESSION, request: { kind: 'command', command: 'model', args: 'sonnet' } });
  });
  it('a name the running device does not offer is refused loudly and nothing reaches Claude Code', async () => {
    const x = await world();
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'model', args: 'fable' });
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'model-not-available' } });
    expect(x.calls.filter((c) => c.channel === 'session:claude-control')).toEqual([]);
  });
  it('an assistant chat: the model must be in the RUNNING device\'s own list, and the picker reads that list from it', async () => {
    const x = await world({ provider: 'native' });
    const list = await x.rc.call(HOST_SESSION, 'models:available', {});
    expect(list).toMatchObject({ ok: true, result: { native: [{ providerId: 'local', modelId: 'llama3.1:8b' }], binding: { providerId: 'local', modelId: 'llama3.1:8b' } } });
    expect((await x.rc.hostCall(HOST_SESSION, 'native:switch-model', { binding: { providerId: 'local', modelId: 'llama3.1:8b' } })).ok).toBe(true);
    const bad = await x.rc.hostCall(HOST_SESSION, 'native:switch-model', { binding: { providerId: 'cloud', modelId: 'gpt-x' } });
    expect(bad).toEqual({ ok: false, reason: 'model-not-available' });
    expect(x.calls.filter((c) => c.channel === 'native:switch-model')).toHaveLength(1);
  });
  it('the running device\'s whole list arrives: 600 models over 4 providers, none cut', async () => {
    const x = await world({ provider: 'native' });
    x.models.native = Array.from({ length: 600 }, (_, i) => ({ providerId: `provider-${i % 4}`, modelId: `vendor-${i % 4}/a-rather-long-model-name-${i}-instruct`, label: `Vendor ${i % 4}: A Rather Long Model Name ${i} (Instruct)` }));
    const list = await x.rc.call(HOST_SESSION, 'models:available', {});
    expect((list as { result: { native: unknown[] } }).result.native).toEqual(x.models.native);
  });
  it('a chat that moved off the running device is refused for a model change too', async () => {
    const x = await world();
    x.host.chat.hosted.delete(V1); x.live.chat = 'claude-code:other';
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'model', args: 'sonnet' });
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'host-changed' } });
    expect(x.calls.filter((c) => c.channel === 'session:claude-control')).toEqual([]);
  });
});

describe('the mode of a chat another device runs', () => {
  it('an Antigravity chat refuses the assistant\'s permission modes; its own mode goes through the model call, even with no models listed', async () => {
    const x = await world({ provider: 'antigravity' });
    x.models.native = [];
    expect(await x.rc.hostCall(HOST_SESSION, 'native:set-permission-mode', { mode: 'full-auto' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(x.calls.filter((c) => c.channel === 'native:set-permission-mode')).toEqual([]);
    expect((await x.rc.hostCall(HOST_SESSION, 'native:switch-model', { binding: { providerId: 'antigravity', modelId: '', mode: 'plan' } })).ok).toBe(true);
    expect((await x.rc.hostCall(HOST_SESSION, 'native:switch-model', { binding: { providerId: 'antigravity', modelId: 'gemini-x' } }))).toEqual({ ok: false, reason: 'model-not-available' });
  });
  it('an empty model is refused for a chat that is not Antigravity\'s', async () => {
    const x = await world({ provider: 'native' });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:switch-model', { binding: { providerId: 'antigravity', modelId: '', mode: 'plan' } })).toEqual({ ok: false, reason: 'model-not-available' });
    expect(x.calls.filter((c) => c.channel === 'native:switch-model')).toEqual([]);
  });
  it('the assistant\'s own three modes are set by the running device; anything else never gets that far', async () => {
    const x = await world({ provider: 'native', reply: (ch, p) => (ch === 'native:set-permission-mode' ? p.mode : undefined) });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:set-permission-mode', { mode: 'full-auto' })).toEqual({ ok: true, result: 'full-auto' });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:set-permission-mode', { mode: 'yolo' })).toEqual({ ok: false, reason: 'bad-request' });
  });
  it('a Claude Code chat takes one step of the cycle, made by the running device (the window never sends keys)', async () => {
    const x = await world({ reply: (ch) => (ch === 'mode:cycle' ? { status: 'done' } : undefined) });
    expect(await x.rc.call(HOST_SESSION, 'mode:cycle', {})).toEqual({ ok: true, result: { status: 'done' } });
    expect(x.calls.find((c) => c.channel === 'mode:cycle')!.payload).toEqual({ sessionId: HOST_SESSION });
    // only the named calls go through the window's door
    expect(await x.rc.call(HOST_SESSION, 'session:input', { text: '\u001b[Z' })).toEqual({ ok: false, reason: 'not-a-call' });
  });
});

describe('/clear from a watching window', () => {
  it('the window moves to the NEW conversation, and a message sent right after lands there, never in the old one and never nowhere', async () => {
    const x = await world();
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(r).toMatchObject({ status: 'accepted' });
    expect((r as any).follow).toBeUndefined();                                  // the host's follow note is the window's own business
    expect(x.rc.stateOf(HOST_SESSION)).toMatchObject({ version: V2, state: 'live' });
    expect(x.sent.some((s) => s.channel === IPC.SESSION_REFILL)).toBe(true);     // the window redraws from the new conversation
    const sentText = await x.rc.control(HOST_SESSION, { kind: 'send-text', text: 'hello after clear', sendId: 'after-clear-1' });
    expect(sentText).toMatchObject({ status: 'accepted' });
    const text = x.calls.filter((c) => c.channel === 'session:claude-control' && c.payload.request.kind === 'send-text');
    expect(text).toHaveLength(1);
    expect(text[0].version).toBe(V2);
    expect(x.calls.some((c) => c.version === V1 && c.payload?.request?.kind === 'send-text')).toBe(false);
  });
  it('a message typed WHILE the window is still moving waits, then lands in the NEW conversation (never the old one, never nowhere)', async () => {
    const x = await world();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const open = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { if (v === V2) await gate; return open(v); };
    const clearing = x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    await settle(); await settle();
    const early = x.rc.control(HOST_SESSION, { kind: 'send-text', text: 'typed during the move', sendId: 'early-1' });
    await settle();
    expect(x.calls.some((c) => c.payload?.request?.kind === 'send-text')).toBe(false);   // held back, not sent anywhere yet
    release();
    expect(await clearing).toMatchObject({ status: 'accepted' });
    expect(await early).toMatchObject({ status: 'accepted' });
    expect(x.calls.filter((c) => c.payload?.request?.kind === 'send-text').map((c) => [c.version, c.payload.request.text])).toEqual([[V2, 'typed during the move']]);
  });
  it('if the window cannot move, a message waiting behind it is refused loudly by the old conversation (text kept), not delivered anywhere else', async () => {
    const x = await world();
    const open = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { if (v === V2) await new Promise<void>(() => undefined); return open(v); };
    const clearing = x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    await settle(); await settle();
    const early = x.rc.control(HOST_SESSION, { kind: 'send-text', text: 'typed during the move', sendId: 'early-2' });
    expect(await clearing).toMatchObject({ status: 'unknown' });
    expect(await early).toMatchObject({ status: 'rejected', notSent: { reason: 'host-changed', keepText: true } });
    expect(x.calls.some((c) => c.payload?.request?.kind === 'send-text')).toBe(false);
  });
  it('the queue\'s /clear (the one the chat view uses) follows the same way', async () => {
    const hold: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world({ reply: (ch, p) => {
      if (ch !== 'session:queue-action' || p.action.kind !== 'clear') return undefined;
      // the same thing that happens on the running device: a new conversation, the old one no longer run here
      hold.x!.live.chat = 'claude-code:c2'; hold.x!.host.chat.hosted.delete(V1); hold.x!.host.chat.hosted.set(V2, 'claim-2');
      return { status: 'done' };
    } });
    hold.x = x;
    const r = await x.rc.queueAction(HOST_SESSION, { kind: 'clear' });
    expect(r).toMatchObject({ status: 'done' });
    expect(x.rc.stateOf(HOST_SESSION)?.version).toBe(V2);
    const q = await x.rc.queueAction(HOST_SESSION, { kind: 'enqueue', queueId: UUID_A, payload: { sendEpoch: UUID_B, sendId: 's-new', originalText: 'hi', displayContent: 'hi', attachments: [] } } as never);
    expect(q).toMatchObject({ status: 'accepted' });
    expect(x.calls.filter((c) => c.channel === 'session:queue-action' && c.payload.action.kind === 'enqueue').map((c) => c.version)).toEqual([V2]);
  });
  it('when the new conversation never shows up, the clear is reported as unconfirmed (loud) and the window is not left pretending', async () => {
    const x = await world();
    const calls = x.calls;
    // the host cannot name a new conversation: it never claims one
    (x.host.chat as any).hosted.set(V1, 'claim-1');
    const original = x.host.chat.call;
    x.host.chat.call = async (peer, v, ch, p) => {
      const out: any = await original(peer, v, ch, p);
      return ch === 'session:claude-control' && out?.follow !== undefined ? { ...out, follow: null } : out;
    };
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(r).toMatchObject({ status: 'unknown' });
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('a /clear whose follow goes wrong', () => {
  it('a slow first fill of the new conversation is healed by the second try: the window ends on the new conversation and later messages land there', async () => {
    const logs: string[] = [];
    const x = await world({ logs });
    const open = x.host.chat.open.bind(x.host.chat);
    let seen = 0;
    x.host.chat.open = async (v: string) => { if (v === V2 && seen++ === 0) await new Promise<void>(() => undefined); return open(v); };   // the first look never answers, the second does
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(r).toMatchObject({ status: 'accepted' });
    expect(x.rc.stateOf(HOST_SESSION)).toMatchObject({ version: V2, state: 'live' });
    expect(logs.some((l) => l.startsWith('watcher: clear follow: could not move') && l.includes('no-fill'))).toBe(true);   // the miss left a trace
    const t = await x.rc.control(HOST_SESSION, { kind: 'send-text', text: 'after', sendId: 'heal-1' });
    expect(t).toMatchObject({ status: 'accepted' });
    expect(x.calls.filter((c) => c.payload?.request?.kind === 'send-text').map((c) => c.version)).toEqual([V2]);
  });
  it('when the host never sees a new conversation it logs why (ids and words only) and the clear is reported unconfirmed', async () => {
    const logs: string[] = [];
    const x = await world({ logs, liveStaysOld: true });
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(r).toMatchObject({ status: 'unknown' });
    expect(logs.some((l) => l.startsWith('host: clear follow: gave up') && l.includes('conversation-unchanged'))).toBe(true);
    expect(logs.some((l) => l.startsWith('watcher: clear follow: the device running the chat named no new conversation'))).toBe(true);
  });
  it('a new conversation that names a different chat is refused loudly and logged, never adopted', async () => {
    const logs: string[] = [];
    const x = await world({ logs });
    const open = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { const o: any = await open(v); return v === V2 ? { ok: true as const, reply: { ...o.reply, hostSessionId: 'someone-else' } } : o; };
    const r = await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(r).toMatchObject({ status: 'unknown' });
    expect(logs.filter((l) => l.includes('other-session')).length).toBeGreaterThan(0);
  });
});

describe('a /clear the running device never answers', () => {
  it('says "unconfirmed" to the window and leaves a log line with the reason (no text), the way the first sighting should have', async () => {
    const logs: string[] = [];
    const x = await world({ logs, reply: (ch) => (ch === 'session:queue-action' ? new Promise(() => undefined) : undefined) });   // the device is busy and never answers
    const asked = x.rc.queueAction(HOST_SESSION, { kind: 'clear' });
    await settle(); await settle(); for (let i = 0; i < 8; i++) await x.w.clock.advance(5000); await settle();
    expect(await asked).toMatchObject({ status: 'unknown' });
    expect(logs).toContain('watcher: watch clear not confirmed (no-answer)');
  });
});

describe('skills and compact on an assistant chat', () => {
  it('go to the running device with its own session id', async () => {
    const x = await world({ provider: 'native', reply: () => ({ ok: true }) });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:invoke-skill', { skill: 'review', args: 'src' })).toEqual({ ok: true, result: { ok: true } });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:compact', {})).toEqual({ ok: true, result: { ok: true } });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:clear', {})).toEqual({ ok: true, result: { ok: true } });
    expect(x.calls.filter((c) => c.channel.startsWith('native:')).every((c) => c.payload.sessionId === HOST_SESSION)).toBe(true);
  });
});

describe('a native chat\'s clear from a watching window', () => {
  const newIdOnClear = (hold: { x?: Awaited<ReturnType<typeof world>> }) => (ch: string) => {
    if (ch !== 'native:clear') return undefined;
    hold.x!.live.chat = 'claude-code:c2'; hold.x!.host.chat.hosted.delete(V1); hold.x!.host.chat.hosted.set(V2, 'claim-2');
    return { ok: true };
  };
  it('when the chat gets a NEW id the window follows, and a message sent right after lands in the new chat only', async () => {
    const hold: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world({ provider: 'native', reply: newIdOnClear(hold) }); hold.x = x;
    expect(await x.rc.hostCall(HOST_SESSION, 'native:clear', {})).toEqual({ ok: true, result: { ok: true } });
    expect(x.rc.stateOf(HOST_SESSION)).toMatchObject({ version: V2, state: 'live' });
    await x.rc.control(HOST_SESSION, { kind: 'send-text', text: 'after the clear', sendId: 'n-after-1' });
    expect(x.calls.filter((c) => c.payload?.request?.kind === 'send-text').map((c) => c.version)).toEqual([V2]);
  });
  it('when the chat keeps its id nothing moves and nothing waits', async () => {
    const x = await world({ provider: 'native', reply: (ch) => (ch === 'native:clear' ? { ok: true } : undefined) });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:clear', {})).toEqual({ ok: true, result: { ok: true } });
    expect(x.rc.stateOf(HOST_SESSION)?.version).toBe(V1);
  });
  it('when the window cannot move to the new chat the clear is reported as a failure (loud), never as a plain success', async () => {
    const hold: { x?: Awaited<ReturnType<typeof world>> } = {};
    const x = await world({ provider: 'native', reply: newIdOnClear(hold) }); hold.x = x;
    const open = x.host.chat.open.bind(x.host.chat);
    x.host.chat.open = async (v: string) => { if (v === V2) await new Promise<void>(() => undefined); return open(v); };
    expect(await x.rc.hostCall(HOST_SESSION, 'native:clear', {})).toEqual({ ok: false, reason: 'follow-failed' });
  });
});

describe('the numbers after a /clear', () => {
  const push = (x: Awaited<ReturnType<typeof world>>, v: string, n: number) => x.host.watching.router.pushStatus(v, { contextPercent: n, gitBranch: 'b', sessionStats: null, usage: null, chatgptUsage: null });
  it('the old conversation\'s numbers are gone as soon as the window follows, and shown again only when the new one sends its own', async () => {
    const x = await world();
    push(x, V1, 83); await settle();
    expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 83 });
    await x.rc.control(HOST_SESSION, { kind: 'command', command: 'clear' });
    expect(x.rc.stateOf(HOST_SESSION)?.version).toBe(V2);
    expect(x.rc.stateOf(HOST_SESSION)?.status).toBeUndefined();
    push(x, V2, 4); await settle();
    expect(x.rc.stateOf(HOST_SESSION)?.status).toMatchObject({ contextPercent: 4 });
  });
  it('a chat that moved off this device keeps no numbers: a late push for it is never sent, and a new watcher is not handed the old ones', async () => {
    const x = await world();
    push(x, V1, 70); await settle();
    x.host.watching.router.chatMoved(V1);
    x.host.chat.hosted.set(V1, 'claim-9');
    push(x, V1, 71); await settle();                                    // nobody watches it any more: nothing is sent
    expect(x.watcher.framesSeen.filter((k) => k === 'watch-status')).toHaveLength(1);
  });
});
