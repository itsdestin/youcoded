// "Continue in a new chat" (owner deck 17, R-1) through REAL services: a chat whose writer lost its own newest lines (its store was put back older while its own record kept the truth, and the device
// that held the lines is away) is carried on as a NEW chat holding every line the device still has; the old chat stays listed, frozen and readable; the missing lines, when they come, land in the OLD chat.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { FaultFs, InjectedCrash } from '../../src/main/mesh/store/fault-fs';
import { realFs } from '../../src/main/mesh/store/fsio';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
const memo = new Map<string, Buffer[]>();
afterEach(async () => { await W?.stopAll(); memo.clear(); });

const SESSION = '5b1d2c33-0a4e-4f6b-9c7d-8e9f0a1b2c3d';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => { if (!memo.has(`d${n}`)) memo.set(`d${n}`, [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]); return memo.get(`d${n}`) as Buffer[]; };
const cat = (b: Buffer[]): Buffer => Buffer.concat(b);
const fileOf = (d: Dev, id = SESSION): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${id}.jsonl`); };
const rows = async (d: Dev) => d.svc.chats();
const rowOf = async (d: Dev, chat = CHAT) => (await rows(d)).find((r) => r.chatId === chat);
const hexOf = (d: Dev): string => d.svc.status().deviceId;
/** The six lines as the NEW chat holds them: the same bytes with the chat's own id (top-level sessionId) changed to the new chat's id. */
const asNew = (newId: string): Buffer => Buffer.from(cat([...done(1), ...done(2)]).toString().split(SESSION).join(newId));
const copyDir = (from: string, to: string): void => { fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(from, to, { recursive: true }); };

/** A hosts a chat of three lines and then three more; B holds all six. A's store is then put back to the three-line state while A's own record still says six, B goes away, A restarts. */
async function stuckWriter(extra: Parameters<ReturnType<typeof serviceWorld>['boot']>[1] = {}) {
  W = serviceWorld(['A', 'B']);
  let A = await W.boot('A', extra); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), cat(done(1)));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === 3, 'B holds three lines', 20_000);
  await W.stop('A');
  const snap = path.join(W.dirs.A, 'snap-store'); copyDir(path.join(W.dirs.A, 'mesh', 'store'), snap);
  A = await W.boot('A', extra);
  fs.appendFileSync(fileOf(A), cat(done(2)));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === 6, 'B holds six lines', 30_000);
  await W.stop('A'); await W.stop('B');
  copyDir(snap, path.join(W.dirs.A, 'mesh', 'store'));
  const lp = path.join(W.dirs.A, 'mesh', 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
  W.hub.carrier('B');                                        // (B is simply not started: it is away)
  A = await W.boot('A', extra);
  await W.elapse(60_000, 5_000);
  return { A, B };
}

describe('Continue in a new chat', () => {
  it('starts one new chat holding every line the device has; the old chat stays listed, frozen and readable; the missing lines later land in the OLD chat', async () => {
    const { A } = await stuckWriter();
    const before = (await rowOf(A))!;
    expect(before.lines, 'the restored store holds three lines').toBe(3);
    expect(fs.readFileSync(fileOf(A)).equals(cat([...done(1), ...done(2)])), 'the app\'s own file still holds six').toBe(true);
    const r = await A.svc.continueInNewChat(CHAT);
    expect(r.outcome).toBe('started');
    if (r.outcome !== 'started') return;
    expect(r.newChat).not.toBe(CHAT); expect(r.lines).toBe(6);
    // the new chat's file holds every line the app's file held, each carrying the NEW chat's id (as Claude Code's own fork does) and no trace of the old id
    const newId = r.newChat.slice(r.newChat.indexOf(':') + 1);
    expect(fs.readFileSync(r.file).equals(asNew(newId))).toBe(true);
    expect(fs.readFileSync(r.file).toString()).not.toContain(SESSION);
    expect(path.basename(r.file)).toBe(`${newId}.jsonl`);
    expect(fs.readFileSync(fileOf(A)).equals(cat([...done(1), ...done(2)])), 'the old chat\'s own file is untouched').toBe(true);
    await W.until(async () => (await rowOf(A, r.newChat))?.lines === 6, 'the new chat is listed with six lines', 30_000);
    const nr = (await rowOf(A, r.newChat))!;
    expect(nr.hostDevice).toBe(hexOf(A));
    // two DIFFERENT chats: separate versions, neither absorbing the other, one logical version each (rewriting the id did not make them copies of one chat)
    const oldRow = (await rowOf(A))!;
    expect(nr.versions.map((v) => v.version)).not.toContain(oldRow.versions[0].version);
    expect(nr.logicalVersions.length).toBe(1); expect(oldRow.logicalVersions.length).toBe(1);
    expect((await rows(A)).filter((x) => x.chatId.startsWith('claude-code:')).length).toBe(2);
    // the old chat is still listed, readable, and unchanged; the feed no longer copies its file
    const old = (await rowOf(A))!;
    expect(old.lines).toBe(3);
    expect(cat(await A.svc.chatLines(old.versions[0].version, 0, 3)).equals(cat(done(1)))).toBe(true);
    expect(A.svc.continuedChats()).toEqual([{ chat: CHAT, newChat: r.newChat }]);
    fs.appendFileSync(fileOf(A), cat(done(3))); await A.svc.chatFeedPoke();
    expect((await rowOf(A))!.lines, 'the frozen chat copies nothing more').toBe(3);
    // asking again gives the same new chat, not a second one
    const again = await A.svc.continueInNewChat(CHAT);
    expect(again).toMatchObject({ outcome: 'started', newChat: r.newChat, resumed: true });
    expect((await rows(A)).filter((x) => x.chatId.startsWith('claude-code:')).length).toBe(2);
    // the device that holds the missing lines comes back: they land in the OLD chat
    const B = await W.boot('B');
    await W.until(async () => (await rowOf(A))!.lines >= 6, 'the missing lines reach the old chat', 120_000, 250);
    const healed = (await rowOf(A))!;
    expect(cat(await A.svc.chatLines(healed.versions[0].version, 0, 6)).equals(cat([...done(1), ...done(2)]))).toBe(true);
    await W.until(async () => (await rowOf(B, r.newChat))?.lines === 6, 'B gets the new chat too', 60_000, 250);
    expect((await rowOf(A))!.lines, 'the old chat holds the six lines once healed and the later local growth is not mixed in').toBe(6);
  }, 600_000);

  it('refuses by name when the chat is not waiting for newer lines of its own', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    fs.writeFileSync(fileOf(A), cat(done(1))); await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(B))?.lines === 3, 'B holds it', 20_000);
    expect(await A.svc.continueInNewChat(CHAT)).toEqual({ outcome: 'refused', why: 'not-missing-lines' });
    expect(await A.svc.continueInNewChat('claude-code:nothing-here')).toEqual({ outcome: 'refused', why: 'unknown-chat' });
    expect(await B.svc.continueInNewChat(CHAT)).toEqual({ outcome: 'refused', why: 'unknown-chat' });   // B holds a copy it did not write
    expect(fs.existsSync(path.join(W.dirs.A, 'mesh', 'new-chat')), 'a refusal creates nothing').toBe(false);
    // "Start this chat over" through the service: a calm copy is not touched, and there are no leftovers
    expect(await B.svc.startChatOver(CHAT)).toEqual([]);
    expect(await B.svc.leftovers()).toEqual([]);
  }, 300_000);
});

describe('Continue in a new chat: a kill at every disk step', () => {
  it('after any kill and a restart there is exactly one new chat, whole, and the old chat is frozen', async () => {
    let total = 0;
    {
      const probe = new FaultFs(1_000_000, {});
      const { A } = await stuckWriter({ chatFs: probe });
      const b = probe.ops; const r = await A.svc.continueInNewChat(CHAT); total = probe.ops - b; expect(r.outcome).toBe('started');
      await W.stopAll();
    }
    expect(total).toBeGreaterThan(5);
    for (let k = 1; k <= total + 1; k++) for (const tear of [false, true]) {
      const ffs = new FaultFs(1_000_000, { tear });
      const { A } = await stuckWriter({ chatFs: ffs });
      (ffs as unknown as { failAt: number }).failAt = ffs.ops + k;
      await A.svc.continueInNewChat(CHAT).catch((e) => { if (!(e instanceof InjectedCrash)) throw e; });
      expect(ffs.crashed, `kill ${k}: the kill happened`).toBe(k <= total);
      const dir = path.dirname(fileOf(A));
      const whole = (): boolean => fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`).every((n) => fs.readFileSync(path.join(dir, n)).equals(asNew(n.slice(0, -'.jsonl'.length))));
      expect(whole(), `kill ${k}${tear ? ' torn' : ''}: a new chat file, if any, is whole`).toBe(true);
      await W.stop('A'); const A2 = await W.boot('A', { chatFs: realFs });
      // the person asks again (or the start finished it by itself): one new chat
      const r = await A2.svc.continueInNewChat(CHAT);
      expect(r.outcome, `kill ${k}`).toBe('started');
      const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`);
      expect(files.length, `kill ${k}${tear ? ' torn' : ''}: exactly one new chat file`).toBe(1);
      expect(whole()).toBe(true);
      expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.jsonl')), `kill ${k}: no stray temporary file`).toEqual([]);
      await W.until(async () => (await rows(A2)).filter((x) => x.chatId.startsWith('claude-code:')).length === 2, `kill ${k}: old chat and one new chat are listed`, 60_000, 250);
      expect(A2.svc.continuedChats().length).toBe(1);
      await W.stopAll();
    }
  }, 1_800_000);
});

import { rewriteSessionId, rewritingWriter } from '../../src/main/mesh/transcript-place';
describe('the id inside a copied line', () => {
  const O = 'old-id-1'; const N = 'new-id-2';
  const L = (o: object): Buffer => Buffer.from(JSON.stringify(o));
  it('changes only the line\'s own top-level sessionId; text that merely mentions the id, lines without one and every other byte stay', () => {
    const own = L({ type: 'user', sessionId: O, uuid: 'u1', message: { content: `see ${O}` } });
    expect(JSON.parse(rewriteSessionId(own, O, N).toString())).toEqual({ type: 'user', sessionId: N, uuid: 'u1', message: { content: `see ${O}` } });
    const mention = L({ type: 'assistant', message: { content: `the chat ${O} is old` } });
    expect(rewriteSessionId(mention, O, N).equals(mention)).toBe(true);
    const nested = L({ type: 'x', data: { sessionId: O }, sessionId: O });
    const out = JSON.parse(rewriteSessionId(nested, O, N).toString()); expect(out.sessionId).toBe(N); expect(out.data.sessionId).toBe(O);
    expect(() => rewriteSessionId(Buffer.from(`not json ${O}`), O, N)).toThrow(/not readable JSON/);
  });
  it('the writer holds back a half line until it is whole', async () => {
    const got: Buffer[] = []; const w = rewritingWriter(async (b) => { got.push(b); }, O, N);
    const full = Buffer.concat([L({ sessionId: O, a: 1 }), Buffer.from('\n'), L({ sessionId: O, a: 2 }), Buffer.from('\n')]);
    await w.write(full.subarray(0, 10)); await w.write(full.subarray(10)); await w.end();
    expect(Buffer.concat(got).toString()).toBe(full.toString().split(O).join(N));
  });
});
