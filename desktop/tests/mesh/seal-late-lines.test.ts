// One writer per chat, phase C: what the old holder's file gets AFTER its seal. Exit bookkeeping (last-prompt, ai-title, cost-state, a system line, an attachment with no user content)
// must never make a second version or a "two versions" state; a real message line after the seal becomes one labelled side version and never a new root, lane or chat.
// Run: nice -n 15 npx vitest run tests/mesh/seal-late-lines.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, nl } from '../../src/main/mesh/store/fixtures';
import { repeatedPromptsOf } from '../../src/main/mesh/store/file-messages';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '5c7d2e91-4a3b-4c68-9f0e-1b2a3c4d5e6f';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
// what Claude Code writes when its session exits (none of it is a message)
const exitLines = (): Buffer[] => [cc.bookkeeping('last-prompt'), cc.bookkeeping('cost-state'), cc.title('Another title'), cc.turnDuration(), nl({ type: 'attachment', attachment: { type: 'todo_reminder', content: [] }, sessionId: SESSION })];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);

async function movedTwo(history: Buffer[], afterSeal: Buffer[], when: 'before-takeover' | 'after-takeover') {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(history)); await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === history.length, 'B holds the chat', 20_000);
  // the move: A seals its complete head; B takes over from it
  const fin = (await A.svc.finalTranscriptOf(CHAT))!; await A.svc.sealHead(CHAT, fin);
  await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 20_000);
  const late = async (): Promise<void> => { fs.appendFileSync(fileOf(A), Buffer.concat(afterSeal)); await A.svc.chatFeedPoke(); };
  if (when === 'before-takeover') await late();
  await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, final: fin });
  if (when === 'after-takeover') await late();
  return { A, B };
}
/** The main chat as `d` shows it is exactly what was sealed: every line written before the seal, byte for byte, and nothing written after it.
 *  WHY the turn-time line of the last reply is part of it (5 lines was expected here until the sealed head began to be taken whole): it was written before the seal, it says that reply is finished and how long it took,
 *  and cutting it off made a chat moved on again look one turn short (two-computer run 19c). */
const mainIsTheSealedHead = async (d: Dev, sealed: Buffer[]): Promise<void> => {
  const r = (await rowOf(d))!; const main = r.versions.find((v) => v.version === r.mainVersion)!;
  expect(main.lines, `${d.name}: the main head is the sealed head, not longer and not shorter`).toBe(sealed.length);
  expect(Buffer.concat(await d.svc.chatLines(main.version, 0, main.lines)).toString('utf8').split('\n').filter(Boolean), `${d.name}: line for line`).toEqual(Buffer.concat(sealed).toString('utf8').split('\n').filter(Boolean));
};
const settle = async (A: Dev, B: Dev): Promise<void> => {
  await W.elapse(20_000, 1_000);
  await W.until(async () => { const [a, b] = [await rowOf(A), await rowOf(B)]; return !!a && !!b && a.hostDevice === b.hostDevice && a.hostDeviceName === 'B'; }, 'both show B as host', 60_000, 250);
  await W.inSync(60_000);
};

describe('lines the old holder writes after its seal', () => {
  for (const when of ['before-takeover', 'after-takeover'] as const) {
    it(`exit bookkeeping only (${when}): one version, no side version, on every device`, async () => {
      const { A, B } = await movedTwo([...done(1), ...done(2)], exitLines(), when);
      await settle(A, B);
      for (const d of [A, B]) {
        const r = (await rowOf(d))!;
        expect(r.logicalVersions, `${d.name} lists one version`).toHaveLength(1);
        expect(r.notices.filter((n) => n.row === 'continued-elsewhere' && (n as { discardedUnfinished?: boolean }).discardedUnfinished), `${d.name} says nothing was discarded`).toEqual([]);
      }
    }, 300_000);
  }

  for (const when of ['before-takeover', 'after-takeover'] as const) {
    it(`a real message after the seal (${when}) becomes ONE labelled side version; the main head is the sealed head on every device; nothing is a new root, lane or chat`, async () => {
      const sealed = [...done(1), ...done(2)];
      const { A, B } = await movedTwo(sealed, done(3), when);
      await settle(A, B);
      await W.until(async () => (await rowOf(A))?.logicalVersions.length === 2 && (await rowOf(B))?.logicalVersions.length === 2, 'both list the old holder\'s late reply as a second version', 90_000, 250);
      for (const d of [A, B]) {
        const r = (await rowOf(d))!;
        expect(r.logicalVersions, `${d.name}: the main chat and the old holder's late reply`).toHaveLength(2);
        await mainIsTheSealedHead(d, sealed);
        expect((await d.svc.chats()).filter((x) => x.chatId !== CHAT && x.chatId.includes(SESSION.slice(0, 8))), `${d.name}: no other chat appeared`).toEqual([]);
      }
    }, 300_000);
  }

  // two-computer run 19: the desktop held the chat, the person sent a prompt there 0.4 s after the laptop pressed Continue here, and it was reported twice on the desktop. Claude Code wrote it once; this pins that no part of
  // the move (the seal, the takeover, the labelled side version, either order) writes a second copy of the prompt into ANY device's transcript file, and that the file's own line stays the one Claude Code wrote.
  for (const when of ['before-takeover', 'after-takeover'] as const) {
    it(`a prompt sent on the old holder just as the other device pressed (${when}) is in the holder's own file exactly once, untouched by the move, and in no device's file twice`, async () => {
      const late = [cc.user('LATE-MSG reply exactly LATE-OK', { sessionId: SESSION }), cc.block('hLATE', 'end_turn', 'text', { sessionId: SESSION }), cc.bookkeeping('last-prompt')];
      const { A, B } = await movedTwo([...done(1), ...done(2)], late, when);
      const heldFile = fs.readFileSync(fileOf(A));                                // what Claude Code wrote on the holder, before anything else happens
      await settle(A, B);
      expect(fs.readFileSync(fileOf(A)).equals(heldFile), 'the move never rewrites the old holder\'s own file').toBe(true);
      for (const d of [A, B]) {
        for (const f of fs.readdirSync(d.claudeDir, { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.jsonl'))) {
          expect(await repeatedPromptsOf(path.join(d.claudeDir, f)), `${d.name}: ${f} holds no prompt twice`).toBe(0);
        }
      }
      const once = fs.readFileSync(fileOf(A), 'utf8').split('\n').filter((l) => l.includes('"type":"user"') && l.includes('LATE-MSG'));
      expect(once, 'the holder\'s file has the late prompt once as a user line').toHaveLength(1);
    }, 300_000);
  }

  // Destin, Dec 17: a prompt the old holder's person sent AFTER the seal and then stopped (cut-off reply, interrupt line) is not shown nowhere: it is kept like a late finished reply
  for (const when of ['before-takeover', 'after-takeover'] as const) {
    it(`a late STOPPED prompt (${when}) is kept on every device (the labelled side version), never lost, and never moves the main head`, async () => {
      const stopped = [cc.user('late stopped question', { sessionId: SESSION }), cc.block('hLS', null, 'text', { sessionId: SESSION }), cc.interrupt()];
      const sealed = [...done(1), ...done(2)];
      const { A, B } = await movedTwo(sealed, stopped, when);
      await settle(A, B);
      await W.until(async () => (await rowOf(A))?.logicalVersions.length === 2 && (await rowOf(B))?.logicalVersions.length === 2, 'both list the late stopped prompt as a second version', 90_000, 250);
      for (const d of [A, B]) await mainIsTheSealedHead(d, sealed);
    }, 300_000);
  }

  // review round 2: the first late reply made the side version, and a second one written afterwards stayed outside it
  it('a SECOND finished late reply, written after the first was already kept, is kept in the same side version (every finished late reply ends up in it)', async () => {
    const { A, B } = await movedTwo([...done(1), ...done(2)], done(3), 'after-takeover');
    await settle(A, B);
    const upTo = async (d: Dev): Promise<number> => { const dec = await (d.svc as unknown as { hostChange: { decision: (c: string) => Promise<{ versions: Record<string, { tail?: boolean; upTo?: number }> }> } }).hostChange.decision(CHAT); return Math.max(0, ...Object.values(dec.versions).filter((v) => v.tail).map((v) => v.upTo ?? 0)); };
    await W.until(async () => (await upTo(A)) > 0 && (await upTo(B)) > 0, 'both list the first late reply as a side version', 90_000, 250);
    const first = await upTo(A);
    fs.appendFileSync(fileOf(A), Buffer.concat(done(4))); await A.svc.chatFeedPoke();             // the old holder finishes ANOTHER reply
    await W.until(async () => (await upTo(A)) > first && (await upTo(B)) > first, 'the side version grows to hold the second late reply on both devices', 90_000, 250);
    for (const d of [A, B]) expect((await rowOf(d))!.logicalVersions, `${d.name}: still the chat and ONE side version`).toHaveLength(2);
  }, 400_000);
});
