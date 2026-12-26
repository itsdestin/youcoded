// A project copied to a second computer lands at ANOTHER path (its own home folder). A chat started on EITHER side must continue on the other. Real services and the real copy.
// WHY not in random-moves-sim.ts: there one folder exists on every simulated computer and every chat is started on the first one, so no chat ever names a folder the other computer keeps elsewhere.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { MeshService } from '../../src/main/mesh/service';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { cc } from './support/store/fixtures';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await W.until(() => done, what, 120_000); return v; }

/** A shares a project that B then copies. `kept[n]` is where that computer keeps it: the two share one disk, so each is told only its own folder exists. */
async function copied() {
  W = serviceWorld(['A', 'B'], { files: true });
  const homeA = tmp('homeA-'); const folderA = path.join(homeA, `proj-${crypto.randomBytes(4).toString('hex')}`); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
  const kept: Record<string, string> = { A: folderA };
  const boot = async (n: string, homeFolder: string): Promise<SDev> => {
    let svc: MeshService | null = null;
    const here = async (recorded: string): Promise<boolean> => { const p = svc ? await svc.localProjectFolder(recorded) : recorded; return !!p && !!kept[n] && p.startsWith(kept[n]) && fs.existsSync(p); };
    const d = await W.boot(n, { homeFolder, projectWatch: WATCH, projectIsHere: here });
    svc = d.svc;
    (d.svc as unknown as { projectIsHereFor: typeof here }).projectIsHereFor = here;
    return d;
  };
  const A = await boot('A', homeA); const B = await boot('B', os.homedir());
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const online = (svc: MeshService, others: string[]): void => { (svc as unknown as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => others; };
  online(A.svc, [B.svc.status().deviceId]); online(B.svc, [A.svc.status().deviceId]);
  const start = async (on: SDev, inside = ''): Promise<string> => {
    const session = crypto.randomUUID(); const chat = `claude-code:${session}`; const cwd = path.join(kept[on.name], inside); fs.mkdirSync(cwd, { recursive: true }); if (inside) fs.writeFileSync(path.join(cwd, 'page.html'), 'x\n');
    const file = path.join(on.claudeDir, ccProjectSlug(cwd), `${session}.jsonl`); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([cc.user('q', { sessionId: session, cwd }), cc.block('c1', 'end_turn', 'text', { sessionId: session }), cc.turnDuration()]));
    await on.svc.chatFeedPoke();
    const other = on === A ? B : A;
    await W.until(async () => (await other.svc.chats()).find((x) => x.chatId === chat)?.lines === 3, 'the other computer holds the chat', 60_000);
    await W.inSync(60_000);
    return chat;
  };
  await A.svc.shareFolder(folderA);
  const first = await start(A);
  const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
  const facts = await settle(B.svc.fetchProjectFacts(first), 'the answer to the confirmation'); if (!facts.ok) throw new Error(JSON.stringify(facts));
  kept.B = facts.facts.destination;
  const went = await settle(B.svc.fetchProject(first), 'the start'); expect(went).toMatchObject({ ok: true });
  await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
  expect(events.find((e) => e.type === 'failed')).toBeUndefined();
  expect(kept.B).not.toBe(folderA);
  /** "Continue here" on `on`, the other computer switched off. */
  const takeOver = (on: SDev, chat: string) => { online(on.svc, []); return settle(new MeshDevicesUi(on.svc).continueHere({ chatId: chat }), 'Continue here answers'); };
  return { A, B, first, start, takeOver };
}

describe('a project kept at different paths on two computers', () => {
  it('a chat started where the project came from continues on the computer that copied it', async () => {
    const { B, first, takeOver } = await copied();
    expect(await takeOver(B, first)).toMatchObject({ ok: true });
  });
  it('a chat started on the computer that copied it continues where the project came from', async () => {
    const { A, B, start, takeOver } = await copied();
    const chat = await start(B);
    expect(await takeOver(A, chat)).toMatchObject({ ok: true });
  });
  it('a chat in a folder inside the project continues there too, at the same place inside this computer\'s copy', async () => {
    const { A, B, start, takeOver } = await copied();
    const chat = await start(B, 'web');
    await W.until(async () => fs.existsSync(path.join(await A.svc.localProjectFolder((await A.svc.chats()).find((x) => x.chatId === chat)!.project!), '.')), 'the folder is there on A', 60_000);
    expect(await takeOver(A, chat)).toMatchObject({ ok: true });
  });
  it('a chat from before the project was shared is named once it is, also for a computer that shares its OWN folder (no copy, so no recorded translation)', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const ID = 'proj-named';
    const marked = (): string => { const d = path.join(tmp('named-'), 'garden'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true }); fs.writeFileSync(path.join(d, '.youcoded', 'mesh-files', 'owner'), `mesh-files\nproject: ${ID}\n`); return d; };
    const A = await W.boot('A', {}); const B = await W.boot('B', {});
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const onA = marked(); const onB = marked();
    const session = crypto.randomUUID(); const file = path.join(A.claudeDir, ccProjectSlug(onA), `${session}.jsonl`); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([cc.user('q', { sessionId: session, cwd: onA }), cc.block('c1', 'end_turn', 'text', { sessionId: session }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((x) => x.chatId === `claude-code:${session}`)?.lines === 3, 'B holds the chat', 60_000);
    await A.svc.shareFolder(onA);
    await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, onB); await B.svc.shareFolder(onB);
    await W.until(async () => (await B.svc.localProjectFolder(onA)) === fs.realpathSync(onB), 'B learns which project the chat is in', 60_000);
  });
});
