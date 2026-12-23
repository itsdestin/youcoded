// How far a chat's summary says it is finished: what a move and the list read to tell a cut-off reply from a finished one. Real services, virtual clock.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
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

describe('how far a chat is finished', () => {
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

});
