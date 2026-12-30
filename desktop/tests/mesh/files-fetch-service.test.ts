// "Copy this chat's project to this device" through the REAL services (two devices, in-memory relay, real git): A shares a folder, B holds the chat but not the folder, B asks, the project
// arrives over the live lane, is published by one rename, and continuous two-way sync is switched on for it (an edit on either side reaches the other).
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { cc } from './support/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { MeshProject } from '../../src/main/mesh/files/project';
import { serviceWorld } from './service-world';
import { liveStops } from '../../src/main/mesh/control/settings';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const SESSION = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64'; const CHAT = `claude-code:${SESSION}`;

// WHY a short quiet time: the folder watch (what starts a round after a save) is real, so the test waits on the file itself; the production default is 1 s
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
/** Wait on a condition while the world's relay and clock run, in real time slices: edits travel by the folder watch, never by a hand-driven round. */
const live = (cond: () => boolean | Promise<boolean>, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 90_000, interval: 300 });
async function setup(extra: Record<string, unknown> = {}, holder: Record<string, unknown> = {}, names = ['A', 'B']) {
  W = serviceWorld(names, { files: true });
  // WHY the seam on B: the two devices share one disk, so "the folder is not here" is told by B's own seam
  const A = await W.boot('A', { ...holder, homeFolder: homeA, projectWatch: WATCH }); const B = await W.boot('B', { ...extra, homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p) });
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
// WHY A has a home folder of its own and the project is one level under it: a holder only shares a folder inside ITS home folder (or a deep, non-system one); B's home is the real (redirected) one
let folderA = ''; let homeA = '';
beforeEach(() => { homeA = tmp('homeA-'); folderA = path.join(homeA, `proj-${crypto.randomBytes(4).toString('hex')}`); });   // WHY unique: another test file copies into the shared test home at the same time   // a fresh folder for every test (a project folder keeps its hidden history)

describe('copy a chat\'s project through two real services', () => {
  it('B asks, the project arrives, sync is on for it, and edits go both ways', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); fs.writeFileSync(path.join(folderA, '.env'), 'SECRET=1');
    const { A, B } = await setup();
    await A.svc.shareFolder(folderA);
    expect(A.svc.projectShared(folderA)).toBe(true);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the answer to the confirmation');
    expect(facts.ok).toBe(true); if (!facts.ok) return;
    expect(facts.facts.files).toBe(1); expect(facts.facts.stays.map((s) => s.path)).toEqual(['.env']);
    const dest = facts.facts.destination; expect(dest.startsWith(os.homedir())).toBe(true);
    const started = await settle(B.svc.fetchProject(CHAT), 'the start'); expect(started.ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    // one summary line per copy: numbers only, no path or name in it
    const timing = W.logs.filter((l) => l.includes(' fetch-timing '));
    expect(timing).toHaveLength(1); expect(timing[0]).toMatch(/"outcome":"done","prepareMs":\d+,"piecesMs":\d+,"otherMs":\d+,"bytes":\d+,"kBps":\d+\}$/); expect(timing[0]).not.toContain(folderA);
    expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('from A\n'); expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(B.svc.projectShared(dest)).toBe(true);                                           // sync is on for it on this device
    expect(await B.svc.localProjectFolder(folderA)).toBe(dest);                             // and the chat's recorded folder means this place
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'edit on A\n');
    const pb = B.svc.sharedProject(dest)!; expect(pb).not.toBeNull();
    await live(() => fs.existsSync(path.join(dest, 'later.txt')), 'a later edit on A reaches B');
    fs.writeFileSync(path.join(dest, 'back.txt'), 'edit on B\n');
    await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'an edit on B reaches A (two-way, no divergence)');
  });

  it('a stopped project is offered to a device without it like one never synced, and the press switches it on for the device that had it', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup();
    await A.svc.shareFolder(folderA);
    await A.svc.stopFolder(folderA, true);
    expect(A.svc.projectShared(folderA)).toBe(false);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    expect((await settle(B.svc.fetchProjectFacts(CHAT), 'the question')).ok).toBe(true);
    await A.svc.reconcileSyncedProjects();
    expect(A.svc.projectShared(folderA)).toBe(false);   // asking changes nothing
    expect((await settle(B.svc.fetchProject(CHAT), 'the press')).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    await A.svc.reconcileSyncedProjects();
    expect(A.svc.projectShared(folderA)).toBe(true);
  });

  it.each(['cancelled at once', 'cancelled while it downloads', 'ended in an error'])('a stopped project\'s copy %s leaves it stopped for the others', async (how) => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup({}, { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [] }) });
    await A.svc.shareFolder(folderA);
    await A.svc.stopFolder(folderA, true);
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the question');
    if (!facts.ok) throw new Error('no facts');
    const events: FetchEvent[] = []; let once = false;
    B.svc.onFetchEvent((e) => {
      events.push(e);
      // the person's Cancel, as soon as the copy shows (after the press has been answered)
      if (how === 'cancelled at once' && !once && e.type === 'progress') { once = true; setImmediate(() => B.svc.cancelFetch(e.job)); return; }
      if (once || e.type !== 'progress' || e.phase !== 'downloading') return;
      once = true;
      if (how === 'cancelled while it downloads') B.svc.cancelFetch(e.job);
      // something takes the folder's name while the files arrive
      if (how === 'ended in an error') { fs.mkdirSync(facts.facts.destination, { recursive: true }); fs.writeFileSync(path.join(facts.facts.destination, 'mine.txt'), 'x'); }
    });
    const started = await settle(B.svc.fetchProject(CHAT), 'the press');
    if (!started.ok) throw new Error('not started');
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'done')).toBeUndefined();
    const stops = async (d: typeof A) => liveStops(await d.svc.settingsOf(`rec:project:id:${facts.facts.project}`)).length;
    await live(async () => (await stops(A)) > 0 && (await stops(B)) > 0, 'both say stopped');
    await live(async () => { await A.svc.reconcileSyncedProjects(); return !A.svc.projectShared(folderA); }, 'the holder lets it go');
  });

  it.each(['pressed together', 'pressed after the first was heard', 'and then the other too', 'while the other is still in line'])('two devices turn a stopped project on, %s: one Cancel does not stop it for the other', async (how) => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const off = { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [] }) };
    const { A, B } = await setup({}, off, ['A', 'B', 'C']);
    const homeC = tmp('homeC-');
    const C = await W.boot('C', { homeFolder: homeC, projectWatch: WATCH, projectIsHere: async (p) => p.startsWith(homeC) && fs.existsSync(p) });
    await W.pair('A', 'C');
    await W.until(() => B.svc.status().rosterCount >= 4 && C.svc.status().rosterCount >= 4, 'all know all', 60_000);
    await A.svc.chatFeedPoke();
    await W.until(async () => !!(await C.svc.chats()).find((x) => x.chatId === CHAT), 'C lists the chat', 30_000);
    const online = [B.svc.status().deviceId, C.svc.status().deviceId]; (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => online;
    for (const d of [B, C]) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    await A.svc.shareFolder(folderA);
    await A.svc.stopFolder(folderA, true);
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'B\'s question');
    if (!facts.ok) throw new Error('no facts');
    expect((await settle(C.svc.fetchProjectFacts(CHAT), 'C\'s question')).ok).toBe(true);
    const key = `rec:project:id:${facts.facts.project}`;
    const events: Record<'B' | 'C', FetchEvent[]> = { B: [], C: [] };
    B.svc.onFetchEvent((e) => events.B.push(e)); C.svc.onFetchEvent((e) => events.C.push(e));
    // WHY held at the check: both copies must still be under way when it is cancelled (the pieces of these tiny files arrive at once)
    let release = (): void => {}; const gate = new Promise<void>((r) => { release = r; }); let held = 0;
    const adopt = MeshProject.prototype.adoptWholeBundle;
    vi.spyOn(MeshProject.prototype, 'adoptWholeBundle').mockImplementation(async function (this: MeshProject, ...args) { held++; await gate; return adopt.apply(this, args); });
    const bJob = await settle(B.svc.fetchProject(CHAT), 'B\'s press');
    if (how === 'pressed after the first was heard') await live(async () => liveStops(await C.svc.settingsOf(key)).length === 0, 'C hears B switched it on');
    // C's turn comes only after B has given up: its second look at the stops (the first is the press) is held until then
    let cTurn = (): void => {};
    if (how === 'while the other is still in line') {
      const gateC = new Promise<void>((r) => { cTurn = r; }); let looks = 0;
      const see = C.svc.projectOwner.stopsSeen.bind(C.svc.projectOwner);
      vi.spyOn(C.svc.projectOwner, 'stopsSeen').mockImplementation(async (...a) => { if (++looks === 2) await gateC; return see(...a); });
    }
    const cJob = await settle(C.svc.fetchProject(CHAT), 'C\'s press');
    if (!bJob.ok || !cJob.ok) throw new Error('not started');
    await W.until(() => held >= (how === 'and then the other too' ? 2 : 1), 'the files have arrived', 120_000);
    await W.until(() => false, 'the two hear of each other', 2_000, 500).catch(() => undefined);
    B.svc.cancelFetch(bJob.job);
    if (how === 'and then the other too') C.svc.cancelFetch(cJob.job);
    release();
    const ended = (d: 'B' | 'C') => events[d].find((e) => e.type === 'done' || e.type === 'failed');
    await W.until(() => !!ended('B'), 'B ends', 120_000);
    expect(ended('B')?.type).toBe('failed');
    if (how === 'while the other is still in line') { await live(async () => liveStops(await C.svc.settingsOf(key)).length > 0, 'C hears B gave up'); cTurn(); }
    if (how === 'and then the other too') {
      await W.until(() => !!ended('C'), 'C ends', 120_000);
      await live(async () => liveStops(await A.svc.settingsOf(key)).length > 0, 'stopped again');
      await live(async () => { await A.svc.reconcileSyncedProjects(); return !A.svc.projectShared(folderA); }, 'the holder lets it go');
      return;
    }
    await A.svc.reconcileSyncedProjects();
    await W.until(() => !!ended('C'), 'C ends', 120_000);
    expect(ended('C')).toMatchObject({ type: 'done', syncing: true });
    await live(async () => liveStops(await A.svc.settingsOf(key)).length === 0, 'it stays on');
    await A.svc.reconcileSyncedProjects();
    expect(A.svc.projectShared(folderA)).toBe(true);
  });

  it('a stopped project\'s copy cut by quitting is not a cancel: it stays switched on', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup({}, { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [] }) });
    await A.svc.shareFolder(folderA);
    await A.svc.stopFolder(folderA, true);
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the question');
    if (!facts.ok) throw new Error('no facts');
    let quit: Promise<unknown> | null = null;
    B.svc.onFetchEvent((e) => { if (!quit && e.type === 'progress' && e.phase === 'downloading') quit = W.stop('B'); });
    await settle(B.svc.fetchProject(CHAT), 'the press');
    await W.until(() => quit !== null, 'B quits mid-copy', 120_000);
    await quit;
    const stops = async () => liveStops(await A.svc.settingsOf(`rec:project:id:${facts.facts.project}`)).length;
    await live(async () => (await stops()) === 0, 'A hears it was switched on');
    await W.until(() => false, 'nothing', 5_000, 500).catch(() => undefined);
    expect(await stops()).toBe(0);
  });

  // Restore takes the first device that offers the project, so it may be one that is behind: this is what makes that harmless
  it('a restore from a device that is behind gets the newer files by ordinary sync once the newer one is back', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'old\n');
    const { A, B } = await setup({}, {}, ['A', 'B', 'C']);
    const homeC = tmp('homeC-');
    const cSeams = { homeFolder: homeC, projectWatch: WATCH, projectIsHere: async (p: string) => p.startsWith(homeC) && fs.existsSync(p) };
    const C = await W.boot('C', cSeams);
    await W.pair('A', 'C');
    await W.until(() => B.svc.status().rosterCount >= 4 && C.svc.status().rosterCount >= 4, 'all know all', 60_000);
    const id = (d: typeof A) => d.svc.status().deviceId;
    const sees = (d: typeof A, others: Array<typeof A>) => { (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => others.map(id); };
    sees(A, [B, C]); sees(B, [A, C]); sees(C, [A, B]);
    await A.svc.shareFolder(folderA);
    const copyTo = async (d: typeof A) => {
      const events: FetchEvent[] = []; d.svc.onFetchEvent((e) => events.push(e));
      await live(async () => (await settle(d.svc.otherProjects(), 'the list')).length === 1, 'the project is offered');
      const row = (await settle(d.svc.otherProjects(), 'the list'))[0];
      const got = await settle(d.svc.fetchProject(row.chatId), 'the start');
      expect(got).toMatchObject({ ok: true });
      await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
      return { row, dest: await d.svc.localProjectFolder(folderA) };
    };
    const onB = await copyTo(B);
    const onC = await copyTo(C);
    const read = (folder: string) => fs.readFileSync(path.join(folder, 'a.txt'), 'utf8');
    // B is off while the newer version is written; C gets it, then loses its folder
    await W.stop('B');
    // WHY: B must still be behind when it is asked, so the relay keeps no project change for it and C hands it none
    const project = (g: string) => g.startsWith('project:');
    W.hub.holdFilter = (_dev, g) => (project(g) ? 'drop' : 'store');
    sees(A, [C]); sees(C, [A]);
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'new\n');
    await live(() => read(onC.dest) === 'new\n', 'C has the newer file');
    await W.stop('A');
    fs.rmSync(onC.dest, { recursive: true, force: true });
    // as a person: the button is pressed only once the app says "Folder missing"
    process.stderr.write(`DIAG removed ${onC.dest} ${fs.existsSync(onC.dest)}\n`);
    await W.elapse(150_000, 10_000);
    process.stderr.write(`DIAG after exists=${fs.existsSync(onC.dest)} list=${fs.existsSync(onC.dest) ? fs.readdirSync(onC.dest, { recursive: true }).slice(0, 40).join(',') : ''} att=${JSON.stringify(await settle(C.svc.projectAttention(), 'd'))}\n`);
    expect((await settle(C.svc.projectAttention(), 'the problems')).flatMap((p) => p.attention.map((x) => x.reason))).toContain('project-root-gone:missing');
    C.carrier.passFilter = (g) => (project(g) ? 'drop' : 'deliver');
    const B2 = await W.boot('B', { homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p) });
    sees(B2, [C]); sees(C, [B2]);
    W.clock.jump(5_000);
    const events: FetchEvent[] = []; C.svc.onFetchEvent((e) => events.push(e));
    await live(async () => (await settle(C.svc.fetchProject(onB.row.chatId), 'restore')).ok, 'the restore starts once B is back on the relay');
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the restore ends', 120_000);
    expect(read(onC.dest)).toBe('old\n');
    W.hub.holdFilter = null; C.carrier.passFilter = null;
    const A2 = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
    sees(A2, [B2, C]); sees(B2, [A2, C]); sees(C, [A2, B2]);
    await live(() => read(onC.dest) === 'new\n', 'the newer file reaches the restored copy');
    expect(read(folderA)).toBe('new\n');
  });

  it.each(['stays gone', 'turns up while the files arrive'])('a copy deleted while the app runs is offered again, and the old folder %s', async (how) => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup();
    await A.svc.shareFolder(folderA);
    const events: FetchEvent[] = []; let comeBack: (() => void) | null = null;
    B.svc.onFetchEvent((e) => { events.push(e); if (e.type === 'progress' && e.phase === 'downloading') { comeBack?.(); comeBack = null; } });
    const ends = (n: number) => W.until(() => events.filter((e) => e.type === 'done' || e.type === 'failed').length === n, 'the copy ends', 120_000);
    const rows = await settle(B.svc.otherProjects(), 'the list');
    await settle(B.svc.fetchProject(rows[0].chatId), 'the start'); await ends(1);
    const old = await B.svc.localProjectFolder(folderA);
    // (no look of the app's own yet: the press within the first minute)
    const aside = path.join(tmp('aside-'), 'kept'); fs.renameSync(old, aside);
    // offered, never fetched by itself
    expect(await settle(B.svc.otherProjects(), 'the list after it went')).toMatchObject([{ chatId: rows[0].chatId, available: true }]);
    await W.until(() => false, 'nothing', 120_000, 5_000).catch(() => undefined);
    expect([fs.existsSync(old), events.length > 0 && events.filter((e) => e.type === 'done').length]).toEqual([false, 1]);
    if (how !== 'stays gone') comeBack = () => fs.renameSync(aside, old);
    W.clock.jump(5_000);
    expect(await settle(B.svc.fetchProject(rows[0].chatId), 'on again')).toMatchObject({ ok: true });
    await ends(2);
    const end = events.filter((e) => e.type === 'done' || e.type === 'failed')[1];
    // the folder that turned up is the project: no second copy lands on it
    if (how === 'stays gone') expect(end.type).toBe('done');
    else expect(end).toMatchObject({ type: 'failed' });
    await B.svc.projectOwner.recheckAbsent();
    const here = await B.svc.localProjectFolder(folderA);
    expect([here, B.svc.projectShared(here)]).toEqual([old, true]);
    expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('from A\n');
    fs.writeFileSync(path.join(here, 'back.txt'), 'edit on B\n');
    await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'an edit in it reaches A');
    expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('from A\n');
  });

  it('removed, then moved by hand: Enable sync finds the folder by its mark and uses it, with no second copy', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const listed: string[] = [];
    const { A, B } = await setup({ listedFolders: () => listed });
    await A.svc.shareFolder(folderA);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const ends = (n: number) => W.until(() => events.filter((e) => e.type === 'done' || e.type === 'failed').length === n, 'the copy ends', 120_000);
    await settle(B.svc.fetchProject(CHAT), 'the start'); await ends(1);
    const old = await B.svc.localProjectFolder(folderA);
    await B.svc.stopFolder(old, false);
    const moved = path.join(tmp('projects-'), 'kept'); fs.renameSync(old, moved); listed.push(moved);
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the question');
    expect(facts).toMatchObject({ ok: true, facts: { destination: moved, existing: true } });
    W.clock.jump(5_000);
    await settle(B.svc.fetchProject(CHAT, 'combine'), 'the answer');
    await live(() => events.filter((e) => e.type === 'done' || e.type === 'failed').length === 2, 'the two are combined');
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect([fs.existsSync(old), B.svc.projectShared(moved), await B.svc.localProjectFolder(folderA), await B.svc.projectIsHereFor(folderA)]).toEqual([false, true, moved, true]);
    fs.writeFileSync(path.join(moved, 'back.txt'), 'edit on B\n');
    await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'an edit in the moved folder reaches A');
  });

  it.each(['by itself at the next look', 'by Enable sync before any look'])('a synced folder moved by hand within the list keeps syncing %s', async (how) => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const listed: string[] = [];
    const { A, B } = await setup({ listedFolders: () => listed, oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [] }) });
    await A.svc.shareFolder(folderA);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const ended = () => events.filter((e) => e.type === 'done' || e.type === 'failed');
    await settle(B.svc.fetchProject(CHAT), 'the start'); await W.until(() => ended().length === 1, 'the copy ends', 120_000);
    const old = await B.svc.localProjectFolder(folderA);
    const moved = path.join(tmp('projects-'), 'kept'); fs.renameSync(old, moved); listed.push(moved);
    if (how === 'by itself at the next look') await B.svc.reconcileSyncedProjects();
    else {
      await settle(B.svc.fetchProject(CHAT, 'combine'), 'the answer');
      await live(() => ended().length === 2, 'the two are combined');
      expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    }
    expect([B.svc.projectShared(moved), await B.svc.localProjectFolder(folderA), await B.svc.localProjectFolder(old), fs.existsSync(old)]).toEqual([true, moved, moved, false]);
    fs.writeFileSync(path.join(moved, 'back.txt'), 'edit on B\n');
    await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'an edit in the moved folder reaches A');
  });

  it('a project on another device is listed with no chat, turns on by its own name, and stays listed while that device is off', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup({}, { folderCounts: async () => ({ files: 21, chats: 5 }) });
    await A.svc.shareFolder(folderA);
    const rows = await settle(B.svc.otherProjects(), 'the list');
    expect(rows).toMatchObject([{ name: path.basename(folderA), devices: [{ name: 'A', online: true }], available: true, bytes: 7, files: 21, chats: 5 }]);
    const online = (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline;
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [];
    expect(await settle(B.svc.otherProjects(), 'the list while A is off')).toMatchObject([{ devices: [{ online: false }], available: false, bytes: 7, files: 21, chats: 5 }]);
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = online;
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    expect((await settle(B.svc.fetchProject(rows[0].chatId), 'the start')).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    const dest = await B.svc.localProjectFolder(folderA);
    expect([events.find((e) => e.type === 'failed'), B.svc.projectShared(dest), fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')]).toEqual([undefined, true, 'from A\n']);
    expect(await settle(B.svc.otherProjects(), 'the list after')).toEqual([]);
    // removed from this device only: listed again, and turning it on here brings it back
    await B.svc.stopFolder(dest, false);
    expect(await settle(B.svc.otherProjects(), 'the list after Remove')).toMatchObject([{ chatId: rows[0].chatId, available: true }]);
    W.clock.jump(5_000);
    expect((await settle(B.svc.fetchProject(rows[0].chatId, 'combine'), 'on again')).ok).toBe(true);
    await live(() => events.filter((e) => e.type === 'done' || e.type === 'failed').length === 2, 'it is combined');
    expect([events.find((e) => e.type === 'failed'), B.svc.projectShared(dest)]).toEqual([undefined, true]);
    // stopped on every device: not listed
    await A.svc.stopFolder(folderA, true);
    await live(async () => (await B.svc.otherProjects()).length === 0 && liveStops(await B.svc.settingsOf(`rec:project:id:${rows[0].chatId.slice('project:'.length)}`)).length > 0, 'the stop reaches B');
  });

  it.each(['never had it', 'had it, then deleted the folder'])('a stopped project leaves the list on a device that %s, and comes back once it is on again', async (how) => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup();
    await A.svc.shareFolder(folderA);
    const rows = await settle(B.svc.otherProjects(), 'the list');
    expect(rows).toHaveLength(1);
    if (how !== 'never had it') {
      const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
      await settle(B.svc.fetchProject(rows[0].chatId), 'the start');
      await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
      const dest = await B.svc.localProjectFolder(folderA);
      await B.svc.stopFolder(dest, true);
      fs.rmSync(dest, { recursive: true, force: true });
    } else await A.svc.stopFolder(folderA, true);
    const stops = async () => liveStops(await B.svc.settingsOf(`rec:project:id:${rows[0].chatId.slice('project:'.length)}`)).length;
    await live(async () => (await stops()) > 0 && (await B.svc.otherProjects()).length === 0, 'it leaves the list');
    // A must have heard of the stop before its press can lift it
    await live(async () => liveStops(await A.svc.settingsOf(`rec:project:id:${rows[0].chatId.slice('project:'.length)}`)).length > 0, 'A hears the stop');
    await A.svc.reconcileSyncedProjects();
    expect(await A.svc.syncAgain(folderA)).toBe(true);
    await live(async () => (await B.svc.otherProjects()).length === 1, 'it is listed again');
  });

  it('a copy that fails for a project listed here but not running yet leaves it on the list (only what a request added is undone)', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x\n');
    const { A, B } = await setup(); await A.svc.shareFolder(folderA);
    await A.svc.unshareFolder(folderA);   // listed, not running: as during a start-up
    const list = path.join(A.dir, 'mesh', 'files', 'project-ids.json'); const before = fs.readFileSync(list, 'utf8');
    // the request fails after the sharing, before it counts as made: A's first look at the project goes wrong
    const offer = vi.spyOn(MeshProject.prototype, 'offer').mockRejectedValue(new Error('disk said no'));
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    await settle(B.svc.fetchProject(CHAT), 'the start');
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the request is refused', 120_000);
    offer.mockRestore();
    expect(events.at(-1)).toMatchObject({ type: 'failed' });
    expect(fs.readFileSync(list, 'utf8')).toBe(before);
  });

  // WHY (owner, E-9: "this should literally be the same as enabling the existing sync feature"): the receiver gets the project's real git history, once, and the two devices then keep their OWN repositories.
  it('the receiver ends up with the project\'s own git history (commits, branches), and git\'s folder is never synced afterwards', async () => {
    const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
    fs.mkdirSync(folderA, { recursive: true }); git(folderA, 'init', '-q', '--initial-branch=main');
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n'); git(folderA, 'add', '-A'); git(folderA, 'commit', '-qm', 'first');
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'two\n'); git(folderA, 'commit', '-qam', 'second');
    git(folderA, 'branch', 'side'); git(folderA, 'tag', 'v1');
    const { A, B } = await setup(); await A.svc.shareFolder(folderA);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the answer'); expect(facts.ok).toBe(true); if (!facts.ok) return;
    const dest = facts.facts.destination;
    await settle(B.svc.fetchProject(CHAT), 'the start');
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect(git(dest, 'log', '--format=%H %s')).toBe(git(folderA, 'log', '--format=%H %s'));          // the same commits
    expect(git(dest, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', 'side']);
    expect(git(dest, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main'); expect(git(dest, 'tag')).toBe('v1');
    expect(git(dest, 'status', '--porcelain')).toBe('');                                               // files and index agree (the hidden .youcoded folder is excluded)
    // the person's own repository never names a folder, and neither does the app's hidden one
    for (const c of [['.git', 'config'], ['.youcoded', 'sync.git', 'config']]) expect(fs.readFileSync(path.join(dest, ...c), 'utf8')).not.toContain('worktree');
    // afterwards each device keeps ITS OWN repository: a commit on B moves nothing on A
    const aHead = git(folderA, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dest, 'b.txt'), 'from B\n'); git(dest, 'add', '-A'); git(dest, 'commit', '-qm', 'on B');
    await live(() => fs.existsSync(path.join(folderA, 'b.txt')), 'the file reaches A');
    expect(git(folderA, 'rev-parse', 'HEAD')).toBe(aHead);
    expect(git(folderA, 'log', '--format=%s')).not.toContain('on B');
  });

  it('a folder already where the copy goes, answered "same project": the two are combined, nothing replaced, and sync goes both ways', async () => {
    folderA = path.join(path.dirname(folderA), `same-proj-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'both.txt'), 'from A\n'); fs.writeFileSync(path.join(folderA, 'onlyA.txt'), 'a\n');
    const { B } = await setup();
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const first = await settle(B.svc.fetchProjectFacts(CHAT), 'where it would go'); if (!first.ok) throw new Error(first.failure.reason);
    const dest = first.facts.destination;
    fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'both.txt'), 'from B\n'); fs.writeFileSync(path.join(dest, 'onlyB.txt'), 'b\n');
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the question'); expect(facts.ok && facts.facts.existing).toBe(true);
    expect((await settle(B.svc.fetchProject(CHAT, 'combine'), 'the answer')).ok).toBe(true);
    // WHY real time (`live`): combining looks for the other device's history every 2 real seconds, and W.until uses up its virtual minutes in about that
    await live(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the combining ends');
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    const both = (root: string): string[] => fs.readdirSync(root).filter((f) => f.startsWith('both')).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).sort();
    for (const root of [dest, folderA]) {
      await live(() => fs.existsSync(path.join(root, 'onlyA.txt')) && fs.existsSync(path.join(root, 'onlyB.txt')) && both(root).length === 2, `both devices have everything (${root === dest ? 'B' : 'A'})`);
      expect(both(root)).toEqual(['from A\n', 'from B\n']);
    }
    expect(B.svc.projectShared(dest)).toBe(true); expect(await B.svc.localProjectFolder(folderA)).toBe(dest);
    expect(fs.readFileSync(path.join(dest, '.youcoded', 'sync.git', 'config'), 'utf8')).not.toContain('worktree');
  });

  it('"same project" on a folder that was synced through GitHub goes through (old two-way sync is off whenever project files run)', async () => {
    folderA = path.join(path.dirname(folderA), `old-proj-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'onlyA.txt'), 'a\n');
    const { B } = await setup({ oldSyncTwoWay: () => false });
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const first = await settle(B.svc.fetchProjectFacts(CHAT), 'where it would go'); if (!first.ok) throw new Error(first.failure.reason);
    const dest = first.facts.destination; const hidden = path.join(dest, '.youcoded', 'sync.git');
    fs.mkdirSync(hidden, { recursive: true }); fs.writeFileSync(path.join(dest, 'onlyB.txt'), 'b\n');
    const git = (...a: string[]): void => { execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', `--git-dir=${hidden}`, `--work-tree=${dest}`, ...a]); };
    git('init', '-q', '--initial-branch=main'); git('add', 'onlyB.txt'); git('commit', '-qm', 'from GitHub'); git('remote', 'add', 'origin', 'https://github.com/someone/youcoded-project-x.git');
    expect((await settle(B.svc.fetchProject(CHAT, 'combine'), 'the answer')).ok).toBe(true);
    // WHY real time (`live`): combining looks for the other device's history every 2 real seconds, and W.until uses up its virtual minutes in about that
    await live(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the combining ends');
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    for (const root of [dest, folderA]) await live(() => fs.existsSync(path.join(root, 'onlyA.txt')) && fs.existsSync(path.join(root, 'onlyB.txt')), 'both devices have both files');
    // the GitHub history is set aside, never thrown away
    expect(fs.readdirSync(path.join(dest, '.youcoded')).some((n) => n.startsWith('sync.old-'))).toBe(true);
  });

  it('is unavailable (holder-offline) while the only device that has the project is off', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x');
    const { A, B } = await setup(); await A.svc.shareFolder(folderA);
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [];
    expect(await settle(B.svc.fetchProject(CHAT), 'the refusal')).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
  });

  it('a folder put into YouCoded/Projects by hand is listed on the other device, and Enable sync there brings it', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'by hand\n');
    const { B, A } = await setup({}, { managedProjects: () => [folderA] });
    const rows = await settle(B.svc.otherProjects(), 'the list');
    expect(rows).toMatchObject([{ name: path.basename(folderA), available: true }]);
    expect(A.svc.projectShared(folderA)).toBe(false);   // listing switches nothing on
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(rows[0].chatId), 'the question');
    expect(facts.ok).toBe(true);
    expect((await settle(B.svc.fetchProject(rows[0].chatId), 'the press')).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect(A.svc.projectShared(folderA)).toBe(true);
  });
  it('the other device turns sync on and the holder shares it THEN (nothing shared beforehand); looking changes nothing there; edits go both ways', async () => {
    folderA = path.join(path.dirname(folderA), `unshared-proj-${crypto.randomBytes(4).toString('hex')}`);   // WHY unique too: this file also runs inside project-copy-through-helper, at the same time, copying into the same test home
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
     
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'edit on A\n');
    await live(() => fs.existsSync(path.join(dest, 'later.txt')), 'a later edit on A reaches B');
    fs.writeFileSync(path.join(dest, 'back.txt'), 'edit on B\n');
    await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'an edit on B reaches A');
  });

  it('after BOTH devices restart, a save on either side still travels by itself (the folder watch starts again with the shared folders)', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n');
    const { A, B } = await setup(); await A.svc.shareFolder(folderA);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the confirmation'); if (!facts.ok) throw new Error('facts');
    expect((await settle(B.svc.fetchProject(CHAT), 'the start')).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    const dest = facts.facts.destination;
    await W.stop('A'); await W.stop('B');
    const A2 = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH }); const B2 = await W.boot('B', { homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p) });
    (A2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B2.svc.status().deviceId]; (B2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A2.svc.status().deviceId];
    await live(() => A2.svc.projectShared(folderA) && B2.svc.projectShared(dest), 'both shared folders are registered again');
    fs.writeFileSync(path.join(folderA, 'after.txt'), 'A after restart\n'); await live(() => fs.existsSync(path.join(dest, 'after.txt')), 'A to B after the restart');
    fs.writeFileSync(path.join(dest, 'back2.txt'), 'B after restart\n'); await live(() => fs.existsSync(path.join(folderA, 'back2.txt')), 'B to A after the restart');
  });

  // WHY (two real computers): the copy is unpacked in a temporary folder, and git wrote that folder into the project's hidden history. After a restart the first round that
  // touched git's index failed, for good and without a word. A file over 10 MB makes every round touch the index. `stale` also covers the copies already recorded wrong.
  for (const stale of ['as downloaded', 'recorded wrong, folder missing', 'recorded wrong, folder there and empty'] as const) {
    it(`a downloaded project keeps syncing after a restart, and nothing is lost on either side (${stale})`, async () => {
      const BIG = Buffer.alloc(11 * 1024 * 1024, 7);
      fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); fs.writeFileSync(path.join(folderA, 'big.bin'), BIG);
      const { A, B } = await setup(); await A.svc.shareFolder(folderA);
      const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
      const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the confirmation'); if (!facts.ok) throw new Error('facts');
      expect((await settle(B.svc.fetchProject(CHAT), 'the start')).ok).toBe(true);
      await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
      expect(events.find((e) => e.type === 'failed')).toBeUndefined();
      const dest = facts.facts.destination; const config = path.join(dest, '.youcoded', 'sync.git', 'config');
      await live(() => fs.existsSync(path.join(dest, 'big.bin')), 'the big file arrives');
            expect(fs.readFileSync(config, 'utf8')).not.toContain('yc-copying');
      await W.stop('A'); await W.stop('B');
      if (stale !== 'as downloaded') {
        const old = path.join(path.dirname(dest), `.${path.basename(dest)}.yc-copying-0123456789abcdef`);
        execFileSync('git', [`--git-dir=${path.dirname(config)}`, `--work-tree=${dest}`, 'config', 'core.worktree', old]);
        if (stale.endsWith('empty')) fs.mkdirSync(old);
      }
      const A2 = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH }); const B2 = await W.boot('B', { homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p) });
      (A2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B2.svc.status().deviceId]; (B2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A2.svc.status().deviceId];
      await live(() => A2.svc.projectShared(folderA) && B2.svc.projectShared(dest), 'both shared folders are registered again');
      fs.writeFileSync(path.join(folderA, 'after.txt'), 'A after restart\n'); fs.writeFileSync(path.join(dest, 'back.txt'), 'B after restart\n');
      await W.elapse(150_000, 10_000);
      // nothing either side had is gone, whatever else happened
      for (const root of [folderA, dest]) { expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('from A\n'); expect(fs.readFileSync(path.join(root, 'big.bin')).equals(BIG)).toBe(true); }
      for (const root of [folderA, dest]) expect(execFileSync('git', [`--git-dir=${path.join(root, '.youcoded', 'sync.git')}`, `--work-tree=${root}`, 'log', '--diff-filter=D', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).trim()).toBe('');
      await live(() => fs.existsSync(path.join(dest, 'after.txt')), 'A to B after the restart');
      await live(() => fs.existsSync(path.join(folderA, 'back.txt')), 'B to A after the restart');
            expect(fs.readFileSync(config, 'utf8')).not.toContain('worktree');
    });
  }

  it('a chat whose project is the holder\'s home folder is refused by name (holder-cannot-share) and nothing is shared or written', async () => {
    fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'x');
    const { A, B } = await setup();
    const S2 = '9a8b7c6d-1111-4222-8333-444455556666'; const C2 = `claude-code:${S2}`; const home = homeA;
    const f2 = path.join(A.claudeDir, ccProjectSlug(home), `${S2}.jsonl`); fs.mkdirSync(path.dirname(f2), { recursive: true });
    fs.writeFileSync(f2, Buffer.concat([cc.user('q', { sessionId: S2, cwd: home }), cc.block('c1', 'end_turn', 'text', { sessionId: S2 }), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.until(async () => !!(await B.svc.chats()).find((x) => x.chatId === C2), 'B lists the second chat', 20_000);
    expect(await settle(B.svc.fetchProjectFacts(C2), 'the answer')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why: 'home-or-general-folder' } });
    expect(A.svc.projectShared(home)).toBe(false); expect(fs.existsSync(path.join(home, '.youcoded'))).toBe(false);
  });
});
