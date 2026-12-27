// Answering cards from a watching device (watching deck W-13: full parity): question cards, the plan menu and AskUserQuestion.
// The RUNNING device types the keys itself against its own card; the watcher only names the card and the pick. The bar: a stale or already-answered card is refused loudly,
// the first answer from any device wins, nothing is typed unless the screen still shows what the card showed, nothing reaches another chat's card.
import { afterEach, describe, expect, it } from 'vitest';
import { checkPeerCall, type PeerContext } from '../../src/main/mesh/watch';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import type { MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { PromptAnswerer, type PromptAnswerDeps } from '../../src/main/mesh-prompt-answer';
import { MenuAnswerLock } from '../../src/main/menu-answer-lock';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { settle, watchWorld } from './watch-world';
import { answerContent } from '../../src/main/agy/questions';
import { parsePlanMenu } from '../../src/renderer/parser/plan-menu-parser';

const RID = 'a'.repeat(32);
const RID2 = 'b'.repeat(32);

// ---------------------------------------------------------------- a fake running device
const Q = '   Claude has written up a plan and is ready to execute. Would you like to proceed?';
const OPTS = ['Yes, auto-accept edits', 'Yes, manually approve edits'];
function planScreen(cursor: number) {
  const rows = [...OPTS, 'Tell Claude what to change'].map((label, i) => `   ${cursor === i + 1 ? '❯' : ' '} ${i + 1}. ${label}`);
  return [Q, ...rows, '        shift+tab to approve with this feedback'].join('\n');
}
const planSig = (() => { const r = parsePlanMenu(planScreen(1)); if (r.status !== 'ready') throw new Error('bad'); return r.menu.signature; })();

function device(over: Partial<PromptAnswerDeps> = {}) {
  const log = { writes: [] as string[], responded: [] as Array<{ id: string; decision: any }> };
  const s = { screen: planScreen(1) as string | null, prompts: new Map<string, any>(), asks: new Map<string, any>(), t: 0 };
  const deps: PromptAnswerDeps = {
    read: () => s.screen, write: (_sid, d) => { log.writes.push(d); if (d === '1' || d === '2' || d === '\u001b') s.screen = ''; return true; },
    settle: async (_sid, ms) => { s.t += ms; }, now: () => s.t, lock: new MenuAnswerLock(() => s.t),
    promptOf: (_sid, id) => s.prompts.get(id) ?? null, askEventOf: (_sid, id) => s.asks.get(id) ?? null,
    respond: (id, decision) => { log.responded.push({ id, decision }); const had = s.asks.has(id); s.asks.delete(id); return had; },
    after: (fn) => fn(),
    ...over,
  };
  return { a: new PromptAnswerer(deps), s, log };
}
const INST = 'a'.repeat(24);
const card = (promptId: string, buttons: any[], instance = INST) => ({ promptId, instance, title: 'Usage limit', buttons });
/** a device whose screen shows the card's options (a digit is only typed when the screen still shows the button) */
function deviceWithOptions(over: Partial<PromptAnswerDeps> = {}) { const d = device(over); d.s.screen = '1. Wait\n2. Stop\n3. Same\n4. Other'; return d; }

describe('answering a question card for another device', () => {
  it('types the digit of the button the card itself has, once', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('p1', card('p1', [{ label: 'Wait', input: '1' }, { label: 'Stop', input: '2' }]));
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Stop' })).toEqual({ status: 'done' });
    expect(d.log.writes).toEqual(['2']);
  });
  it('a card that is gone, or already answered, is refused as already answered and nothing is typed', async () => {
    const d = deviceWithOptions();
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'gone', label: 'Wait' })).toMatchObject({ status: 'refused', reason: 'already-answered' });
    d.s.prompts.set('p1', card('p1', [{ label: 'Wait', input: '1' }]));
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toEqual({ status: 'done' });
    // the second device a moment later, while the card is still showing for it
    expect(await d.a.answer('S', 'laptop', { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toMatchObject({ status: 'refused', reason: 'already-answered' });
    expect(d.log.writes).toEqual(['1']);
  });
  it('an old card id is never applied to a LATER card (a new card is a new id)', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('p2', card('p2', [{ label: 'Wait', input: '1' }]));
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toMatchObject({ reason: 'already-answered' });
    expect(d.log.writes).toEqual([]);
  });
  it('a button the card does not have is refused (by its words), and an ambiguous word with no place is refused', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('p1', card('p1', [{ label: 'Same', input: '1' }, { label: 'Same', input: '2' }]));
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Other' })).toMatchObject({ reason: 'bad-choice' });
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Same' })).toMatchObject({ reason: 'bad-choice' });
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', index: 1, label: 'Same' })).toEqual({ status: 'done' });
    expect(d.log.writes).toEqual(['2']);
  });
  it('a refusal that typed nothing leaves the card answerable; a second try can still win', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('p1', card('p1', [{ label: 'Wait', input: '1' }]));
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'nope' })).toMatchObject({ reason: 'bad-choice' });
    expect(await d.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toEqual({ status: 'done' });
  });
  it('a card with no printed numbers is answered by the verified menu driver, one arrow at a time, and a busy lock is told so', async () => {
    const RULE = '─'.repeat(60);
    const trust = (cursor: 0 | 1) => [RULE, ' Accessing workspace:', '', ' /home/someone/project', '', " Claude Code'll be able to read, edit, and execute files here.", '', ' Security guide', '',
      ...['No, exit', 'Yes, I trust this folder'].map((o, i) => (i === cursor ? ` ❯ ${o}` : `   ${o}`)), '', ' Enter to confirm · Esc to cancel'].join('\n');
    const { parseInkSelect } = await import('../../src/shared/ink-select-parser');
    const signature = parseInkSelect(trust(0))!.signature!;
    const buttons = [{ label: 'No, exit', input: '', pick: { signature, index: 0 } }, { label: 'Yes, I trust this folder', input: '', pick: { signature, index: 1 } }];
    // Claude Code: the arrow moves the cursor, Enter takes the highlighted row and the menu leaves
    const cc: ReturnType<typeof device> = device({ write: (_sid, w) => { cc.log.writes.push(w); if (w === '\u001b[B') cc.s.screen = trust(1); else if (w === '\r') cc.s.screen = ''; return true; } });
    cc.s.screen = trust(0); cc.s.prompts.set('p9', card('p9', buttons));
    expect(await cc.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p9', label: 'Yes, I trust this folder' })).toEqual({ status: 'done' });
    expect(cc.log.writes).toEqual(['\u001b[B', '\r']);
    // another device is answering this session's menu right now
    const lock = new MenuAnswerLock(() => 0); lock.acquire('S', 'other-device');
    const held = device({ lock }); held.s.screen = trust(0); held.s.prompts.set('p9', card('p9', buttons));
    expect(await held.a.answer('S', 'phone', { kind: 'card', instance: INST, promptId: 'p9', label: 'Yes, I trust this folder' })).toMatchObject({ status: 'refused', reason: 'busy' });
    expect(held.log.writes).toEqual([]);
  });
});

describe('answering the plan menu for another device', () => {
  it('types the row\'s own number against the running device\'s screen, then releases the ask with no decision (never a deny)', async () => {
    const d = device(); d.s.asks.set(RID, { payload: { _requestId: RID } });
    expect(await d.a.answer('S', 'phone', { kind: 'plan', requestId: RID, signature: planSig, answer: { kind: 'choice', number: 2, label: OPTS[1] } })).toEqual({ status: 'done' });
    expect(d.log.writes).toEqual(['2']);
    expect(d.log.responded).toEqual([{ id: RID, decision: {} }]);
  });
  it('types nothing when the screen no longer shows the options the card showed', async () => {
    const d = device(); d.s.asks.set(RID, {});
    d.s.screen = planScreen(1).replace('manually approve', 'something else');
    expect(await d.a.answer('S', 'phone', { kind: 'plan', requestId: RID, signature: planSig, answer: { kind: 'choice', number: 2, label: OPTS[1] } })).toMatchObject({ status: 'refused', reason: 'menu-changed' });
    expect(d.log.writes).toEqual([]);
    expect(d.log.responded).toEqual([]);
  });
  it('an ask that was already answered is refused loudly, and a second device is told the same', async () => {
    const d = device(); d.s.asks.set(RID, {});
    expect(await d.a.answer('S', 'phone', { kind: 'plan', requestId: RID, signature: planSig, answer: { kind: 'reject' } })).toEqual({ status: 'done' });
    d.s.asks.set(RID, {}); // (the ask is still listed for a moment on the other device)
    expect(await d.a.answer('S', 'laptop', { kind: 'plan', requestId: RID, signature: planSig, answer: { kind: 'reject' } })).toMatchObject({ reason: 'already-answered' });
    expect(d.log.writes).toEqual(['\u001b']);
  });
});

describe('answering a question (AskUserQuestion) for another device', () => {
  const questions = [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }];
  const ask = (id: string) => ({ type: 'PermissionRequest', payload: { _requestId: id, tool_name: 'AskUserQuestion', tool_input: { questions } } });
  it('builds the answer from the running device\'s OWN questions, so a watcher cannot change what was asked', async () => {
    const d = device(); d.s.asks.set(RID, ask(RID));
    const r = await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: { 'Which colour?': 'Blue' }, notes: { 'Which colour?': 'darker' } } });
    expect(r).toEqual({ status: 'done' });
    expect(d.log.responded).toEqual([{ id: RID, decision: { decision: { behavior: 'allow', updatedInput: { questions, answers: { 'Which colour?': 'Blue' }, notes: { 'Which colour?': 'darker' }, annotations: { 'Which colour?': { notes: 'darker' } } } } } }]);
  });
  it('refuses an answer to a question that was not asked, or with a question missing, and the card stays answerable', async () => {
    const d = device(); d.s.asks.set(RID, ask(RID));
    expect(await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: { 'Something else?': 'x' } } })).toMatchObject({ reason: 'bad-choice' });
    expect(await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: {} } })).toMatchObject({ reason: 'bad-choice' });
    expect(d.log.responded).toEqual([]);
    expect(await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: { 'Which colour?': 'Red' } } })).toEqual({ status: 'done' });
  });
  it('first answer wins: the second device is told already answered, and a stale request id never reaches another ask', async () => {
    const d = device(); d.s.asks.set(RID, ask(RID)); d.s.asks.set(RID2, ask(RID2));
    expect(await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: { 'Which colour?': 'Red' } } })).toEqual({ status: 'done' });
    expect(await d.a.answer('S', 'laptop', { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: { 'Which colour?': 'Blue' } } })).toMatchObject({ reason: 'already-answered' });
    expect(d.log.responded.map((r) => r.id)).toEqual([RID]);
  });
  it('an Antigravity question is answered from the watching device: its request id passes the peer check and agy gets the pick', async () => {
    const d = device(); const id = `agy-${'0f'.repeat(16)}-1`; d.s.asks.set(id, ask(id));
    // what the card sends from a watching device for Antigravity: the answers by wording (AskUserQuestionCard.tsx)
    const request = { kind: 'question', requestId: id, reply: { kind: 'answers', answers: { 'Which colour?': 'Blue' } } };
    expect(checkPeerCall('prompt:answer', { request })).toMatchObject({ ok: true });
    expect(await d.a.answer('S', 'phone', request as never)).toEqual({ status: 'done' });
    const given = d.log.responded[0].decision.decision.updatedInput;
    const fields = [{ id: 'q1', otherId: 'q1_other', question: 'Which colour?', multiSelect: false, choices: [{ label: 'Red', value: '1' }, { label: 'Blue', value: '2' }] }];
    expect(answerContent(fields as never, given)).toEqual({ q1: '2' });
  });
  it('a native question keeps its ordered answers; a deny is just a deny', async () => {
    const d = device(); const id = 'native-' + 'c'.repeat(30); d.s.asks.set(id, ask(id));
    await d.a.answer('S', 'phone', { kind: 'question', requestId: id, reply: { kind: 'answers', answers: { 'Which colour?': 'Red' }, orderedAnswers: [{ answer: 'Red' }] } });
    expect(d.log.responded[0].decision.decision.updatedInput.orderedAnswers).toEqual([{ answer: 'Red' }]);
    d.s.asks.set(RID, ask(RID));
    await d.a.answer('S', 'phone', { kind: 'question', requestId: RID, reply: { kind: 'deny' } });
    expect(d.log.responded[1]).toEqual({ id: RID, decision: { decision: { behavior: 'deny' } } });
  });
});

describe('a card is tied to ONE showing of it (instance token)', () => {
  const btn = [{ label: 'Wait', input: '1' }, { label: 'Stop', input: '2' }];
  it('a later card that looks the same (same id, new instance) is answerable, not "already answered"', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('menu_x', card('menu_x', btn, 'a'.repeat(24)));
    expect(await d.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', instance: 'a'.repeat(24), label: 'Wait' })).toEqual({ status: 'done' });
    d.s.screen = '1. Wait\n2. Stop'; d.s.prompts.set('menu_x', card('menu_x', btn, 'b'.repeat(24)));   // the next card, identical words
    expect(await d.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', instance: 'b'.repeat(24), label: 'Stop' })).toEqual({ status: 'done' });
    expect(d.log.writes).toEqual(['1', '2']);
  });
  it('a watcher still showing the FIRST card (answered by the host\'s own window) cannot answer the NEXT identical-looking one', async () => {
    const d = deviceWithOptions();
    // the host's own window answered card A (it claims nothing); card B, same words, is now open
    d.s.prompts.set('menu_x', card('menu_x', btn, 'b'.repeat(24)));
    expect(await d.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', instance: 'a'.repeat(24), label: 'Stop' })).toMatchObject({ status: 'refused', reason: 'already-answered' });
    expect(await d.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', label: 'Stop' })).toMatchObject({ reason: 'already-answered' });   // no token at all
    expect(d.log.writes).toEqual([]);
  });
  it('two answers at once (the window\'s own digit and a watcher\'s) cannot send two digits: the second is told busy', async () => {
    const d = deviceWithOptions(); d.s.prompts.set('menu_x', card('menu_x', btn));
    const lock = new MenuAnswerLock(() => d.s.t); lock.acquire('S', 'window-own');   // the window's own digit holds the lock
    const held = deviceWithOptions({ lock }); held.s.prompts = d.s.prompts;
    expect(await held.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', instance: INST, label: 'Wait' })).toMatchObject({ reason: 'busy' });
    expect(held.log.writes).toEqual([]);
  });
  it('a digit is not typed when the screen no longer shows the button', async () => {
    const d = device(); d.s.screen = 'something else entirely'; d.s.prompts.set('menu_x', card('menu_x', btn));
    expect(await d.a.answer('S', 'phone', { kind: 'card', promptId: 'menu_x', instance: INST, label: 'Wait' })).toMatchObject({ reason: 'menu-changed' });
    expect(d.log.writes).toEqual([]);
  });
});

describe('the closed calls for prompts (policy)', () => {
  const ok = (p: unknown) => checkPeerCall('prompt:answer', p);
  it('accepts exactly the three shapes and rebuilds them', () => {
    expect(ok({ request: { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' } })).toEqual({ ok: true, payload: { request: { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' } } });
    expect(ok({ request: { kind: 'plan', requestId: RID, signature: 's', answer: { kind: 'feedback', text: 'try again' } } })).toMatchObject({ ok: true });
    expect(ok({ request: { kind: 'question', requestId: RID, reply: { kind: 'deny' } } })).toMatchObject({ ok: true });
  });
  it.each([
    ['an extra key', { request: { kind: 'card', instance: INST, promptId: 'p1', label: 'x', sessionId: 'victim' } }],
    ['a session id beside the request', { sessionId: 'victim', request: { kind: 'card', instance: INST, promptId: 'p1', label: 'x' } }],
    ['control characters in feedback', { request: { kind: 'plan', requestId: RID, signature: 's', answer: { kind: 'feedback', text: 'a\u001b[Zb' } } }],
    ['a plan number past 9', { request: { kind: 'plan', requestId: RID, signature: 's', answer: { kind: 'choice', number: 10, label: 'x' } } }],
    ['a request id that is not an id', { request: { kind: 'question', requestId: 'x', reply: { kind: 'deny' } } }],
    ['raw keys', { request: { kind: 'keys', text: '\u001b[Z' } }],
    ['too many answers', { request: { kind: 'question', requestId: RID, reply: { kind: 'answers', answers: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`q${i}`, 'a'])) } } }],
  ])('refuses %s', (_n, payload) => { expect(ok(payload)).toMatchObject({ ok: false }); });
  it('the plan-menu read takes only the ask id', () => {
    expect(checkPeerCall('prompt:menu', { requestId: RID })).toEqual({ ok: true, payload: { requestId: RID } });
    expect(checkPeerCall('prompt:menu', { requestId: RID, sessionId: 'x' })).toMatchObject({ ok: false });
  });
});

// ---------------------------------------------------------------- over the real links
const V = 'chat-1'; const HOST_SESSION = 'host-session-1';
afterEach(() => bindRemoteChats(null));
async function world() {
  const w = await watchWorld(['host', 'watcher']);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set(V, 'claim-1');
  const d = deviceWithOptions(); d.s.prompts.set('p1', card('p1', [{ label: 'Wait', input: '1' }]));
  const appCalls: Array<{ channel: string; payload: any }> = [];
  const app: MeshHostApp = {
    sessionIdForChat: () => HOST_SESSION, chatIdForSession: () => 'claude-code:c', open: async () => ({ ok: true }),
    call: async (peer: PeerContext, channel, payload: any) => {
      appCalls.push({ channel, payload });
      if (channel === 'prompt:answer') return d.a.answer(payload.sessionId, peer.deviceId, payload.request);
      return { status: 'done' };
    },
  };
  const port = makeHostPort({ app: () => app, chatOfVersion: () => 'claude-code:c', hostEntryOfChat: () => host.chat.hosted.get(V) ?? null });
  host.chat.call = (peer, version, channel, payload) => port.call(peer, version, channel, payload);
  const baseOpen = host.chat.open.bind(host.chat);
  host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: HOST_SESSION } }; };
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7 });
  bindRemoteChats(rc);
  const proxy = watcher.watching.client.watch(host.hex, V);
  const showing = rc.show(proxy, {}); await settle(); expect((await showing).ok).toBe(true);
  return { w, rc, d, appCalls };
}

describe('from a watching window, over the real link', () => {
  it('a card pick reaches the running device with ITS session id, types once, and the second try is "already answered"', async () => {
    const x = await world();
    expect(await x.rc.promptAnswer(HOST_SESSION, { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toEqual({ status: 'done' });
    expect(x.appCalls[0].payload.sessionId).toBe(HOST_SESSION);
    expect(x.d.log.writes).toEqual(['1']);
    expect(await x.rc.promptAnswer(HOST_SESSION, { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toMatchObject({ status: 'refused', reason: 'already-answered' });
    expect(x.d.log.writes).toEqual(['1']);
  });
  it('a shape the closed list does not know never reaches the running device', async () => {
    const x = await world();
    const r = await x.rc.promptAnswer(HOST_SESSION, { kind: 'keys', text: '\u001b' } as never);
    expect(r).toMatchObject({ status: 'refused' });
    expect(x.appCalls.filter((c) => c.channel === 'prompt:answer')).toEqual([]);
  });
  it('a chat the window is not watching is refused by name', async () => {
    const x = await world();
    expect(await x.rc.promptAnswer('other', { kind: 'card', instance: INST, promptId: 'p1', label: 'Wait' })).toMatchObject({ status: 'refused', reason: 'menu-gone' });
  });
});

describe('a call open to a paired device but closed to a phone', () => {
  it('runs for a peer, and a phone is refused (the phone-open list is not widened)', async () => {
    const { serveRemoteChannel } = await import('../../src/main/ipc/channel-table');
    const { promptAnswerChannels } = await import('../../src/main/ipc/prompt-answer');
    for (const def of promptAnswerChannels) {
      expect(def.peerAllowed, def.name).toBe(true);
      expect(def.remoteAllowed, def.name).toBe(false);
      const phone = await serveRemoteChannel(def, { sessionId: 's', request: {} }, { door: 'remote', runtime: null, broadcast: () => undefined } as never);
      expect(phone, def.name).toMatchObject({ reply: true, payload: { unsupported: true } });
    }
  });
});
