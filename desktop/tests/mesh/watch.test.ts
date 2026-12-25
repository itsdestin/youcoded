// Watching a chat hosted on another device (design 5.5, 2.1, walk-through "watcher drives a reply"), over real Links and the in-memory relay.
import { describe, expect, it, vi } from 'vitest';
// WHY a longer test budget: these tests pair and fill over real timers; on a starved machine (load average 400, 2026-12-09) the default 30 s ran out although each passes alone in seconds. A wall-clock budget, not a hang.
vi.setConfig({ testTimeout: 120_000 });
import { enc, GROUP_WATCH, K, WATCH_PROTO, parseBody, type ProxyState } from '../../src/main/mesh/watch';
import { settle, watchWorld } from './watch-world';
import { typedAnswerWaitMs } from '../../src/main/mesh/watch/times';

const V = 'chat-1';
const ALLOW = { decision: { behavior: 'allow' } }; const DENY = { decision: { behavior: 'deny' } };   // the app's own permission answers (ToolCard)
async function setup(names = ['host', 'watcher', 'other']) {
  const w = await watchWorld(names);
  w.devs.host.chat.hosted.set(V, 'claim-1');
  return w;
}
const watch = async (w: Awaited<ReturnType<typeof setup>>, who = 'watcher') => {
  const p = w.devs[who].watching.client.watch(w.devs.host.hex, V);
  await settle();
  return p;
};

describe('router and proxy: filling and live events', () => {
  it('a watcher is filled with the host snapshot, then gets every live event in order, in the shapes the renderer applies', async () => {
    const w = await setup();
    w.devs.host.chat.history.push('old line');
    const p = await watch(w);
    expect(p.state).toBe('live');
    const reply = await p.open();
    expect(reply).toMatchObject({ ok: true, headSeq: 0, history: ['old line'] });
    const pushes: unknown[] = [];
    p.subscribe({ onPush: (x) => pushes.push(x) });
    for (const word of ['Hel', 'lo', ' there']) w.devs.host.chat.emit(V, 'transcript:event', { type: 'assistant-text-delta', text: word });
    await settle();
    expect(pushes).toEqual(['Hel', 'lo', ' there'].map((text) => ({ type: 'transcript:event', payload: { type: 'assistant-text-delta', text } })));
  });

  it('a member that did not ask to watch gets no event (no frame of that kind reaches it); nor does the host see its own', async () => {
    const w = await setup();
    await watch(w);
    w.devs.host.chat.emit(V, 'transcript:event', { secret: 'plans' });
    await settle();
    expect(w.devs.other.framesSeen.filter((k) => k === K.live)).toEqual([]);
    expect(w.devs.watcher.framesSeen).toContain(K.live);
    // and the relay never stored it (live lane), nothing readable passed through stored bytes
    expect(w.hub.stored.some((b) => b.includes(Buffer.from('plans')))).toBe(false);
  });

  it('a device outside the set cannot be heard: a stranger with another key is dropped by the link, never reaching the router', async () => {
    const w = await setup(['host', 'watcher']);
    const { generateIdentity } = await import('../../src/main/mesh/crypto/identity');
    const { Link } = await import('../../src/main/mesh/link');
    const { tmp } = await import('./helpers');
    const stranger = generateIdentity();
    const link = new Link({ identity: stranger, setId: w.setId, carrier: w.hub.carrier('stranger'), meshDir: tmp('stranger-'), secrets: () => new Map([[1, w.secret]]), signKeyFor: () => undefined, counter: { get: () => 0, set: async () => {} }, onFrame: () => {} });
    await link.start([]);
    link.sendLive({ group: GROUP_WATCH, kind: K.ask, body: enc({ version: V, proto: WATCH_PROTO, appVersion: 'x' }), to: w.ids.host.deviceId });
    await settle();
    expect(w.devs.host.watching.router.watchersOf(V)).toEqual([]);
    expect(w.devs.host.chat.openCalls).toBe(0);
  });

  it('a removed member that still has a verifying key is refused by the router and never joins', async () => {
    const w = await setup();
    w.devs.host.members.delete(w.devs.watcher.hex);
    const p = await watch(w);
    expect(w.devs.host.chat.openCalls).toBe(0);
    expect(p.state).not.toBe('live');
  });

  it('a gap in event numbers makes the watcher ask for a fresh snapshot instead of guessing', async () => {
    const w = await setup();
    const p = await watch(w);
    let fills = 0;
    p.subscribe({ onOpen: () => fills++ });
    w.devs.host.chat.emit(V, 't', { a: 1 });
    await settle();
    // lose one event on the way: the host numbers it, the watcher never sees it
    w.devs.host.chat.seq.set(V, (w.devs.host.chat.seq.get(V) ?? 0) + 1);
    w.devs.host.chat.emit(V, 't', { a: 3 });
    await settle();
    expect(fills).toBe(1);
    expect(w.devs.host.chat.openCalls).toBe(2);
  });

  it('a snapshot bigger than one frame arrives whole', async () => {
    const w = await setup();
    w.devs.host.chat.history.push('x'.repeat(600_000));
    const p = await watch(w);
    expect(((await p.open()) as unknown as { history: string[] }).history[0].length).toBe(600_000);
  });

  it('events from a device that is not the chat host are ignored by the watcher', async () => {
    const w = await setup();
    const p = await watch(w);
    const pushes: unknown[] = [];
    p.subscribe({ onPush: (x) => pushes.push(x) });
    // "other" (a member) tries to speak for the chat
    w.devs.other.link.sendLive({ group: GROUP_WATCH, kind: K.live, body: enc({ version: V, hostEntry: 'claim-1', n: 1, type: 't', json: '{"forged":true}' }), to: w.ids.watcher.deviceId });
    await settle();
    expect(pushes).toEqual([]);
  });

  it('a superseded host entry is ignored', async () => {
    const w = await setup();
    const p = await watch(w);
    const pushes: unknown[] = [];
    p.subscribe({ onPush: (x) => pushes.push(x) });
    w.devs.host.chat.hosted.set(V, 'claim-2');            // the host entry changed under the watcher
    w.devs.host.chat.emit(V, 't', { a: 1 });
    await settle();
    expect(pushes).toEqual([]);
  });

  it('when the chat moves, the router tells its watchers and the proxy says not-hosted', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.host.chat.hosted.delete(V);
    w.devs.host.watching.router.chatMoved(V);
    await settle();
    expect(p.state).toBe('not-hosted');
    expect(w.devs.host.watching.router.watchersOf(V)).toEqual([]);
  });
});

describe('typing and permission answers from a watcher', () => {
  it('a watcher drives a full reply: types, the host takes it, streams the reply word by word, asks permission, the watcher answers, the reply ends', async () => {
    const w = await setup();
    const host = w.devs.host.chat;
    const p = await watch(w);
    const seen: Array<{ type: string; payload: any }> = [];
    p.subscribe({ onPush: (x) => seen.push(x as never) });
    host.onCall = async (c) => {
      const pl = c.payload as { kind?: string; text?: string; decision?: string };
      if (c.channel === 'session:claude-control' && pl.kind === 'send-text') {
        host.emit(V, 'transcript:event', { type: 'user-message', text: pl.text });
        setTimeout(() => { host.emit(V, 'transcript:event', { type: 'assistant-text-delta', text: 'Sure' }); host.emit(V, 'permission:request', { requestId: 'native-' + 'a'.repeat(32), tool: 'Bash', command: 'ls' }); }, 0);
      } else if (c.channel === 'permission:respond') {
        setTimeout(() => { host.emit(V, 'transcript:event', { type: 'assistant-text-delta', text: ' done' }); host.emit(V, 'transcript:event', { type: 'turn-end' }); }, 0);
      }
      return { accepted: true };
    };
    const sent = await p.sendText('list files', 'send-1');
    expect(sent.state).toBe('sent');
    await settle();
    const ask = seen.find((s) => s.type === 'permission:request');
    expect(ask).toBeTruthy();
    expect((await p.answerPermission(ask!.payload.requestId, ALLOW)).state).toBe('sent');
    await settle();
    expect(seen.map((s) => s.payload.type ?? s.type)).toEqual(['user-message', 'assistant-text-delta', 'permission:request', 'assistant-text-delta', 'turn-end']);
    // the host saw exactly the peer's calls, as the peer, with the closed-schema payloads, and noted who did it
    expect(host.calls.map((c) => [c.peer.name, c.channel])).toEqual([['watcher', 'session:claude-control'], ['watcher', 'permission:respond']]);
    expect(host.calls[0].peer.audienceId).toBeLessThan(-999_999_999);
    expect(host.notes).toEqual(['watcher:session:claude-control', 'watcher:permission:respond']);
  });

  it('the first permission answer wins; the second device is told it is settled', async () => {
    const w = await setup();
    const a = await watch(w, 'watcher'); const b = await watch(w, 'other');
    const id = 'native-' + 'b'.repeat(32);
    expect((await a.answerPermission(id, ALLOW)).state).toBe('sent');
    const second = await b.answerPermission(id, DENY);
    expect(second).toMatchObject({ state: 'not-sent', reason: 'settled' });
    expect(w.devs.host.chat.calls.length).toBe(1);
  });

  it.each([
    ['raw terminal input', 'session:input', { sessionId: V, data: '!rm -rf\r' }, 'not-for-peers'],
    ['a model that is not on the closed list (a model change is allowed, but only to a model the running device offers)', 'session:claude-control', { kind: 'command', command: 'model', args: 'x' }, 'model-not-available'],
    ['session create', 'session:create', { cwd: '/' }, 'not-for-peers'],
    ['a settings write', 'settings:set', { k: 1 }, 'not-for-peers'],
    ['control characters in typed text', 'session:claude-control', { kind: 'send-text', text: 'a\u001b[Z', sendId: 's1' }, 'control-characters'],
    ['an extra field on a send', 'session:claude-control', { kind: 'send-text', text: 'hi', sendId: 's1', skipPermissions: true }, 'update-needed'],
    ['a string where the app\'s answer object belongs', 'permission:respond', { requestId: 'native-' + 'c'.repeat(32), decision: 'allow-always' }, 'bad-request'],
    ['a permission answer with an extra top-level field', 'permission:respond', { requestId: 'native-' + 'c'.repeat(32), decision: DENY, projectWide: true }, 'update-needed'],
    ['an answer with a field that is not one of the app\'s', 'permission:respond', { requestId: 'native-' + 'c'.repeat(32), decision: { ...ALLOW, skipPermissions: true } }, 'update-needed'],
    ['an answer whose behavior is not allow or deny', 'permission:respond', { requestId: 'native-' + 'c'.repeat(32), decision: { decision: { behavior: 'bypass' } } }, 'bad-request'],
    ['a short request id', 'permission:respond', { requestId: '12', decision: DENY }, 'bad-request'],
  ])('refused at the host, called directly as a peer: %s', async (_n, channel, payload, refusal) => {
    const w = await setup();
    const p = await watch(w);
    // reach the host's door directly, as a modified watcher would, bypassing the proxy's own helpers
    const r = await (p as unknown as { '#call'?: never } & { sendRaw?: never }) && await rawCall(w, p, channel, payload);
    expect(r).toMatchObject({ state: 'not-sent', reason: refusal });
    expect(w.devs.host.chat.calls).toEqual([]);
  });

  it('a newline and a tab in typed text are fine', async () => {
    const w = await setup();
    const p = await watch(w);
    expect((await p.sendText('a\n\tb', 's9')).state).toBe('sent');
  });

  it('typing needs no setting anywhere: a watching member types and stops a reply, and the host session gets exactly that', async () => {
    const w = await setup();
    const p = await watch(w);
    expect((await p.sendText('hi', 's1')).state).toBe('sent');
    expect((await p.stopReply()).state).toBe('sent');
    expect(w.devs.host.chat.calls.map((c) => [c.channel, c.payload])).toEqual([['session:claude-control', { kind: 'send-text', text: 'hi', sendId: 's1' }], ['session:claude-control', { kind: 'stop' }]]);
  });

  it('a chat that could not be served at first is asked for again by typing, and the message goes', async () => {
    const w = await setup();
    const chat = w.devs.host.chat; const open = chat.open.bind(chat);
    chat.open = (async () => ({ ok: false as const, gone: true })) as never;
    const p = await watch(w);
    expect(p.state).toBe('gone');
    chat.open = open;
    expect((await p.sendText('hi', 's1')).state).toBe('sent');
    expect(p.state).toBe('live');
  });

  it('"Always allow" from a watching device reaches the host exactly as the app\'s own always-allow answer, and the second answer is settled', async () => {
    const w = await setup();
    const a = await watch(w, 'watcher'); const b = await watch(w, 'other');
    const id = 'native-' + 'd'.repeat(32);
    const always = { decision: { behavior: 'allow' }, updatedPermissions: [{ type: 'native-always-allow' }], grantScope: 'folder' };
    expect((await a.answerPermission(id, always)).state).toBe('sent');
    expect(w.devs.host.chat.calls[0]).toMatchObject({ channel: 'permission:respond', payload: { requestId: id, decision: always } });
    expect(await b.answerPermission(id, ALLOW)).toMatchObject({ state: 'not-sent', reason: 'settled' });
    expect(w.devs.host.chat.calls.length).toBe(1);
  });

  it('a device that is not watching the chat cannot call it', async () => {
    const w = await setup();
    const p = await watch(w);
    await w.devs.other.watching.client.watch(w.devs.host.hex, V).open();   // other joins ...
    w.devs.host.watching.router.dropDevice(w.devs.other.hex);              // ... then is dropped
    // (the call itself, as sent: this device's own view would ask to watch again first, and a member may)
    expect(await rawCall(w, w.devs.other.watching.client.proxy(V)!, 'session:claude-control', { kind: 'send-text', text: 'hi', sendId: 's2' }, 'other')).toMatchObject({ reason: 'not-watching' });
    expect(w.devs.host.chat.calls).toEqual([]);
    expect(p.state).toBe('live');
  });
});

/** Send a call frame exactly as a watcher would, with any channel and payload, and wait for the host's answer. */
async function rawCall(w: Awaited<ReturnType<typeof setup>>, p: import('../../src/main/mesh/watch/proxy').SessionProxy, channel: string, payload: unknown, who = 'watcher') {
  const watcher = w.devs[who];
  const out = new Promise<unknown>((resolve) => {
    const orig = watcher.watching.client.onFrame.bind(watcher.watching.client);
    watcher.watching.client.onFrame = (f) => {
      if (f.header.kind === K.result) { const b = parseBody(K.result, f.body) as { ok: boolean; refusal?: string }; resolve(b.ok ? { state: 'sent' } : { state: 'not-sent', reason: b.refusal }); }
      return orig(f);
    };
  });
  watcher.link.sendLive({ group: GROUP_WATCH, kind: K.call, to: w.ids.host.deviceId, body: enc({ callId: 'raw-' + Math.random().toString(36).slice(2), version: V, hostEntry: p.hostEntry!, bootId: 'boot-host-1', afterBeat: 0, channel, json: JSON.stringify(payload) }) });
  return out;
}

describe('replays, restarts and stale calls', () => {
  it('the same call id twice is refused the second time', async () => {
    const w = await setup();
    const p = await watch(w);
    const send = (id: string) => w.devs.watcher.link.sendLive({ group: GROUP_WATCH, kind: K.call, to: w.ids.host.deviceId, body: enc({ callId: id, version: V, hostEntry: p.hostEntry!, bootId: 'boot-host-1', afterBeat: 0, channel: 'session:claude-control', json: JSON.stringify({ kind: 'stop' }) }) });
    send('dup-1'); await settle(); send('dup-1'); await settle();
    expect(w.devs.host.chat.calls.length).toBe(1);
  });

  it('a call older than the beat window is refused whatever its id', async () => {
    const w = await setup();
    const p = await watch(w);
    await w.clock.advance(10_000);                      // ten beats on the host, none of them named by the call
    const r = await rawCall(w, p, 'session:claude-control', { kind: 'stop' });
    expect(r).toMatchObject({ reason: 'stale' });
    expect(w.devs.host.chat.calls).toEqual([]);
  });

  it('a call recorded before the host restarted is refused after it (different boot)', async () => {
    const w = await setup();
    const p = await watch(w);
    // the host process restarts: same device, new router with a new boot id
    const h = w.devs.host;
    const { startWatching } = await import('../../src/main/mesh/watch');
    h.watching.stop();
    h.watching = startWatching({ link: h.link, port: h.chat, isMember: () => true, clock: w.clock, bootId: 'boot-host-2', appVersion: '1', beatMs: 1000 });
    h.chat.publishTo = (v, s, pu) => h.watching.router.publish(v, s, pu);
    // the new process knows nobody: the old proxy's call is refused outright
    expect(await rawCall(w, p, 'session:claude-control', { kind: 'stop' })).toMatchObject({ reason: 'not-watching' });
    // the watcher asks again and is registered with the NEW process; a call still carrying the OLD boot id is refused for that reason alone
    p.ask(); await settle();
    expect(await rawCall(w, p, 'session:claude-control', { kind: 'stop' })).toMatchObject({ reason: 'host-restarted' });
    expect(h.chat.calls).toEqual([]);
  });

  it('a call aimed at an older host entry is refused', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.host.chat.hosted.set(V, 'claim-2');
    expect(await p.sendText('hi', 's3')).toMatchObject({ state: 'not-sent', reason: 'host-changed' });
  });
});

// Live run (p15): a computer catching up over a slow link heard the running one seconds late; a message typed then was refused though that computer was there all along.
describe('a slow link to a computer that is there', () => {
  /** Move time in beats until the send answers. */
  const answered = async <T>(w: Awaited<ReturnType<typeof setup>>, p: Promise<T>): Promise<T> => {
    let done = false; void p.finally(() => { done = true; });
    for (let i = 0; i < 90 && !done; i++) { await w.clock.advance(1_000); await settle(); }
    expect(done, 'the send answered').toBe(true);
    return p;
  };
  const sends = (w: Awaited<ReturnType<typeof setup>>) => w.devs.host.chat.calls.filter((c) => c.channel === 'native:send').length;

  // (a computer the relay says is on is never called offline for being slow: the view stays loading)
  it('a view still loading holds the message and sends it once', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.watcher.lag = 12_000;
    await w.clock.advance(10_000); await settle();
    expect(p.state).toBe('connecting');
    const r = await answered(w, p.nativeSend('hello', [], 's1'));
    expect(r).toMatchObject({ state: 'sent' });
    expect(sends(w)).toBe(1);
  });

  it('beats heard several seconds late do not make a message too old to take', async () => {
    const w = await setup();
    const p = await watch(w);
    // (the delay grows a beat at a time, so the view never leaves live)
    for (let lag = 2_000; lag <= 12_000; lag += 2_000) { w.devs.watcher.lag = lag; await w.clock.advance(3_000); await settle(); }
    expect(p.state).toBe('live');
    const r = await answered(w, p.nativeSend('hello', [], 's2'));
    expect(r).toMatchObject({ state: 'sent' });
    expect(sends(w)).toBe(1);
  });

  it('a running computer that restarted and forgot this view is asked again, and takes the message once', async () => {
    const w = await setup();
    const p = await watch(w);
    const h = w.devs.host;
    const { startWatching } = await import('../../src/main/mesh/watch');
    h.watching.stop();
    h.watching = startWatching({ link: h.link, port: h.chat, isMember: () => true, clock: w.clock, bootId: 'boot-host-2', appVersion: '1', beatMs: 1000 });
    const r = await answered(w, p.nativeSend('hello', [], 's3'));
    expect(r).toMatchObject({ state: 'sent' });
    expect(sends(w)).toBe(1);
  });

  /** The view has gone "offline" behind a slow link, and can be let catch up. */
  const behind = async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.watcher.lag = 12_000;
    await w.clock.advance(10_000); await settle();
    expect(p.state).toBe('connecting');
    return { w, p };
  };
  const words = (w: Awaited<ReturnType<typeof setup>>) => w.devs.host.chat.calls.map((c) => (c.payload as { text?: string }).text);
  const restart = async (w: Awaited<ReturnType<typeof setup>>, boot: string) => {
    const h = w.devs.host;
    const { startWatching } = await import('../../src/main/mesh/watch');
    h.watching.stop();
    h.watching = startWatching({ link: h.link, port: h.chat, isMember: () => true, clock: w.clock, bootId: boot, appVersion: '1', beatMs: 1000 });
  };

  it('two messages typed while held arrive once each, in the order typed', async () => {
    const { w, p } = await behind();
    const [a, b] = await answered(w, Promise.all([p.nativeSend('first', [], 'o1'), p.nativeSend('second', [], 'o2')]));
    expect([a.state, b.state]).toEqual(['sent', 'sent']);
    await w.clock.advance(60_000); await settle();
    expect(words(w)).toEqual(['first', 'second']);
  });

  it('the same message pressed twice while held is taken once by the running computer', async () => {
    const { w, p } = await behind();
    const { SendLedger, withSendLedger } = await import('../../src/main/mesh/watch/send-ledger');
    const chat = w.devs.host.chat;
    const taken: unknown[] = [];
    const take = chat.call.bind(chat);
    chat.onCall = () => ({ status: 'sent' });
    const counted = { call: async (...x: Parameters<typeof take>) => { taken.push(x[3]); return take(...x); } };
    chat.call = (withSendLedger(counted as never, () => 'native:c', new SendLedger('')) as unknown as typeof counted).call;
    await answered(w, Promise.all([p.nativeSend('hello', [], 'd1'), p.nativeSend('hello', [], 'd1')]));
    expect(taken).toHaveLength(1);
  });

  it('a reply lost after the running computer took the message is not a reason to send it again', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.host.chat.onCall = () => { w.devs.host.carrier.passFilter = () => 'drop'; return { status: 'sent' }; };
    const r = await answered(w, p.nativeSend('hello', [], 'l1'));
    expect(r).toMatchObject({ state: 'not-sent', reason: 'no-answer' });
    w.devs.host.carrier.passFilter = null;
    await w.clock.advance(60_000); await settle();
    expect(sends(w)).toBe(1);
  });

  it('a running computer restarted between the two tries, and again while the message is held, takes it once', async () => {
    const w = await setup();
    const p = await watch(w);
    await restart(w, 'boot-host-2');
    w.devs.watcher.lag = 3_000;   // the refusal and the fresh look take a while
    const sending = p.nativeSend('hello', [], 'r1');
    await settle(); await w.clock.advance(4_000); await settle();
    expect(sends(w)).toBe(0);
    await restart(w, 'boot-host-3');
    const r = await answered(w, sending);
    await w.clock.advance(60_000); await settle();
    // (one retry only: a computer that forgot the view twice gets the words handed back, never two copies)
    expect([r.state, sends(w)]).toEqual(r.state === 'sent' ? ['sent', 1] : ['not-sent', 0]);
    if (r.state === 'not-sent') expect(r.keepText).toBe(true);
  });

  it('closing the view while a message is held drops it: it never goes', async () => {
    const { w, p } = await behind();
    const sending = p.nativeSend('never mind', [], 'c1');
    await settle(); p.close();
    expect(await answered(w, sending)).toMatchObject({ state: 'not-sent', reason: 'closed' });
    await w.clock.advance(60_000); await settle();
    expect(sends(w)).toBe(0);
  });

  it('a chat that moves away while a message is held does not get it here', async () => {
    const { w, p } = await behind();
    const sending = p.nativeSend('hello', [], 'm1');
    await settle(); w.devs.host.chat.hosted.delete(V);
    expect(await answered(w, sending)).toMatchObject({ state: 'not-sent', reason: expect.stringMatching(/^(not-hosted|host-changed)$/) });
    expect(sends(w)).toBe(0);
  });

  it('a typed message may arrive late; a Stop or an approval that late is refused', async () => {
    const w = await setup();
    const p = await watch(w);
    await w.clock.advance(10_000);   // ten beats on the host, none of them named by the calls below
    for (const [channel, payload] of [['session:claude-control', { kind: 'stop' }], ['permission:respond', { requestId: 'q', decision: ALLOW.decision }], ['session:claude-control', { kind: 'command', command: 'clear' }], ['session:queue-action', { action: { kind: 'remove', itemId: 'i' } }]] as const) {
      const r = await rawCall(w, p, channel, payload); await settle();
      expect(r, channel).toMatchObject({ reason: 'stale' });
    }
    const r = await rawCall(w, p, 'native:send', { text: 'late words', attachments: [], sendId: 'late-1' }); await settle();
    expect((r as { reason?: string }).reason).toBeUndefined();
    expect(sends(w)).toBe(1);
    await w.clock.advance(30_000);
    expect(await rawCall(w, p, 'native:send', { text: 'too late', attachments: [], sendId: 'late-2' })).toMatchObject({ reason: 'stale' });
  });

  /** The running computer's upload folder: what arrived, whole. */
  const folder = (w: Awaited<ReturnType<typeof setup>>) => {
    const saved: { name: string; bytes: Buffer }[] = [];
    (w.devs.host.chat as unknown as { saveUpload: unknown }).saveUpload = async (_p: unknown, _v: string, name: string, bytes: Buffer) => { saved.push({ name, bytes }); return { path: `/uploads/${name}` }; };
    return saved;
  };
  /** A message with one file, as the window sends it: the file, then the words that name it. */
  const withFile = async (w: Awaited<ReturnType<typeof setup>>, p: Awaited<ReturnType<typeof watch>>, bytes: Buffer) => {
    const up = await answered(w, p.uploadFile('shot.png', bytes));
    if (up.state !== 'sent') return up;
    return answered(w, p.nativeSend('look', [up.path], 'f1'));
  };
  it.each([['one piece', 2_000], ['three pieces', 500_000]])('a message with a file of %s goes through a view that is still loading, the file once', async (_n, size) => {
    const { w, p } = await behind();
    const saved = folder(w);
    const bytes = Buffer.alloc(size, 7);
    expect(await withFile(w, p, bytes)).toMatchObject({ state: 'sent' });
    await w.clock.advance(60_000); await settle();
    expect(saved).toHaveLength(1);
    expect(saved[0].bytes.equals(bytes)).toBe(true);
    expect(sends(w)).toBe(1);
  });

  it('a file whose pieces name beats heard several seconds late is taken, once', async () => {
    const w = await setup();
    const p = await watch(w);
    const saved = folder(w);
    for (let lag = 2_000; lag <= 12_000; lag += 2_000) { w.devs.watcher.lag = lag; await w.clock.advance(3_000); await settle(); }
    expect(await withFile(w, p, Buffer.alloc(500_000, 3))).toMatchObject({ state: 'sent' });
    expect(saved).toHaveLength(1);
  });

  it('one that stays silent is given up on after a while, with the words kept', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.watcher.lag = 600_000;
    await w.clock.advance(10_000); await settle();
    const r = await answered(w, p.nativeSend('hello', [], 's4'));
    expect(r).toMatchObject({ state: 'not-sent', reason: 'connecting', keepText: true });
    expect(sends(w)).toBe(0);
  });
});

describe('the host drops mid-message', () => {
  it('no heartbeat: the proxy says host-offline and a typed message is not sent, text kept, nothing queued to arrive later', async () => {
    const w = await setup();
    const p = await watch(w);
    const states: ProxyState[] = [];
    p.subscribe({ onState: (s) => states.push(s) });
    w.devs.host.carrier.setOnline(false);
    await w.clock.advance(5_000);
    expect(p.state).toBe('host-offline');
    expect(await p.sendText('hello?', 's1')).toEqual({ state: 'not-sent', reason: 'host-offline', keepText: true });
    w.devs.host.carrier.setOnline(true);
    await w.clock.advance(1_000);
    // the old attempt never reached anyone: when the host returns, it has no call to act on
    expect(w.devs.host.chat.calls).toEqual([]);
    expect(states[0]).toBe('host-offline');
  });

  it('a host app that restarted while the watcher said offline is found again by itself, without a presence change', async () => {
    const w = await setup();
    const p = await watch(w);
    const h = w.devs.host;
    const { startWatching } = await import('../../src/main/mesh/watch');
    // the host app restarts: its new router knows no watcher, so it will never send this one a heartbeat
    h.watching.stop();
    h.watching = startWatching({ link: h.link, port: h.chat, isMember: () => true, clock: w.clock, bootId: 'boot-host-2', appVersion: '1', beatMs: 1000 });
    h.chat.publishTo = (v, s, pu) => h.watching.router.publish(v, s, pu);
    // the watcher was told the device went away, and is never told it came back (the one ask sent then was lost)
    p.hostPresence(false);
    expect(p.state).toBe('host-offline');
    await w.clock.advance(30_000);
    expect(p.state).toBe('live');
  });

  it('the host goes silent right after the call is sent: the box keeps the text (not-sent), and a late confirmation is reported, not lost', async () => {
    const w = await setup();
    const p = await watch(w);
    let release!: () => void;
    w.devs.host.chat.onCall = () => new Promise((r) => { release = () => r({ accepted: true }); });
    const late: string[] = [];
    p.subscribe({ onLateConfirm: (id) => late.push(id) });
    const pending = p.sendText('x', 's1');
    await settle();
    await w.clock.advance(typedAnswerWaitMs(1_000) + 1_000);
    const r = await pending;
    expect(r).toMatchObject({ state: 'not-sent', reason: 'no-answer', keepText: true });
    release();
    await settle();
    expect(late.length).toBe(1);
  });

  // WHY: the call was taken off the waiting list and its timer cancelled before the answer was read, so an unreadable answer left the caller waiting for ever
  it('an answer that cannot be read ends the call with a refusal instead of leaving it waiting', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.host.chat.onCall = () => new Promise(() => undefined);
    const link = w.devs.watcher.link; const orig = link.sendLive.bind(link);
    let callId = '';
    link.sendLive = ((f: Parameters<typeof orig>[0]) => { if (f.kind === K.call) callId = (parseBody(K.call, f.body as never) as { callId: string }).callId; return orig(f); }) as typeof link.sendLive;
    const pending = p.sendText('x', 's1');
    await settle();
    expect(() => p.onResult({ callId, ok: true, json: '{' } as never)).not.toThrow();
    expect(await pending).toMatchObject({ state: 'not-sent', reason: 'bad-answer', keepText: true });
  });

  it('when the host returns the proxy refills itself and goes live again', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.host.carrier.setOnline(false);
    await w.clock.advance(5_000);
    expect(p.state).toBe('host-offline');
    w.devs.host.carrier.setOnline(true);
    await w.clock.advance(2_000);
    await settle();
    expect(p.state).toBe('live');
  });

  it('the link saying the host is gone shows offline at once', async () => {
    const w = await setup();
    const p = await watch(w);
    w.devs.watcher.watching.client.setDevicePresent(w.devs.host.hex, false);
    expect(p.state).toBe('host-offline');
  });
});

describe('version fallback', () => {
  it('a watcher older than the host\'s live protocol is told, cannot type, and is not filled', async () => {
    const w = await setup();
    const { WatchClient } = await import('../../src/main/mesh/watch');
    // a watcher claiming an older protocol than this host serves (the host's floor is raised for the test)
    const w2 = w.devs.watcher;
    const old = new WatchClient({ link: w2.link, appVersion: '0.9', clock: w.clock, proto: 0 });
    w2.watching.client.onFrame = old.onFrame.bind(old);
    const p = old.watch(w.devs.host.hex, V);
    await settle();
    // proto 0 is below the host's floor (1)
    expect(p.state).toBe('update-needed');
    expect(await p.sendText('hi', 's1')).toMatchObject({ state: 'not-sent', reason: 'update-needed', keepText: true });
    expect(w.devs.host.chat.openCalls).toBe(0);
  });
});
