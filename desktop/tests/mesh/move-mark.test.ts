// After a chat moves, the assistant is told once and the person sees where it moved. Both come from the takeover entry: nothing new is recorded.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, native, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b45';
type Kind = 'claude-code' | 'native';
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const talk: Record<Kind, () => Buffer[]> = {
  'claude-code': () => [cc.user('question 1', { sessionId: SESSION }), cc.block('h1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()],
  native: () => [nl({ v: 1, sessionId: SESSION, cwd: '/synthetic/project', createdAt: 1 }), native.user('question 1'), native.text('answer 1'), native.complete()],
};
const said = (kind: Kind, text: string): Buffer => (kind === 'claude-code' ? cc.user(text, { sessionId: SESSION }) : native.user(text));
const uuidOf = (line: Buffer): string => (JSON.parse(line.toString('utf8')) as { uuid: string }).uuid;

async function twoDevices(kind: Kind) {
  const chat = `${kind}:${SESSION}`;
  W = serviceWorld(['A', 'B']);
  const off = { chatInUse: () => false };
  const A = await W.boot('A', off); const B = await W.boot('B', off);
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 90_000);
  const fileOf = (d: Dev) => path.join(kind === 'native' ? d.nativeDir : d.claudeDir, '-synthetic-project', `${SESSION}.jsonl`);
  const lines = talk[kind]();
  fs.mkdirSync(path.dirname(fileOf(A)), { recursive: true }); fs.writeFileSync(fileOf(A), Buffer.concat(lines));
  await A.svc.chatFeedPoke();
  const row = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === chat);
  await W.until(async () => (await row(B))?.lines === lines.length, 'B holds it all', 30_000);
  const move = async (to: Dev, from: Dev) => {
    await to.svc.takeOver(chat, { reason: 'chip' });
    await W.until(async () => (await row(from))?.hostDevice === to.svc.status().deviceId && (await row(to))?.state === 'ok', 'both know the move', 60_000);
    await W.quiet();
  };
  const say = async (d: Dev, text: string) => {
    fs.mkdirSync(path.dirname(fileOf(d)), { recursive: true });
    const had = fs.existsSync(fileOf(d)) ? fs.readFileSync(fileOf(d)) : Buffer.concat(lines);
    fs.writeFileSync(fileOf(d), Buffer.concat([had, said(kind, text)])); await d.svc.chatFeedPoke(); await W.quiet();
  };
  return { chat, A, B, lines, move, say };
}

describe('what a move leaves in the chat', () => {
  for (const kind of ['claude-code', 'native'] as Kind[]) {
    it(`${kind}: the note is due on the new device until something is said, and the mark sits after the last message`, async () => {
      const w = await twoDevices(kind);
      expect(await w.A.svc.moveNote(w.chat)).toBeNull();
      expect(await w.A.svc.moveMarks(w.chat)).toEqual([]);
      await w.move(w.B, w.A);
      expect(await w.B.svc.moveNote(w.chat)).toMatch(/^This chat has moved to .+ It was running on .+ stay changed there\./);
      expect(await w.A.svc.moveNote(w.chat)).toBeNull();
      const marks = await w.B.svc.moveMarks(w.chat);
      expect(marks).toHaveLength(1);
      expect(marks[0].afterUuid).toBe(uuidOf(w.lines[kind === 'native' ? 2 : 1]));
      expect(marks[0].words).toMatch(/^Continued on .+\. If .+ was mid-reply, files it changed stay changed\.$/);
      await w.say(w.B, 'said after the move');
      expect(await w.B.svc.moveNote(w.chat)).toBeNull();
    }, 120_000);
  }
  it('two moves in a row: one note, naming the latest; both marks are kept', async () => {
    const w = await twoDevices('claude-code');
    await w.move(w.B, w.A); await w.move(w.A, w.B);
    const note = await w.A.svc.moveNote(w.chat);
    expect(note?.match(/This chat has moved/g)).toHaveLength(1);
    expect(await w.B.svc.moveNote(w.chat)).toBeNull();
    expect(await w.A.svc.moveMarks(w.chat)).toHaveLength(2);
  }, 120_000);
});
