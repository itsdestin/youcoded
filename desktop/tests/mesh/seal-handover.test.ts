// One writer per chat, phase B: the holder writes a durable `seal` (its complete head) when it agrees to a move, and a taker that asked for a move waits for
// that sealed head instead of taking its point from whatever it holds. Real services, virtual clock. Run: nice -n 15 npx vitest run tests/mesh/seal-handover.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '8b1e4c07-2d5a-4f93-a6c1-7e0d9b3a5f12';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);

async function two(history: Buffer[]) {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(history));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === history.length, 'B holds the chat', 20_000);
  return { A, B };
}

describe('the holder seals its head; the taker waits for it', () => {
  it('the final head the holder names is written to the control log as a seal on the lease it holds, with its last finished reply, and B hears it', async () => {
    const { A, B } = await two([...done(1), ...done(2)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!;
    await A.svc.sealHead(CHAT, fin);
    const s = await A.svc.sealOf(CHAT);
    expect(s).toMatchObject({ lines: fin.lines, hash: fin.hash, replyEndLines: 5 });
    expect(W.logs.filter((l) => /seal-written/.test(l)), 'one INFO line says a seal was written, with counts only').toHaveLength(1);
    await W.until(async () => (await B.svc.sealOf(CHAT))?.entry === s!.entry, 'B hears the seal', 20_000);
    // writing the same head again adds nothing (a move retried three times writes one seal)
    await A.svc.sealHead(CHAT, fin);
    expect((await A.svc.sealOf(CHAT))!.entry).toBe(s!.entry);
    expect(W.logs.filter((l) => /seal-written/.test(l)), 'the repeat wrote nothing and logged nothing').toHaveLength(1);
  }, 120_000);

  it('a move (chip) with no named copy waits for the sealed head and is refused as "checking" while it has not arrived; a Continue-here (offline) never waits', async () => {
    const { A, B } = await two([...done(1)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!;
    // a seal naming lines nobody holds yet (the copy is still on its way)
    await A.svc.sealHead(CHAT, { ...fin, lines: fin.lines + 3, hash: 'ab'.repeat(32) });
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 20_000);
    // (the clock is virtual: it moves only while the world is asked to wait)
    let refused = ''; let settled = false;
    void B.svc.takeOver(CHAT, { reason: 'chip', finalWaitMs: 2_000 }).catch((e: Error) => { refused = e.message; }).finally(() => { settled = true; });
    await W.until(() => settled, 'the takeover gives up waiting', 30_000);
    expect(refused).toMatch(/checking/);
    expect((await rowOf(B))!.hostDeviceName).toBe('A');
    // the holder is gone: Continue here goes ahead from the best head it holds, no wait, no block
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect((await rowOf(B))!.hostDeviceName).toBe('B');
  }, 120_000);

  it('a move (chip) goes through once the sealed head is held', async () => {
    const { A, B } = await two([...done(1), ...done(2)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!;
    await A.svc.sealHead(CHAT, fin);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 20_000);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    expect((await rowOf(B))!.hostDeviceName).toBe('B');
  }, 120_000);

  it('a move with no named copy uses the seal when it is already in the log: its point is the whole sealed head, never the longest copy held', async () => {
    const { A, B } = await two([...done(1)]);
    const fin3 = (await A.svc.finalTranscriptOf(CHAT))!;
    fs.appendFileSync(fileOf(A), Buffer.concat(done(2))); await A.svc.chatFeedPoke();   // the holder wrote more AFTER the sealed head, and it reached B
    await W.until(async () => (await rowOf(B))?.lines === 6, 'B holds the longer copy', 20_000);
    await A.svc.sealHead(CHAT, fin3);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'the seal reached B', 20_000);
    let err = ''; const call = B.svc.takeOver(CHAT, { reason: 'chip', knowing: true }).catch((e: Error) => { err = e.message; });
    await W.until(async () => { await Promise.race([call, Promise.resolve()]); return (await rowOf(B))?.hostDeviceName === 'B'; }, 'B is the host', 30_000, 100); await call;
    expect(err).toBe('');
    const row = (await rowOf(B))!;
    expect(row.versions.find((v) => v.version === row.mainVersion)!.lines, 'the point is the end of the sealed head (nothing written after it)').toBe(3);
  }, 120_000);

  it('the sealed head is taken whole even when its last reply has no line confirming it yet', async () => {
    const history = [...done(1), ...done(2).slice(0, 2)];   // the second reply is written, the turn-time line that would confirm it is not
    const { A, B } = await two(history);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!;
    await A.svc.sealHead(CHAT, fin);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 20_000);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(async () => (await rowOf(B))?.hostDeviceName === 'B', 'B is the host', 30_000, 100);
    const row = (await rowOf(B))!;
    expect(row.versions.find((v) => v.version === row.mainVersion)!.lines, 'both turns, the second reply included').toBe(history.length);
  }, 120_000);

  it('a holder on an older build never seals: a move with no named copy still goes through, after a short wait', async () => {
    const { B } = await two([...done(1), ...done(2)]);
    let settled = false; let err = '';
    void B.svc.takeOver(CHAT, { reason: 'chip', knowing: true }).catch((e: Error) => { err = e.message; }).finally(() => { settled = true; });
    await W.until(() => settled, 'the takeover finishes', 30_000, 100);
    expect(err).toBe('');
    expect((await rowOf(B))!.hostDeviceName).toBe('B');
  }, 120_000);

  it('a holder whose chat is not settled, or is held by another device now, refuses to seal (the move is refused as still checking); a chat with no host entry is logged and left to the older rule', async () => {
    const { A } = await two([...done(1)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!;
    const hc = (A.svc as unknown as { hostChange: { decision: (c: string) => Promise<unknown> } }).hostChange; const real = hc.decision.bind(hc);
    const fake = (mv: Record<string, unknown>) => async (c: string) => { const d = (await real(c)) as { versions: Record<string, unknown>; main: string }; return { ...d, versions: { ...d.versions, [d.main]: { ...(d.versions[d.main] as object), ...mv } } }; };
    hc.decision = fake({ pending: true, host: 'pending' });
    await expect(A.svc.sealHead(CHAT, fin)).rejects.toThrow(/checking/);
    hc.decision = fake({ host: 'ab'.repeat(16) });
    await expect(A.svc.sealHead(CHAT, fin)).rejects.toThrow(/checking/);
    hc.decision = fake({ host: null, hostEntry: null });
    await expect(A.svc.sealHead(CHAT, fin)).resolves.toBeUndefined();
    hc.decision = real;
    expect(await A.svc.sealOf(CHAT), 'none of the three wrote a seal').toBeNull();
  }, 120_000);

  it('the chat summary says as a LINE number how far the chat is finished (never a count of replies), so a finished chat is not read as cut off mid-reply', async () => {
    const summaryOf = async (d: Dev) => (await (d.svc as unknown as { hostChange: { decision: (c: string) => Promise<{ control: { summary: { lines: number; replyEndLines: number } | null } }> } }).hostChange.decision(CHAT)).control.summary;
    const { A, B } = await two([...done(1), ...done(2)]);
    await W.until(async () => (await summaryOf(B)) !== null, 'B has the summary', 30_000);
    expect(await summaryOf(B)).toMatchObject({ lines: 6, replyEndLines: 6 });
    // the next question is asked and not answered: everything after the finished turns is past the number
    fs.appendFileSync(fileOf(A), Buffer.concat([...done(3), cc.user('question 4', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await summaryOf(B))?.lines === 10, 'B has the newer summary', 60_000);
    const s = (await summaryOf(B))!;
    expect(s.replyEndLines).toBeGreaterThanOrEqual(8);   // through the third reply
    expect(s.replyEndLines).toBeLessThan(s.lines);
  }, 120_000);

  it('a reply that finishes with no turn-time line after it still clears "finished up to here" (the summary does not stay mid-reply)', async () => {
    const summaryOf = async (d: Dev) => (await (d.svc as unknown as { hostChange: { decision: (c: string) => Promise<{ control: { summary: { lines: number; replyEndLines: number } | null } }> } }).hostChange.decision(CHAT)).control.summary;
    const { A, B } = await two([...done(1)]);
    // a reply with no turn-time line, confirmed by the next question, which is then what the summary ends on
    const [q2, r2] = done(2); fs.appendFileSync(fileOf(A), Buffer.concat([q2, r2])); await A.svc.chatFeedPoke();
    const [q3, r3] = done(3); fs.appendFileSync(fileOf(A), q3); await A.svc.chatFeedPoke();
    await W.until(async () => { const s = await summaryOf(B); return !!s && s.replyEndLines < s.lines; }, 'the summary ends on an open question', 60_000);
    fs.appendFileSync(fileOf(A), r3); await A.svc.chatFeedPoke();
    await W.until(async () => { const s = await summaryOf(B); return s?.lines === s?.replyEndLines && s?.lines === 7; }, 'the summary says finished', 30_000);
  }, 120_000);

  it('the app leaves a note of each chat\'s main version beside the store for the audit, and it matches the chat list', async () => {
    const { A } = await two([...done(1)]);
    const f = path.join(A.dir, 'mesh', 'main-versions.json');
    await W.until(() => fs.existsSync(f), 'the note is written', 180_000, 1_000);
    const row = (await rowOf(A))!;
    expect((JSON.parse(fs.readFileSync(f, 'utf8')) as { chats: Record<string, string> }).chats[CHAT]).toBe(row.mainVersion);
  }, 300_000);
});
