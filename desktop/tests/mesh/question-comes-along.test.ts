// The person's own message never ends up on no screen: when a device drops off without sealing and "Continue here" is pressed, the question comes along and the unfinished reply does not. If the old device finishes that reply
// later, it comes back as the labelled second version, like any late lines. Real services on a virtual clock. Run: nice -n 15 npx vitest run tests/mesh/question-comes-along.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, native } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '7d1b4c22-5e90-4a3f-8b17-2c9a6f04d5e1';
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const s = { sessionId: SESSION };

interface Kind {
  runtime: 'claude-code' | 'native'; chat: string;
  /** One finished turn. */ done: () => Buffer[];
  ask: (text: string) => Buffer;
  /** What is there of the reply when the device drops off. */ partial: Array<[string, () => Buffer[]]>;
  /** What the old device writes when it finishes the reply. */ finish: () => Buffer[];
}
const claude: Kind = {
  runtime: 'claude-code', chat: `claude-code:${SESSION}`,
  done: () => [cc.user('question one', s), cc.block('h1', 'end_turn', 'text', s), cc.turnDuration()],
  ask: (t) => cc.user(t, s),
  partial: [
    ['some of the reply', () => [cc.block('h2', null, 'text', s)]],
    ['a tool call still running', () => [cc.block('h2', 'tool_use', 'tool_use', s)]],
    ['a tool call answered, the reply not finished', () => [cc.block('h2', 'tool_use', 'tool_use', s), cc.toolResult()]],
    ['nothing yet', () => []],
  ],
  finish: () => [cc.block('h9', 'end_turn', 'text', { ...s, marker: 'FINISHED-LATER' }), cc.turnDuration()],
};
const own: Kind = {
  runtime: 'native', chat: 'native:s-1',
  done: () => [native.header(), native.user('question one'), native.text('answer one'), native.complete()],
  ask: (t) => native.user(t),
  partial: [['some of the reply', () => [native.text('half')]], ['a tool call still running', () => [native.toolUse()]], ['nothing yet', () => []]],
  finish: () => [native.text('FINISHED-LATER'), native.complete()],
};

const fileOf = (d: Dev, k: Kind): string => {
  const dir = path.join(k.runtime === 'native' ? d.nativeDir : d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${k.chat.slice(k.chat.indexOf(':') + 1)}.jsonl`);
};
const rowOf = async (d: Dev, k: Kind) => (await d.svc.chats()).find((r) => r.chatId === k.chat);
const textOf = async (d: Dev, version: string, lines: number): Promise<string> => Buffer.concat(await d.svc.chatLines(version, 0, lines)).toString('utf8');
const mainOf = async (d: Dev, k: Kind): Promise<string> => { const r = (await rowOf(d, k))!; const v = r.versions.find((x) => x.version === r.mainVersion)!; return textOf(d, v.version, v.lines); };

/** A asks, the reply gets as far as `lines`, A drops off, B presses "Continue here". */
async function droppedOff(k: Kind, questions: string[], lines: Buffer[]) {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  const history = [...k.done(), ...questions.map(k.ask), ...lines];
  fs.writeFileSync(fileOf(A, k), Buffer.concat(history)); await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B, k))?.lines === history.length, 'B holds the chat', 20_000);
  await W.inSync(60_000);
  A.carrier.setOnline(false);
  await B.svc.takeOver(k.chat, { reason: 'host-offline', knowing: true });
  return { A, B };
}
/** The old device finishes the reply and comes back: afterwards both show B's chat (cut after the question) and ONE second version holding the finished reply. */
async function finishesLater(k: Kind, A: Dev, B: Dev, questions: string[]): Promise<void> {
  fs.appendFileSync(fileOf(A, k), Buffer.concat(k.finish())); await A.svc.chatFeedPoke();
  A.carrier.setOnline(true);
  await W.until(async () => (await rowOf(A, k))?.logicalVersions.length === 2 && (await rowOf(B, k))?.logicalVersions.length === 2, 'both list the late reply as a second version', 180_000, 500);
  await W.inSync(60_000);
  for (const d of [A, B]) {
    const main = await mainOf(d, k);
    for (const q of questions) expect(main, `${d.name}: the question is in the chat`).toContain(q);
    expect(main, `${d.name}: the unfinished reply did not cross`).not.toContain('FINISHED-LATER');
    const r = (await rowOf(d, k))!;
    const others = await Promise.all(r.versions.filter((v) => v.version !== r.mainVersion).map((v) => textOf(d, v.version, v.lines)));
    expect(others.some((t) => t.includes('FINISHED-LATER') && questions.every((q) => t.includes(q))), `${d.name}: the finished reply is in the second version, with its question`).toBe(true);
    expect(r.deleted).toBe(false);
  }
}
/** The old device never comes back: B's chat is what was finished plus the question, with nothing of the reply. */
async function neverReturns(k: Kind, B: Dev, questions: string[], lines: Buffer[]): Promise<void> {
  await W.elapse(30_000, 1_000);
  const want = Buffer.concat([...k.done(), ...questions.map(k.ask)]).toString('utf8').split('\n').filter(Boolean).length;
  const r = (await rowOf(B, k))!;
  expect(r.versions.find((v) => v.version === r.mainVersion)!.lines, 'cut right after the question').toBe(want);
  const main = await mainOf(B, k);
  for (const q of questions) expect(main).toContain(q);
  for (const l of lines) expect(main).not.toContain(l.toString('utf8').trim());
  expect(r.logicalVersions).toHaveLength(1);
}

for (const k of [claude, own]) {
  describe(`${k.runtime}: a device drops off without sealing`, () => {
    for (const [name, partial] of k.partial) {
      it(`${name}: the old device finishes later`, async () => {
        const lines = partial(); const { A, B } = await droppedOff(k, ['question two'], lines);
        await finishesLater(k, A, B, ['question two']);
      }, 300_000);
      it(`${name}: the old device never returns`, async () => {
        const lines = partial(); const { B } = await droppedOff(k, ['question two'], lines);
        await neverReturns(k, B, ['question two'], lines);
      }, 300_000);
    }
    // the other order: the old device is back and has heard before its reply finishes (it was asleep mid-reply, and wrote the rest on waking)
    it('the old device comes back first and finishes the reply after that', async () => {
      const lines = k.partial[0][1](); const { A, B } = await droppedOff(k, ['question two'], lines);
      A.carrier.setOnline(true);
      await W.until(async () => (await rowOf(A, k))?.hostDeviceName === 'B', 'A has heard that B runs the chat', 120_000, 500);
      await W.elapse(30_000, 1_000);
      await finishesLater(k, A, B, ['question two']);
    }, 300_000);
    it('two questions in a row, then some of a reply: both come along', async () => {
      const lines = k.partial[0][1](); const asked = ['question two', 'question three'];
      const { A, B } = await droppedOff(k, asked, lines);
      await neverReturns(k, B, asked, lines);
      await finishesLater(k, A, B, asked);
    }, 300_000);
  });
}
