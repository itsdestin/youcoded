// Quitting: what leaving the Mesh costs, on the real clock, in each state a person can quit from. The rule: with nothing left to hand over the app closes at once;
// with something finished that the others do not have yet, the quit wait (quit-sync.ts, 3 s at most) and nothing on top.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { waitForSent, warnAtQuit } from '../../src/main/mesh/quit-sync';
import { SendBudget } from '../../src/main/mesh/send-budget';
import { disk, resetDisk } from './support/slow-disk';
import { serviceWorld, type SDev } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { tmp } from './helpers';

vi.setConfig({ testTimeout: 240_000 });
let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { resetDisk(); vi.restoreAllMocks(); await W?.stopAll(); });

const SESSION = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64'; const CHAT = `claude-code:${SESSION}`;
/** Nothing to hand over: quit-sync looks twice, 150 ms apart, and then there is only the closing down. WHY not tighter: a busy test machine. */
const AT_ONCE_MS = 2_500;
/** Something on its way: the 3 s wait, and the same closing down after it. */
const WAITED_MS = 3_000 + AT_ONCE_MS;

const until = (what: string, cond: () => boolean | Promise<boolean>): Promise<void> => vi.waitFor(async () => { if (!(await cond())) throw new Error(what); }, { timeout: 90_000, interval: 50 });

async function pair(o: { files?: boolean; homeA?: string; folderA?: string } = {}): Promise<{ A: SDev; B: SDev; folder: string; file: string; say(text: string): void }> {
  W = serviceWorld(['A', 'B'], { real: true, ...(o.files ? { files: true } : {}) });
  const home = o.homeA ?? tmp('quit-home-'); const folder = o.folderA ?? path.join(home, 'proj'); fs.mkdirSync(folder, { recursive: true });
  const A = await W.boot('A', { homeFolder: home }); const B = await W.boot('B', { homeFolder: os.homedir(), projectIsHere: async (p) => !p.startsWith(folder) });
  await A.svc.createSet(); await W.pair('A', 'B');
  await until('both know both', () => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3);
  const ids = [A.svc.status().deviceId, B.svc.status().deviceId];
  for (const d of [A, B]) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => ids;
  const file = path.join(A.claudeDir, ccProjectSlug(folder), `${SESSION}.jsonl`); fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = { sessionId: SESSION, cwd: folder };
  const turn = (text: string): Buffer => Buffer.concat([cc.user(text, at), nl({ type: 'assistant', uuid: crypto.randomUUID(), ...at, message: { id: `m-${text.slice(0, 8)}`, model: 'claude-sonnet-9', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }), cc.turnDuration()]);
  fs.writeFileSync(file, turn('first'));
  await A.svc.chatFeedPoke();
  await until('B lists the chat', async () => (await B.svc.chats()).some((c) => c.chatId === CHAT));
  await until('A has nothing waiting', () => A.svc.quitPort().waiting() === 0);
  return { A, B, folder, file, say: (text) => fs.appendFileSync(file, turn(text)) };
}

/** The desktop's quit (boot-hook.ts stopMeshForQuit): wait for what is on its way, then stop. */
async function quit(d: SDev, state: string, limitMs: number): Promise<boolean> {
  const from = performance.now();
  const sent = await waitForSent(d.svc.quitPort());
  const waited = performance.now();
  d.svc.appQuitting();
  await d.svc.stop();
  const done = performance.now();
  if (process.env.QUIT_TABLE) fs.appendFileSync(process.env.QUIT_TABLE, `${state} | wait ${Math.round(waited - from)} | stop ${Math.round(done - waited)} | ${sent ? 'sent' : 'not sent'}\n`);
  expect(done - from, `${state}: wait ${Math.round(waited - from)} ms, stop ${Math.round(done - waited)} ms`).toBeLessThan(limitMs);
  return sent;
}

/** This computer's share of the relay's messages is used up (a big copy a moment ago): whatever sends waits for the next 10 s window. */
function allowanceUsedUp(): void {
  for (const k of ['tryMessage', 'tryNews', 'tryBulk', 'tryHold', 'tryAck'] as const) vi.spyOn(SendBudget.prototype, k).mockReturnValue(false);
  for (const k of ['retryInMs', 'ackRetryInMs'] as const) vi.spyOn(SendBudget.prototype, k).mockReturnValue(10_000);
}

describe('quitting does not wait on anything it need not', () => {
  it('idle', async () => { const { A } = await pair(); await quit(A, 'idle', AT_ONCE_MS); });
  it('a reply just finished, the other computer on', async () => {
    const { A, say } = await pair(); say('second');
    expect(await quit(A, 'reply just finished, other on', AT_ONCE_MS)).toBe(true);
  });
  it('a reply just finished, the other computer off', async () => {
    const { A, B, say } = await pair(); await W.stop('B'); void B; say('second');
    await quit(A, 'reply just finished, other off', AT_ONCE_MS);
  });
  it('a chat whose newest lines have not left is marked so, and only until they do', async () => {
    const { A, say } = await pair();
    const fact = async () => (await new MeshDevicesUi(A.svc).chatFacts())?.find((c) => c.chatId === CHAT);
    expect((await fact())?.notSentYet).toBeUndefined();
    const hold = A.carrier.hold.bind(A.carrier); A.carrier.hold = () => Promise.reject(new Error('the relay is silent')); A.carrier.passFilter = () => 'drop';
    say('second');
    await until('the line waits', async () => { await A.svc.chatFeedPoke(); return A.svc.quitPort().waiting() > 0; });
    expect((await fact())?.notSentYet).toBeUndefined();   // just written: a chat being talked in must not flash the mark
    await until('it is marked', async () => (await fact())?.notSentYet === true);
    A.carrier.hold = hold; A.carrier.passFilter = undefined as never;
    await until('it has left', async () => (await fact())?.notSentYet === undefined);
  }, 120_000);
  it('a reply just finished, the relay silent', async () => {
    const { A, say } = await pair();
    A.carrier.hold = () => new Promise(() => undefined);
    A.carrier.passFilter = () => 'drop';
    say('second');
    expect(await quit(A, 'reply just finished, relay silent', WAITED_MS)).toBe(false);
  });
  it('the last window closed (it waited and asked), then the quit: the same lines are not waited for again', async () => {
    const { A, say } = await pair(); A.carrier.hold = () => new Promise(() => undefined); A.carrier.passFilter = () => 'drop'; say('second');
    expect(await waitForSent(A.svc.quitPort())).toBe(false);
    await quit(A, 'quit after the window already waited', AT_ONCE_MS);
  });
  it('idle, the relay silent', async () => {
    const { A } = await pair(); A.carrier.hold = () => new Promise(() => undefined); A.carrier.passFilter = () => 'drop';
    await quit(A, 'idle, relay silent', AT_ONCE_MS);
  });
  it('the other computer asleep: still listed, answers nothing', async () => {
    const { A, B } = await pair(); B.carrier.passFilter = () => 'drop'; A.carrier.passFilter = () => 'drop';
    await quit(A, 'idle, other asleep', AT_ONCE_MS);
  });
  it('a move pressed and unanswered', async () => {
    const { A, B } = await pair(); A.carrier.passFilter = () => 'drop';
    const moving = A.svc.moveChatTo(B.svc.status().deviceId, CHAT, false, undefined, { press: 'press-quit-1' }).catch(() => undefined /* benign: the app is closing under it */);
    await new Promise((r) => setTimeout(r, 500));
    await quit(A, 'move pressed, unanswered', AT_ONCE_MS);
    void moving;
  });
  for (const who of ['the computer asking', 'the computer sending'] as const) it(`the files beside a moving chat under way, quitting ${who}`, async () => {
    const { A, B } = await pair();
    const shot = path.join(A.dir, 'shot.png'); fs.writeFileSync(shot, crypto.randomBytes(30 * 1024 * 1024)); await A.svc.keepAttachments(CHAT, [shot]);
    disk.ms = 20_000;
    const moving = B.svc.moveChatTo(B.svc.status().deviceId, CHAT, false, undefined, { press: 'press-quit-2' }).catch(() => undefined /* benign: the app is closing under it */);
    await new Promise((r) => setTimeout(r, 1_500));
    await quit(who === 'the computer asking' ? B : A, `files under way, ${who}`, AT_ONCE_MS);
    resetDisk(); void moving;
  });
  for (const who of ['the computer copying', 'the computer sending'] as const) it(`a project copy under way, quitting ${who}`, async () => {
    const { A, B, folder } = await pair({ files: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(folder, `f${i}.bin`), crypto.randomBytes(2 * 1024 * 1024));
    await A.svc.shareFolder(folder);
    let copying = false; B.svc.onFetchEvent((e) => { if (e.type === 'progress') copying = true; });
    await until('the answer', async () => (await B.svc.fetchProjectFacts(CHAT)).ok);
    expect(JSON.stringify(await B.svc.fetchProject(CHAT))).toContain('"ok":true');   // (a refusal shows its reason)
    await until('the copy is under way', () => copying);
    await quit(who === 'the computer copying' ? B : A, `project copy under way, ${who}`, AT_ONCE_MS);
  });
  for (const what of ['arrives', 'cannot leave'] as const) it(`a project file saved just before quitting ${what}`, async () => {
    const { A, B, folder } = await pair({ files: true });
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'first words');
    await A.svc.shareFolder(folder);
    await until('the answer', async () => (await B.svc.fetchProjectFacts(CHAT)).ok);
    let done = false; B.svc.onFetchEvent((e) => { if (e.type === 'done') done = true; });
    expect(JSON.stringify(await B.svc.fetchProject(CHAT))).toContain('"ok":true');   // (a refusal shows its reason)
    await until('B has the project', () => done);
    await until('A is quiet', () => A.svc.quitPort().waiting() === 0);
    if (what === 'cannot leave') { A.carrier.hold = () => new Promise(() => undefined); A.carrier.passFilter = () => 'drop'; }
    fs.writeFileSync(path.join(folder, 'last-words.txt'), 'saved just now');
    if (what === 'cannot leave') await until('the folder watch has heard of it', () => A.svc.quitPort().waiting() > 0);
    // settle: once the copy has already gone, nothing says the watch heard of it
    else await new Promise((r) => setTimeout(r, 800));
    const warned = await warnAtQuit(A.svc.quitPort(), 10_000);
    expect(warned).toBe(what === 'arrives' ? false : 'files');
    // (the copy landed in the test run's home, where the next test's copy goes too)
    if (os.homedir().includes('youcoded-vitest-home')) fs.rmSync(path.join(os.homedir(), 'proj'), { recursive: true, force: true });
  }, 200_000);
  it('the relay allowance used up, idle', async () => { const { A } = await pair(); allowanceUsedUp(); await quit(A, 'allowance used up, idle', AT_ONCE_MS); });
  it('the relay allowance used up, a reply just finished', async () => {
    const { A, say } = await pair(); allowanceUsedUp(); say('second'); await quit(A, 'allowance used up, reply just finished', WAITED_MS);
  });
  for (const who of ['the computer asking', 'the computer sending'] as const) it(`the relay allowance used up in the middle of a move with files, quitting ${who}`, async () => {
    const { A, B } = await pair();
    const shot = path.join(A.dir, 'shot.png'); fs.writeFileSync(shot, crypto.randomBytes(20 * 1024 * 1024)); await A.svc.keepAttachments(CHAT, [shot]);
    disk.ms = 3_000;
    const moving = B.svc.moveChatTo(B.svc.status().deviceId, CHAT, false, undefined, { press: 'press-quit-3' }).catch(() => undefined /* benign: the app is closing under it */);
    await new Promise((r) => setTimeout(r, 1_000)); allowanceUsedUp(); await new Promise((r) => setTimeout(r, 1_000));
    await quit(who === 'the computer asking' ? B : A, `allowance used up, move with files, ${who}`, AT_ONCE_MS);
    resetDisk(); void moving;
  });
  for (const who of ['the computer copying', 'the computer sending'] as const) it(`the relay allowance used up in the middle of a project copy, quitting ${who}`, async () => {
    const { A, B, folder } = await pair({ files: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(folder, `f${i}.bin`), crypto.randomBytes(2 * 1024 * 1024));
    await A.svc.shareFolder(folder);
    let copying = false; B.svc.onFetchEvent((e) => { if (e.type === 'progress') copying = true; });
    await until('the answer', async () => (await B.svc.fetchProjectFacts(CHAT)).ok);
    expect(JSON.stringify(await B.svc.fetchProject(CHAT))).toContain('"ok":true');   // (a refusal shows its reason)
    await until('the copy is under way', () => copying);
    allowanceUsedUp(); await new Promise((r) => setTimeout(r, 1_500));
    await quit(who === 'the computer copying' ? B : A, `allowance used up, project copy, ${who}`, AT_ONCE_MS);
  });
});
