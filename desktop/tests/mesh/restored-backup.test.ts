// An older copy of a device's whole profile is put back (a restored backup). Its chat files are old or missing while the Mesh brings the
// newer lines back to it. What it holds goes into the chat's file before a start, so an old file never becomes a second version by itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '5e2d7a10-3b4c-4d5e-8f90-1a2b3c4d5e6f';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const found = (d: Dev): string | undefined => fs.readdirSync(d.claudeDir).map((p) => path.join(d.claudeDir, p, `${SESSION}.jsonl`)).find((f) => fs.existsSync(f));
/** The chat's file wherever it is (a file written again goes to the folder of the chat's project), else where a new chat starts. */
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return found(d) ?? path.join(dir, `${SESSION}.jsonl`); };
const turn = (word: string): Buffer => Buffer.concat([cc.user(word, { sessionId: SESSION, cwd: os.tmpdir() }), cc.block(`r-${word}`, 'end_turn', 'text', { sessionId: SESSION })]);
const row = async (d: Dev) => (await d.svc.chats()).find((x) => x.chatId === CHAT);
/** `d` lists the chat with that many lines, and has heard from the others who runs it. */
const holds = (d: Dev, lines: number) => W.until(async () => { const r = await row(d); return r?.lines === lines && !!r.hostDeviceName; }, `${d.name} holds ${lines} lines`, 60_000);

async function pairUp() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  return { A, B };
}
async function say(on: Dev, word: string): Promise<void> { fs.appendFileSync(fileOf(on), turn(word)); await on.svc.chatFeedPoke(); }
/** Stop a device, keep a copy of its whole folder, start it again. */
async function backup(n: string): Promise<{ copy: string; dev: Dev }> {
  await W.stop(n); const copy = path.join(tmp('backup-'), 'b'); fs.cpSync(W.dirs[n], copy, { recursive: true, preserveTimestamps: true });
  return { copy, dev: await W.boot(n) };
}
async function putBack(n: string, copy: string): Promise<Dev> {
  await W.stop(n); fs.rmSync(W.dirs[n], { recursive: true }); fs.cpSync(copy, W.dirs[n], { recursive: true, preserveTimestamps: true });
  return W.boot(n);
}
/** The app's resume: the files come back first, then the program adds a message to the chat's file. */
async function resumeAndSay(on: Dev, word: string): Promise<string> {
  bindMoveHost({ hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => ({ windowId: null }), canStart: async () => null, startSession: async () => true });
  await on.svc.restoreBeforeStart(CHAT);
  const before = fs.readFileSync(fileOf(on), 'utf8');
  await say(on, word);
  return before;
}

describe('an older copy of the whole profile is put back', () => {
  it('the newer messages go into the chat file before it resumes, and typing on makes no second version', async () => {
    const first = await pairUp(); const { B } = first; let A = first.A;
    await say(A, 'alpha'); await holds(B, 2);
    const b = await backup('A'); A = b.dev;
    await say(A, 'newer'); await holds(B, 4);
    for (const round of [1, 2]) {
      A = await putBack('A', b.copy);
      await holds(A, 4 + 2 * (round - 1));
      const seen = await resumeAndSay(A, `after-${round}`);
      expect(seen).toContain('newer');
      await holds(B, 4 + 2 * round);
      expect((await row(B))?.versions.length, 'still one version').toBe(1);
    }
  }, 240_000);

  it('a chat started after the copy was made has its file written again when its own device resumes it', async () => {
    const first = await pairUp(); const { B } = first; let A = first.A;
    const b = await backup('A'); A = b.dev;
    await say(A, 'alpha'); await holds(B, 2);
    A = await putBack('A', b.copy);
    expect(found(A)).toBeUndefined();
    await holds(A, 2);
    const seen = await resumeAndSay(A, 'after');
    expect(seen).toContain('alpha');
    await holds(B, 4);
    expect((await row(B))?.versions.length).toBe(1);
  }, 240_000);

  it('with the other device off at the start, words written on both sides make one second version and no more', async () => {
    const first = await pairUp(); const { B } = first; let A = first.A;
    await say(A, 'alpha'); await holds(B, 2);
    const b = await backup('A'); A = b.dev;
    await say(A, 'newer'); await holds(B, 4);
    B.carrier.setOnline(false);
    A = await putBack('A', b.copy);
    await resumeAndSay(A, 'offline-words');
    B.carrier.setOnline(true);
    await W.until(async () => (await row(B))?.versions.length === 2, 'the two histories are both kept', 120_000, 500);
    await W.inSync();
    await resumeAndSay(A, 'later-words'); await W.inSync(); await W.elapse(30_000, 1_000);
    expect((await row(A))?.versions.length).toBe(2);
    expect((await row(B))?.versions.length).toBe(2);
  }, 240_000);
});
