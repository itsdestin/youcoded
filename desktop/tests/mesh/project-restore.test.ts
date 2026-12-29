// A synced project whose folder is gone from one computer: "Restore" copies it back to where it was, "Locate folder" takes it up where it went. Real services, virtual clock, two devices.
// The promise tested: a missing or empty folder is never read as "everything deleted", and nothing is joined with a folder that is not this project without a yes.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
import { defaultProjectFolder } from '../../src/main/mesh/transcript-place';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
const live = (cond: () => boolean | Promise<boolean>, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 90_000, interval: 300 });
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await W.until(() => done, what, 120_000); return v; }
const names = (f: string): string[] => fs.readdirSync(f).filter((n) => n !== '.youcoded').sort();

// A holds the project under its own home and B copies it from there. A test then moves B's copy somewhere A's layout would never suggest, so "back to where it was" is told apart from the usual place.
async function setup() {
  W = serviceWorld(['A', 'B'], { files: true });
  const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true });
  fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(folderA, 'b.txt'), 'two\n');
  const homeB = tmp('homeB-');
  const listed: string[] = [];
  const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
  const B = await W.boot('B', { homeFolder: homeB, projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && fs.existsSync(p), listProject: async (f) => { listed.push(f); return null; }, listedFolders: () => listed, syncedProjects: async () => ({ on: [], off: [] }), oldSyncTwoWay: async () => false, unlistProject: (f) => { const i = listed.indexOf(f); if (i >= 0) listed.splice(i, 1); } });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
  (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
  await A.svc.shareFolder(folderA);
  const ids = JSON.parse(fs.readFileSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> };
  const id = Object.keys(ids.projects)[0];
  const first = await copyHere({ B, id });
  const folderB = first.destination;
  return { A, B, id, folderA, folderB, homeB, listed };
}
/** The person's press: what the facts say, then the copy to its end. */
async function copyHere(s: { B: Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>; id: string }): Promise<{ destination: string }> {
  await settle(s.B.svc.otherProjects(), 'the list of projects elsewhere');
  const events: FetchEvent[] = []; const stop = s.B.svc.onFetchEvent((e) => events.push(e));
  const facts = await settle(s.B.svc.fetchProjectFacts(`project:${s.id}`), 'the facts');
  if (!facts.ok) throw new Error(`refused: ${facts.failure.reason}`);
  expect((await settle(s.B.svc.fetchProject(`project:${s.id}`), 'the press')).ok).toBe(true);
  await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
  stop();
  expect(events.find((e) => e.type === 'failed')).toBeUndefined();
  expect(events.at(-1)).toMatchObject({ type: 'done', syncing: true });
  return { destination: facts.facts.destination };
}

describe('Restore', () => {
  it('puts the files back where they were; what was deleted elsewhere meanwhile stays deleted, what is newer arrives, and nothing is removed on either side', async () => {
    const s = await setup();
    const mine = path.join(s.homeB, 'elsewhere', 'mine'); fs.mkdirSync(path.dirname(mine)); fs.renameSync(s.folderB, mine);
    await W.elapse(150_000, 10_000);
    expect((await settle(s.B.svc.locateProject(s.id, mine), 'locate')).ok).toBe(true);
    s.folderB = fs.realpathSync(mine);
    await W.elapse(30_000, 5_000);
    fs.rmSync(s.folderB, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    await W.elapse(150_000, 10_000);
    fs.writeFileSync(path.join(s.folderA, 'newer.txt'), 'n\n'); fs.rmSync(path.join(s.folderA, 'a.txt'));
    await W.elapse(60_000, 5_000);
    expect(names(s.folderA)).toEqual(['b.txt', 'newer.txt']);   // the missing folder removed nothing
    expect(fs.existsSync(s.folderB)).toBe(false);               // and nothing came back by itself
    expect((await copyHere(s)).destination).toBe(s.folderB);
    await W.elapse(60_000, 5_000);
    expect(names(s.folderB)).toEqual(['b.txt', 'newer.txt']);
    expect(names(s.folderA)).toEqual(['b.txt', 'newer.txt']);
    fs.writeFileSync(path.join(s.folderB, 'back.txt'), 'b\n');
    await live(() => fs.existsSync(path.join(s.folderA, 'back.txt')), 'it is in step again');
  });
});

describe('Restore on the computer that shared it first', () => {
  // A sees the folder B keeps its copy in as a folder that exists (the two test computers share one disk; two real ones can have a folder at the same place too).
  // A folder that is there but not synced is not this project having arrived.
  it('copies it back although a plain folder exists where the other computer keeps its copy', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'YouCoded', 'Projects', 'projM'); fs.mkdirSync(folderA, { recursive: true });
    fs.writeFileSync(path.join(folderA, 'm.md'), 'one\n');
    const homeB = tmp('homeB-');
    const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH, projectIsHere: async (p) => fs.existsSync(p), listProject: async () => null });
    const B = await W.boot('B', { homeFolder: homeB, projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(homeA) && fs.existsSync(p), listProject: async () => null });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    await A.svc.shareFolder(folderA);
    const ids = JSON.parse(fs.readFileSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> };
    const id = Object.keys(ids.projects)[0];
    await copyHere({ B, id });
    await W.elapse(60_000, 5_000);
    // another computer asking about a chat's project makes this one look at the folder (it ran the chat there); what it saw must not refuse the new copy
    fs.mkdirSync(path.join(W.dirs.A, 'home', '.youcoded', 'sessions', defaultProjectFolder('native', folderA)!), { recursive: true });
    const row = { chatId: 'a chat', runtime: 'native', versions: [{ mine: true }], project: folderA } as never;
    expect(await A.svc.shareVerdict(folderA, row, { ownShared: true })).toMatchObject({ ok: true });
    fs.renameSync(folderA, path.join(homeA, 'moved-out'));
    await W.elapse(150_000, 10_000);
    expect((await copyHere({ B: A, id })).destination).toBe(folderA);
    expect(names(folderA)).toEqual(['m.md']);
  });
});

describe('the screens are told', () => {
  it('reads the list again when the folder goes and drops the problem as soon as it is back', async () => {
    const s = await setup();
    let listRead = 0; s.B.svc.onFailingSaves = () => { listRead++; }; s.B.svc.lookAtProjects();
    // what a window holds: the list as it was when it was last told to ask
    let problems: string[] = []; let asked = Promise.resolve();
    const ask = (): void => { asked = asked.then(async () => { problems = (await s.B.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)); }); };
    s.B.svc.onProjectAttention(ask);
    const before = listRead;
    fs.renameSync(s.folderB, path.join(s.homeB, 'away'));
    await W.elapse(150_000, 10_000); await asked;
    expect(listRead).toBeGreaterThan(before);
    expect(problems).toContain('project-root-gone:missing');
    expect(s.B.svc.failingProjects()).toEqual([]);   // a missing folder is the missing-folder page's to say, never "Sync problem"
    const gone = listRead;
    await copyHere(s); await asked;
    expect(listRead).toBeGreaterThan(gone);
    expect(problems).not.toContain('project-root-gone:missing');
  });
});

describe('Locate folder', () => {
  it('a folder renamed by hand leaves no old entry once the app recognises it', async () => {
    const s = await setup();
    const moved = path.join(path.dirname(s.folderB), 'proj moved'); fs.renameSync(s.folderB, moved);
    s.listed.push(moved);   // (the app lists every folder under YouCoded/Projects by itself)
    await s.B.svc.reconcileSyncedProjects();   // (the app does this at start and at any change of its project list)
    expect(s.listed).not.toContain(s.folderB);
    expect(await s.B.svc.localProjectFolder(s.folderA)).toBe(fs.realpathSync(moved));
    // a new folder of the person's at the old name is theirs and stays on the list
    const again = path.join(path.dirname(moved), 'proj again'); fs.renameSync(moved, again); s.listed.push(again);
    fs.mkdirSync(moved); fs.writeFileSync(path.join(moved, 'mine.txt'), 'm\n'); if (!s.listed.includes(moved)) s.listed.push(moved);
    await s.B.svc.shareFolder(again);   // (a sync press on the renamed folder)
    expect(await s.B.svc.localProjectFolder(s.folderA)).toBe(fs.realpathSync(again));
    expect(s.listed).toContain(moved);
  });

  it('a moved folder is taken up where it is, without a question, and replaces the old entry in the list', async () => {
    const s = await setup();
    const moved = path.join(s.homeB, 'moved'); fs.renameSync(s.folderB, moved);
    await W.elapse(150_000, 10_000);
    fs.writeFileSync(path.join(s.folderA, 'newer.txt'), 'n\n');
    expect(await settle(s.B.svc.locateProject(s.id, moved), 'locate')).toEqual({ ok: true, folder: fs.realpathSync(moved) });
    await live(() => fs.existsSync(path.join(moved, 'newer.txt')), 'the newer file arrives');
    expect(names(s.folderA)).toEqual(['a.txt', 'b.txt', 'newer.txt']);
    expect(s.listed).not.toContain(s.folderB);
    // a chat that names the old place, or the other computer's, now belongs to the new one (the project's conversations go with it)
    expect(await s.B.svc.localProjectFolder(s.folderB)).toBe(fs.realpathSync(moved));
    expect(await s.B.svc.localProjectFolder(s.folderA)).toBe(fs.realpathSync(moved));
  });

  it('refuses or asks about a folder that is not this project, and writes nothing into it before a yes', async () => {
    const s = await setup();
    fs.rmSync(s.folderB, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    await W.elapse(150_000, 10_000);
    const empty = path.join(s.homeB, 'empty'); fs.mkdirSync(empty);
    const other = path.join(s.homeB, 'other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'holiday.txt'), 'h\n');
    expect(await settle(s.B.svc.locateProject(s.id, empty), 'empty')).toEqual({ ok: false, reason: 'empty' });
    expect(await settle(s.B.svc.locateProject(s.id, empty, true), 'empty, yes')).toEqual({ ok: false, reason: 'empty' });
    expect(await settle(s.B.svc.locateProject(s.id, s.homeB, true), 'home')).toEqual({ ok: false, reason: 'failed' });
    expect(await settle(s.B.svc.locateProject(s.id, other), 'unrelated')).toEqual({ ok: false, reason: 'unrelated' });
    await W.elapse(60_000, 5_000);
    expect(fs.readdirSync(other)).toEqual(['holiday.txt']);
    expect(names(s.folderA)).toEqual(['a.txt', 'b.txt']);
    expect((await settle(s.B.svc.locateProject(s.id, other, true), 'yes')).ok).toBe(true);
    await live(() => fs.existsSync(path.join(other, 'a.txt')) && fs.existsSync(path.join(s.folderA, 'holiday.txt')), 'the two are combined');
    expect(names(s.folderA)).toEqual(['a.txt', 'b.txt', 'holiday.txt']);
  });
});
