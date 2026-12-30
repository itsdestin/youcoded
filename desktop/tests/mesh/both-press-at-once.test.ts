// Two people (or one person on two computers) press at the same moment, through the real services: "Continue here" on one device and "Move to <that device>" on the chat's device (the SAME outcome),
// and two devices both pressing "Continue here" (OPPOSING outcomes). Run 18 showed the same-outcome case ending with "Something went wrong" on the device that did get the chat.
// Proves: the same outcome is a success for BOTH presses (no error anywhere); with opposing presses the chat is never run twice and a press that lost is told "moved to X first"; and in both cases the chat ends on one device,
// on every device's screen state, with its lines intact and one takeover per winner.
// Run: nice -n 15 npx vitest run tests/mesh/both-press-at-once.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMover } from '../../src/main/mesh/move-chat';
import { ChatFiles } from '../../src/main/mesh/chat-files';
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, moveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '8e1f4c27-6a05-4d3b-b9c2-7f0a1d2e3c44';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const reply = (sid: string, text: string): Buffer => nl({ type: 'assistant', uuid: `r-${text}`, sessionId: sid, message: { id: `m-${text}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const prompt = (sid: string, text: string): Buffer => cc.user(text, { sessionId: sid, cwd: os.tmpdir(), parentUuid: null, timestamp: '2026-12-13T13:50:31.000Z' });
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);

/** Three devices; the chat runs on A (the stand-in for the app and Claude Code: one per world, the chat runs on exactly one device). */
async function world3(onEnd: (a: Dev) => void = () => undefined, more: string[] = []) {
  W = serviceWorld(['A', 'B', 'C', ...more]);
  const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  const extra: Dev[] = []; for (const n of more) { extra.push(await W.boot(n)); await W.pair('A', n); }
  await W.until(() => [A, B, C, ...extra].every((d) => d.svc.status().rosterCount >= 4 + more.length), 'all know all', 90_000);
  const devs = [A, B, C, ...extra]; const hex = (d: Dev): string => d.svc.status().deviceId;
  for (const d of devs) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => devs.filter((x) => x !== d).map(hex);
  let runsOn: Dev = A;
  bindMeshHost({ sessionIdForChat: (c: string) => (c === CHAT ? 'app' : null), chatIdForSession: (s: string) => (s === 'app' ? CHAT : null), instanceOf: () => null,
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
  bindMoveHost({
    // one stand-in serves every device and a call carries no device: "does THIS device run it" is asked by the leaving side (the stack tells the starting side apart)
    hasSession: (c) => c === CHAT && (/ensureRunning/.test(new Error().stack ?? '') ? false : true), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async () => { onEnd(A); return { windowId: 7 }; }, canStart: async () => null,
    startSession: async (a) => { const d = devs.find((x) => fs.existsSync(path.join(x.claudeDir, '-synthetic-project', `${a.sessionId}.jsonl`))); if (d) { runsOn = d; await d.svc.chatFeedPoke(); } return true; },
  });
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([prompt(SESSION, 'q1'), reply(SESSION, 'a1'), cc.turnDuration(), prompt(SESSION, 'q2'), reply(SESSION, 'a2'), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.hostDeviceName === 'A' && (await rowOf(C))?.hostDeviceName === 'A', 'B and C list the chat as A\'s', 60_000);
  return { A, B, C, extra, uiOf: (d: Dev) => new MeshDevicesUi(d.svc), runsOn: () => runsOn };
}
/** Run `calls` together and let the virtual clock move until all have answered (a refused step waits on it). */
async function together<T>(calls: Array<() => Promise<T>>): Promise<T[]> {
  let left = calls.length; const out = calls.map((c) => c().finally(() => { left--; }));
  await W.until(() => left === 0, 'every press has an answer', 180_000, 250);
  return Promise.all(out);
}
const settle = async (devs: Dev[], host: string): Promise<void> => {
  await W.until(async () => (await Promise.all(devs.map(rowOf))).every((r) => r?.hostDeviceName === host), `every device shows ${host} as host`, 120_000, 250);
  await W.inSync(60_000);
};

describe('two presses at the same moment, through the real services', () => {
  it('the SAME outcome ("Continue here" on B while A presses "Move to B"): both succeed, nobody sees an error, the chat is on B everywhere with every line', async () => {
    const { A, B, C, uiOf } = await world3();
    const [moved, continued] = await together<unknown>([() => A.svc.moveChatTo(B.svc.status().deviceId, CHAT), () => uiOf(B).continueHere({ chatId: CHAT })]);
    expect(moved, 'the push is told it worked').toMatchObject({ ok: true });
    expect(continued, 'the pull is told it worked, never "something went wrong"').toMatchObject({ ok: true });
    await settle([A, B, C], 'B');
    const row = (await rowOf(B))!;
    expect(row.versions.find((v) => v.version === row.mainVersion)!.lines, 'every line of the chat is there (nothing was running, so the sealed head is taken whole)').toBe(6);
    expect(row.logicalVersions, 'one version: nothing was split').toHaveLength(1);
  }, 600_000);

  it('OPPOSING presses (B and C both press "Continue here"): exactly one wins, the other is told "moved to <winner> first", and the chat is on the winner everywhere', async () => {
    const { A, B, C, uiOf } = await world3();
    const [rb, rc] = await together([() => uiOf(B).continueHere({ chatId: CHAT }), () => uiOf(C).continueHere({ chatId: CHAT })]);
    const wins = [rb, rc].filter((r) => r.ok); const loses = [rb, rc].filter((r) => !r.ok);
    expect(wins, 'exactly one device got the chat').toHaveLength(1);
    expect(loses, 'the other one lost').toHaveLength(1);
    const winner = rb.ok ? 'B' : 'C';
    expect(loses[0], 'the loser is told where the chat went, never a made-up cause').toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: winner } });
    await settle([A, B, C], winner);
    expect((await rowOf(A))!.logicalVersions).toHaveLength(1);
  }, 600_000);

  it('OPPOSING presses ("Move to B" on A, "Continue here" on C): the chat ends on exactly one device, whole, and a press that lost is told so', async () => {
    const { A, B, C, uiOf } = await world3();
    const [moved, continued] = await together<{ ok: boolean }>([() => uiOf(A).moveChat({ press: 'press-on-a', to: B.svc.status().deviceId, chatId: CHAT }), () => uiOf(C).continueHere({ chatId: CHAT })]);
    expect([moved, continued].filter((r) => r.ok), 'exactly one press won').toHaveLength(1);
    const winner = continued.ok ? 'C' : 'B';
    expect(moved.ok ? continued : moved, 'the other is told where the chat went').toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: winner } });
    await settle([A, B, C], winner);
    const devs = { A, B, C };
    expect(Object.entries(devs).filter(([, d]) => (d.svc as unknown as { chatOwner: { runsHere(c: string): boolean } }).chatOwner.runsHere(CHAT)).map(([n]) => n), 'exactly one device runs it').toEqual([winner]);
    const row = (await rowOf(devs[winner]))!;
    expect(row.logicalVersions, 'nothing was split').toHaveLength(1);
    expect(row.versions.find((v) => v.version === row.mainVersion)!.lines, 'every line, none twice').toBe(6);
  }, 600_000);

  it('two "Continue here"s where C\'s own request only goes out after B has the chat: C is still told it moved to B first', async () => {
    const { A, B, C, uiOf } = await world3();
    const hex = C.svc.status().deviceId;
    // C's fetch (which its request waits behind) ends only when B's press has been answered
    let go = (): void => {}; const bHasIt = new Promise<void>((done) => { go = done; });
    const prepare = ChatMover.prototype.prepare;
    vi.spyOn(ChatMover.prototype, 'prepare').mockImplementation(async function (this: ChatMover, target, chat, o) { const r = await prepare.call(this, target, chat, o); if (target === hex) await bHasIt; return r; });
    const starts = vi.spyOn(moveHost()!, 'startSession');
    const [rb, rc] = await together([() => uiOf(B).continueHere({ chatId: CHAT }).finally(() => go()), () => uiOf(C).continueHere({ chatId: CHAT })]);
    expect(rb).toMatchObject({ ok: true });
    expect(rc).toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: 'B' } });
    await settle([A, B, C], 'B');
    expect(starts, 'one program: the winner\'s').toHaveBeenCalledTimes(1);
    expect((C.svc as unknown as { chatOwner: { runsHere(c: string): boolean } }).chatOwner.runsHere(CHAT)).toBe(false);
  }, 600_000);

  it('"Move to B" on A whose own request only goes out after C has the chat: A is told it moved to C first', async () => {
    const { A, B, C, uiOf } = await world3();
    const hex = B.svc.status().deviceId;
    let go = (): void => {}; const cHasIt = new Promise<void>((done) => { go = done; });
    const prepare = ChatMover.prototype.prepare;
    vi.spyOn(ChatMover.prototype, 'prepare').mockImplementation(async function (this: ChatMover, target, chat, o) { const r = await prepare.call(this, target, chat, o); if (target === hex) await cHasIt; return r; });
    const [ra, rc] = await together<{ ok: boolean }>([() => uiOf(A).moveChat({ press: 'press-on-a', to: hex, chatId: CHAT }), () => uiOf(C).continueHere({ chatId: CHAT }).finally(() => go())]);
    expect(rc).toMatchObject({ ok: true });
    expect(ra).toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: 'C' } });
    await settle([A, B, C], 'C');
  }, 600_000);

  // the computer that has the chat presses while it is already handing it over (seen on Windows: it was told "that device is busy with another chat")
  it('"Move to B" on A pressed while A is handing the chat to C: A is told it moved to C, not that a device is busy', async () => {
    const { A, B, C, uiOf } = await world3();
    let asking = (): void => {}; const cAsked = new Promise<void>((done) => { asking = done; });
    let release = (): void => {}; const held = new Promise<void>((done) => { release = done; });
    const cHex = C.svc.status().deviceId;
    const serve = ChatMover.prototype.serve;
    // C's answer to "here are the chat's lines, can you run it?" is held: A's move to C is under way
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from: string, a) { if (a.role === 'ready' && !a.check && a.fin !== undefined) { asking(); await held; } return serve.call(this, from, a); });
    const move = ChatMover.prototype.move;
    let pressed = false;
    vi.spyOn(ChatMover.prototype, 'move').mockImplementation(async function (this: ChatMover, target, chat, check, o) { if (target !== cHex) pressed = true; return move.call(this, target, chat, check, o); });
    const second = uiOf(C).continueHere({ chatId: CHAT });
    const first = W.until(() => pressed, "A's press reaches its move", 60_000).then(() => new Promise<void>((done) => { setImmediate(() => { release(); done(); }); }));
    const [rc, ra] = await together<{ ok: boolean }>([() => second, async () => { await cAsked; return uiOf(A).moveChat({ press: 'press-on-a', to: B.svc.status().deviceId, chatId: CHAT }); }, () => first.then(() => ({ ok: true }))]);
    expect(rc).toMatchObject({ ok: true });
    expect(ra).toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: 'C' } });
    await settle([A, B, C], 'C');
  }, 600_000);

  it('three devices press "Continue here" at once: one gets the chat, the other two are told who has it', async () => {
    const { A, B, C, extra, uiOf } = await world3(undefined, ['D']);
    const all = [B, C, extra[0]]; const names = ['B', 'C', 'D'];
    const answers = await together<{ ok: boolean }>(all.map((d) => () => uiOf(d).continueHere({ chatId: CHAT })));
    expect(answers.filter((r) => r.ok), 'one winner').toHaveLength(1);
    const winner = names[answers.findIndex((r) => r.ok)];
    for (const r of answers.filter((x) => !x.ok)) expect(r).toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: winner } });
    await settle([A, ...all], winner);
  }, 600_000);

  // The window that asks "move it?" first asks whether it could. That question changes nothing, so nothing may wait for it or be refused because of it.
  for (const press of ['Move to B', 'Continue here'] as const) it(`a question still waiting for its answer does not stand in the way of "${press}"`, async () => {
    const { A, B, C, uiOf } = await world3();
    // B's answer to the question (and only to the question) is held back
    let asked = false; let answer = (): void => {}; const held = new Promise<void>((done) => { answer = done; });
    const serve = ChatMover.prototype.serve;
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from: string, a) { if (a.role === 'ready' && a.check && !asked) { asked = true; await held; } return serve.call(this, from, a); });
    const question = A.svc.moveChatTo(B.svc.status().deviceId, CHAT, true);
    await W.until(() => asked, 'the question is out', 60_000, 250);
    const [r] = await together<{ ok: boolean }>([() => (press === 'Move to B' ? A.svc.moveChatTo(B.svc.status().deviceId, CHAT) : uiOf(B).continueHere({ chatId: CHAT }))]);
    expect(r).toMatchObject({ ok: true });
    answer(); await together([() => question]);
    await settle([A, B, C], 'B');
  }, 600_000);

  it('B\'s "Continue here" succeeds and C takes the chat on before B\'s screen has its answer: B is told it moved to C, not that it is still arriving', async () => {
    const { A, B, C, uiOf } = await world3();
    const real = B.svc.moveChatTo.bind(B.svc);
    vi.spyOn(B.svc, 'moveChatTo').mockImplementation(async (...a) => {
      const r = await real(...a);
      expect(await uiOf(C).continueHere({ chatId: CHAT })).toMatchObject({ ok: true });
      await W.inSync(60_000);
      return r;
    });
    const [r] = await together([() => uiOf(B).continueHere({ chatId: CHAT })]);
    expect(r).toMatchObject({ ok: false, failure: { reason: 'chat-moved-first', detail: 'C' } });
    await settle([A, B, C], 'C');
  }, 600_000);
});

describe('a move pressed just as the program says which new file it writes', () => {
  // (a resumed Claude Code session writes a NEW file; the report of it can arrive while the move is ending the program)
  it('hands over the last lines, written into that new file', async () => {
    const fresh = '1b2c3d4e-5f60-4a1b-8c2d-9e0f1a2b3c4d';
    const { A, B } = await world3((a) => {
      const dir = path.join(a.claudeDir, '-synthetic-project'); const old = path.join(dir, `${SESSION}.jsonl`); const next = path.join(dir, `${fresh}.jsonl`);
      fs.copyFileSync(old, next);
      void a.svc.adoptSessionFile(old, next);
      fs.appendFileSync(next, Buffer.concat([prompt(fresh, 'q3'), reply(fresh, 'a3'), cc.turnDuration()]));
    });
    // (the report is followed only once a note of it is on disk: a slow disk here)
    const intend = ChatFiles.prototype.intend;
    vi.spyOn(ChatFiles.prototype, 'intend').mockImplementation(async function (this: ChatFiles, ...args) {
      await new Promise<void>((done) => { (A.svc as unknown as { o: { clock: { setTimeout(fn: () => void, ms: number): void } } }).o.clock.setTimeout(done, 3_000); });
      return intend.apply(this, args);
    });
    const [moved] = await together([() => A.svc.moveChatTo(B.svc.status().deviceId, CHAT)]);
    expect(moved).toMatchObject({ ok: true });
    await settle([A, B], 'B');
    const row = (await rowOf(B))!;
    expect(row.versions.find((v) => v.version === row.mainVersion)!.lines, 'the lines written on the way out went with the chat').toBe(9);
  }, 600_000);
});
