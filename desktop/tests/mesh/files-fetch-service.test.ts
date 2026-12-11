// "Copy this chat's project to this device" through the REAL services (two devices, in-memory relay, real git): A shares a folder, B holds the chat but not the folder, B asks, the project
// arrives over the live lane, is published by one rename, and continuous two-way sync is switched on for it (an edit on either side reaches the other).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { cc } from '../../src/main/mesh/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const SESSION = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64'; const CHAT = `claude-code:${SESSION}`;

async function setup() {
  W = serviceWorld(['A', 'B'], { files: true });
  // WHY the seam on B: the two devices share one disk, so "the folder is not here" is told by B's own seam
  const A = await W.boot('A', { homeFolder: os.homedir() }); const B = await W.boot('B', { homeFolder: os.homedir(), projectIsHere: async (p) => !p.startsWith(folderA) && p !== os.homedir() && fs.existsSync(p) });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const aFile = path.join(A.claudeDir, ccProjectSlug(folderA), `${SESSION}.jsonl`); fs.mkdirSync(path.dirname(aFile), { recursive: true });
  fs.writeFileSync(aFile, Buffer.concat([cc.user('q', { sessionId: SESSION, cwd: folderA }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await B.svc.chats()).find((x) => x.chatId === CHAT), 'B lists the chat', 20_000);
  const online = [B.svc.status().deviceId]; (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => online;
  const onA = [A.svc.status().deviceId]; (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => onA;
  return { A, B };
}
/** Let the world run (its relay and clock) while a call that waits for the other device is in flight. */
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await W.until(() => done, what, 120_000); return v; }
let folderA = '';
beforeEach(() => { folderA = path.join(tmp('fetch-svc-'), 'proj'); });   // a fresh folder for every test (a project folder keeps its hidden history)

describe('copy a chat\'s project through two real services', () => {
  it('B asks, the project arrives, sync is on for it, and edits go both ways', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); fs.writeFileSync(path.join(folderA, '.env'), 'SECRET=1');
    const { A, B } = await setup();
    const pa = await A.svc.shareFolder(folderA);
    expect(A.svc.projectShared(folderA)).toBe(true);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the answer to the confirmation');
    expect(facts.ok).toBe(true); if (!facts.ok) return;
    expect(facts.facts.files).toBe(1); expect(facts.facts.stays.map((s) => s.path)).toEqual(['.env']);
    const dest = facts.facts.destination; expect(dest.startsWith(os.homedir())).toBe(true);
    const started = await settle(B.svc.fetchProject(CHAT), 'the start'); expect(started.ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('from A\n'); expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(B.svc.projectShared(dest)).toBe(true);                                           // sync is on for it on this device
    expect(await B.svc.localProjectFolder(folderA)).toBe(dest);                             // and the chat's recorded folder means this place
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'edit on A\n');
    const pb = B.svc.sharedProject(dest)!; expect(pb).not.toBeNull();
    await W.until(async () => { await pa.pump(); await pb.pump(); return fs.existsSync(path.join(dest, 'later.txt')); }, 'a later edit on A reaches B', 120_000, 500);
    fs.writeFileSync(path.join(dest, 'back.txt'), 'edit on B\n');
    await W.until(async () => { await pb.pump(); await pa.pump(); return fs.existsSync(path.join(folderA, 'back.txt')); }, 'an edit on B reaches A (two-way, no divergence)', 120_000, 500);
  });

  it('is unavailable (holder-offline) while the only device that has the project is off', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x');
    const { A, B } = await setup(); await A.svc.shareFolder(folderA);
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [];
    expect(await settle(B.svc.fetchProject(CHAT), 'the refusal')).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
  });

  it('the other device turns sync on and the holder shares it THEN (nothing shared beforehand); looking changes nothing there; edits go both ways', async () => {
    folderA = path.join(path.dirname(folderA), 'unshared-proj');                   // its own name: the earlier test's copy already took proj in this test run's home folder
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); fs.writeFileSync(path.join(folderA, '.env'), 'SECRET=1');
    const { A, B } = await setup();
    expect(A.svc.projectShared(folderA)).toBe(false);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the answer to the confirmation');
    expect(facts, JSON.stringify(facts)).toMatchObject({ ok: true }); if (!facts.ok) return;
    expect(facts.facts.files).toBe(1); expect(facts.facts.stays.map((s) => s.path)).toEqual(['.env']);
    // the confirmation alone: not shared, and not a single file written into the person's project
    expect(A.svc.projectShared(folderA)).toBe(false); expect(fs.existsSync(path.join(folderA, '.youcoded'))).toBe(false);
    const dest = facts.facts.destination;
    expect((await settle(B.svc.fetchProject(CHAT), 'the start')).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect(A.svc.projectShared(folderA)).toBe(true); expect(B.svc.projectShared(dest)).toBe(true);   // both devices have it registered now
    expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('from A\n');
    const pa = A.svc.sharedProject(folderA)!; const pb = B.svc.sharedProject(dest)!;
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'edit on A\n');
    await W.until(async () => { await pa.pump(); await pb.pump(); return fs.existsSync(path.join(dest, 'later.txt')); }, 'a later edit on A reaches B', 120_000, 500);
    fs.writeFileSync(path.join(dest, 'back.txt'), 'edit on B\n');
    await W.until(async () => { await pb.pump(); await pa.pump(); return fs.existsSync(path.join(folderA, 'back.txt')); }, 'an edit on B reaches A', 120_000, 500);
  });

  it('a holder will not share the home folder, a drive root, a folder above home, a hidden folder under home, the app\'s own data, or anything overlapping a shared project', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x');
    const { A } = await setup(); await A.svc.shareFolder(folderA);
    const home = os.homedir(); const root = path.parse(home).root;
    const ud = (A.svc as unknown as { o: { userData: string } }).o.userData;
    expect(A.svc.shareRefusal(home)).toBe('home'); expect(A.svc.shareRefusal(root)).toBe('root'); expect(A.svc.shareRefusal(path.dirname(home))).toBe('home');
    expect(A.svc.shareRefusal(path.join(home, '.config', 'thing'))).toBe('hidden'); expect(A.svc.shareRefusal(path.join(home, 'Documents', '.hidden', 'p'))).toBe('hidden');
    expect(A.svc.shareRefusal(ud)).toBe('app-data'); expect(A.svc.shareRefusal(path.join(ud, 'talk-only', 'x'))).toBe('app-data');
    expect(A.svc.shareRefusal(path.join(folderA, 'inner'))).toBe('overlap'); expect(A.svc.shareRefusal(path.dirname(folderA))).toBe('overlap');
    expect(A.svc.shareRefusal(path.join(home, 'Documents', 'Thesis'))).toBeNull();
  });

  it('a chat whose project is the holder\'s home folder is refused by name (holder-cannot-share) and nothing is shared or written', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x');
    const { A, B } = await setup();
    const S2 = '9a8b7c6d-1111-4222-8333-444455556666'; const C2 = `claude-code:${S2}`; const home = os.homedir();
    const f2 = path.join(A.claudeDir, ccProjectSlug(home), `${S2}.jsonl`); fs.mkdirSync(path.dirname(f2), { recursive: true });
    fs.writeFileSync(f2, Buffer.concat([cc.user('q', { sessionId: S2, cwd: home }), cc.block('c1', 'end_turn', 'text', { sessionId: S2 }), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.until(async () => !!(await B.svc.chats()).find((x) => x.chatId === C2), 'B lists the second chat', 20_000);
    expect(await settle(B.svc.fetchProjectFacts(C2), 'the answer')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share' } });
    expect(A.svc.projectShared(home)).toBe(false); expect(fs.existsSync(path.join(home, '.youcoded'))).toBe(false);
  });
});
