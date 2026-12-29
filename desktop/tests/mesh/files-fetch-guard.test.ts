// The holder shares a folder on another device's say-so ONLY under the rules of share-guard.ts, checked through the REAL services (two devices, in-memory relay, real git): what is refused
// is refused as `holder-cannot-share`, nothing is registered, nothing is looked into, and not one file name goes over the link. And a copy in any state never touches the holder's own project.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { cc } from './support/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { checkShareable } from '../../src/main/mesh/files/share-guard';
import { ProjectFetcher, type FetchEvent } from '../../src/main/mesh/files/fetcher';
import { MeshProject } from '../../src/main/mesh/files/project';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
let homeA = ''; let n = 0; let pn = 'proj';
beforeEach(() => { homeA = fs.realpathSync(tmp('guardA-')); n = 0; pn = `proj-${crypto.randomBytes(4).toString('hex')}`; });   // WHY unique: the downloading device's home is the shared test home, and other test files copy into it at the same time
const sid = (): string => `3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c${String(++n).padStart(4, '0')}`;

/** Two devices; A is the holder with its own home folder. B thinks nothing is here (so the question is only what A answers). */
async function setup(o: { homeFolderA?: string | null; homeFolderB?: string } = {}) {
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A', { homeFolder: o.homeFolderA === null ? undefined : (o.homeFolderA ?? homeA), projectIsHere: async () => false });
  const B = await W.boot('B', { homeFolder: o.homeFolderB ?? os.homedir(), projectIsHere: async () => false });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const online = [B.svc.status().deviceId]; (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => online;
  const onA = [A.svc.status().deviceId]; (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => onA;
  return { A, B };
}
type Dev = Awaited<ReturnType<typeof setup>>['A'];
/** A chat that A ran in `cwd` (its transcript in A's own chat folder, as the program writes it), listed on B. `transcript: false` = A has no transcript folder for it. */
async function chatIn(A: Dev, B: Dev, cwd: string, o: { transcript?: boolean; slugOf?: string } = {}): Promise<string> {
  const s = sid(); const chat = `claude-code:${s}`;
  const f = path.join(A.claudeDir, ccProjectSlug(o.slugOf ?? cwd), `${s}.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.concat([cc.user('q', { sessionId: s, cwd }), cc.block('c1', 'end_turn', 'text', { sessionId: s }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await B.svc.chats()).find((x) => x.chatId === chat), 'B lists the chat', 20_000);
  if (o.transcript === false) fs.rmSync(path.join(A.claudeDir, ccProjectSlug(o.slugOf ?? cwd)), { recursive: true, force: true });
  return chat;
}
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await W.until(() => done, what, 120_000); return v; }
// the reason word is always `holder-cannot-share`; the machine reason under it (`why`) is checked in the cases that name it
const refused = { ok: false, failure: expect.objectContaining({ reason: 'holder-cannot-share' }) };
const mkproj = (dir: string, files: Record<string, string> = { 'a.txt': 'from A\n' }): string => { fs.mkdirSync(dir, { recursive: true }); for (const [k, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, k)), { recursive: true }); fs.writeFileSync(path.join(dir, k), v); } return dir; };
/** Every file of the person's project with its hash (this app's hidden folder is not the person's). */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {}; const walk = (d: string, rel: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.youcoded') continue; const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out[r] = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, e.name))).digest('hex'); } };
  walk(root, ''); return out;
}
/** Nothing registered on A for this folder, no hidden folder made, nothing remembered for it. */
async function untouched(A: Dev, folder: string): Promise<void> {
  expect(A.svc.projectShared(folder)).toBe(false); expect(A.svc.sharedProject(folder)).toBeNull();
  expect(fs.existsSync(path.join(folder, '.youcoded'))).toBe(false);
  const idsFile = path.join(A.svc.dir, 'files', 'project-ids.json'); const ids = fs.existsSync(idsFile) ? fs.readFileSync(idsFile, 'utf8') : '';
  expect(ids).not.toContain(path.basename(folder));
}

describe('what a holder will never share on another device\'s say-so', () => {
  it('a link as the project folder (a link to the home folder, a link to /etc, a link to a real project) is refused; nothing is registered, no hidden folder is made', async () => {
    const { A, B } = await setup();
    const real = mkproj(path.join(homeA, 'real')); const toHome = path.join(homeA, pn); const toEtc = path.join(homeA, 'etc-link'); const toReal = path.join(homeA, 'link');
    fs.symlinkSync(homeA, toHome); fs.symlinkSync(real, toReal);
    const etc = process.platform === 'win32' ? [] : [toEtc]; for (const l of etc) fs.symlinkSync('/etc', l);   // Windows has no /etc to link to
    for (const cwd of [toHome, ...etc, toReal]) {
      const chat = await chatIn(A, B, cwd);
      expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer'), cwd).toEqual(refused);
      expect(await settle(B.svc.fetchProject(chat), 'the start'), cwd).toEqual(refused);
      await untouched(A, cwd);
    }
    await untouched(A, real); await untouched(A, homeA);
    expect(fs.existsSync(path.join(homeA, '.youcoded'))).toBe(false);
  });

  it('system places and other people\'s places are refused even when this device ran a chat there (/etc, /usr, /var/tmp, /tmp)', async () => {
    const { A, B } = await setup();
    // (the named ones are Linux and Mac places; on Windows only the temporary folder is asked)
    for (const cwd of process.platform === 'win32' ? [os.tmpdir()] : ['/etc', '/usr', '/tmp', os.tmpdir()]) {
      const chat = await chatIn(A, B, cwd);
      expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer'), cwd).toEqual(refused);
      expect(A.svc.projectShared(cwd)).toBe(false);
    }
    expect(fs.existsSync('/etc/.youcoded')).toBe(false);
  });

  it('the home folder reached through a link is still the home folder; a project inside it through the same link is fine', async () => {
    const real = fs.realpathSync(tmp('guardreal-')); const link = path.join(path.dirname(real), `homelink-${path.basename(real)}`); fs.symlinkSync(real, link);
    const { A, B } = await setup({ homeFolderA: link });
    const proj = mkproj(path.join(real, pn));
    const bad = await chatIn(A, B, real); expect(await settle(B.svc.fetchProjectFacts(bad), 'home')).toEqual(refused);
    const bad2 = await chatIn(A, B, link); expect(await settle(B.svc.fetchProjectFacts(bad2), 'home through the link')).toEqual(refused);
    await untouched(A, real);
    const good = await chatIn(A, B, path.join(link, pn));
    const f = await settle(B.svc.fetchProjectFacts(good), 'the project'); expect(f, JSON.stringify(f)).toMatchObject({ ok: true });
    expect(A.svc.projectShared(proj)).toBe(false);                                   // looking shares nothing
  });

  it('a chat row that only ARRIVED from another device is never enough: the holder must have run it itself', async () => {
    // B is the holder this time: it holds the chat row (written by A) and the folder exists on its disk, but B never ran the chat
    const homeB = fs.realpathSync(tmp('guardB-'));
    const { A, B } = await setup({ homeFolderB: homeB });
    const proj = mkproj(path.join(homeB, pn));
    const chat = await chatIn(A, B, proj);
    // A asks B (the only other device); the folder is on B's disk and passes every other rule
    const row = (await B.svc.chats()).find((r) => r.chatId === chat)!;
    expect(row.versions.some((v) => v.mine)).toBe(false);
    expect(await B.svc.shareVerdict(proj, row)).toEqual({ ok: false, why: 'no-local-chat' });
    expect(await settle(A.svc.fetchProjectFacts(chat), 'the answer')).toMatchObject({ ok: false });
    await untouched(B, proj);
  });

  it('a chat this device wrote but whose transcript folder is gone is refused too (no local evidence)', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const chat = await chatIn(A, B, proj, { transcript: false });
    const row = (await A.svc.chats()).find((r) => r.chatId === chat)!;
    expect(await A.svc.shareVerdict(proj, row)).toEqual({ ok: false, why: 'no-local-chat' });
    expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer')).toEqual(refused); await untouched(A, proj);
  });

  it('a project ALREADY shared on the holder, in which this device never really ran the chat, is refused at the question, with the reason and no size; the request is refused too', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const chat = await chatIn(A, B, proj, { transcript: false });
    await A.svc.shareFolder(proj);                                                   // shared some other way: the project is already held
    expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why: 'no-local-chat' } });
    expect(await settle(B.svc.fetchProject(chat), 'the start')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why: 'no-local-chat' } });
  });

  it('the well-known container folders themselves are refused (their subfolders are fine)', async () => {
    const { A, B } = await setup();
    for (const name of ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos', 'Library', 'AppData', 'snap', 'OneDrive', 'Dropbox']) {
      const d = path.join(homeA, name); fs.mkdirSync(d, { recursive: true });
      const chat = await chatIn(A, B, d);
      const row = (await A.svc.chats()).find((r) => r.chatId === chat)!;
      expect(await A.svc.shareVerdict(d, row), name).toEqual({ ok: false, why: 'container' });
    }
    const sub = mkproj(path.join(homeA, 'Documents', 'Thesis')); const chat = await chatIn(A, B, sub);
    expect(await A.svc.shareVerdict(sub, (await A.svc.chats()).find((r) => r.chatId === chat)!)).toEqual({ ok: true, real: sub });
  });

  it('a folder that holds other projects (a projects folder) is refused; the projects inside it are fine', async () => {
    const { A, B } = await setup();
    const p1 = mkproj(path.join(homeA, 'Projects', 'p1')); const p2 = mkproj(path.join(homeA, 'Projects', 'p2'));
    const c1 = await chatIn(A, B, p1); await chatIn(A, B, p2);
    const parent = path.join(homeA, 'Projects'); const cParent = await chatIn(A, B, parent);
    expect(await A.svc.shareVerdict(parent, (await A.svc.chats()).find((r) => r.chatId === cParent)!)).toEqual({ ok: false, why: 'holds-other-projects' });
    expect(await settle(B.svc.fetchProjectFacts(cParent), 'the answer')).toEqual(refused); await untouched(A, parent);
    expect(await A.svc.shareVerdict(p1, (await A.svc.chats()).find((r) => r.chatId === c1)!)).toEqual({ ok: true, real: p1 });
  });

  it('a folder the older GitHub-based sync manages, or that already holds a hidden history this device did not make, is refused and left exactly as it is', async () => {
    const managed = path.join(homeA, 'managed'); const stale = path.join(homeA, 'stale');
    const { A, B } = await setup(); mkproj(managed); mkproj(stale); fs.mkdirSync(path.join(stale, '.youcoded', 'sync.git'), { recursive: true });
    (A.svc as unknown as { o: { syncSpacesRoots?: () => string[] } }).o.syncSpacesRoots = () => [managed];
    for (const [d, name] of [[managed, 'managed by the older sync'], [stale, 'a history it did not make']]) {
      const chat = await chatIn(A, B, d);
      expect(await A.svc.shareVerdict(d, (await A.svc.chats()).find((r) => r.chatId === chat)!), name).toEqual({ ok: false, why: 'old-sync' });
      expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer')).toEqual(refused);
    }
    expect(fs.existsSync(path.join(managed, '.youcoded'))).toBe(false); expect(fs.readdirSync(path.join(stale, '.youcoded'))).toEqual(['sync.git']);
    expect(fs.readdirSync(path.join(stale, '.youcoded', 'sync.git'))).toEqual([]);
  });

  // WHY (two-computer test, 2026-12-12): the older sync lists every folder under Projects whether or not it ever ran, and that list made every normally created project "kept in sync by the older sync".
  // Only genuinely running two-way sync owns a folder; after the switch the old engine is a push-only backup that writes no files.
  it('a folder in the older sync list is shareable once that sync is not syncing two ways (fresh install, or after the switch)', async () => {
    const managed = path.join(homeA, 'managed2'); const backedUp = path.join(homeA, 'backedUp');
    const { A, B } = await setup(); mkproj(managed); mkproj(backedUp);
    fs.mkdirSync(path.join(backedUp, '.youcoded', 'sync.git'), { recursive: true }); fs.writeFileSync(path.join(backedUp, '.youcoded', 'sync.git', 'config'), '[remote "origin"]\n\turl = x\n');
    const o = (A.svc as unknown as { o: { syncSpacesRoots?: () => string[]; oldSyncTwoWay?: () => boolean } }).o;
    o.syncSpacesRoots = () => [managed];
    let twoWay = true; o.oldSyncTwoWay = () => twoWay;
    const verdict = async (d: string) => A.svc.shareVerdict(d, (await A.svc.chats()).find((r) => r.chatId === chat)!);
    const chat = await chatIn(A, B, managed);
    expect(await verdict(managed), 'two-way sync running').toEqual({ ok: false, why: 'old-sync' });
    twoWay = false;
    expect(await verdict(managed), 'two-way sync not running').toEqual({ ok: true, real: managed });
    expect((await (A.svc.projectOwner as unknown as { oldSyncClaims(r: string): Promise<boolean> }).oldSyncClaims(backedUp)), 'a push-only backup history').toBe(false);
    twoWay = true;
    expect((await (A.svc.projectOwner as unknown as { oldSyncClaims(r: string): Promise<boolean> }).oldSyncClaims(backedUp)), 'a two-way history').toBe(true);
  });

  // WHY (review must-fix): after the switch a GitHub user's project has .youcoded/sync.git with an `origin` and no mesh mark. Every way of registering a project must start the new system's OWN history, and the new
  // system must never push: GitHub's main stays exactly as the older sync left it.
  it('a GitHub user\'s project after the switch: the old history is moved aside (kept), the new system never pushes, GitHub main is unchanged', async () => {
    const { execFileSync } = await import('node:child_process');
    const proj = path.join(homeA, 'ghuser'); mkproj(proj);
    const bare = path.join(tmp('bare-'), 'remote.git'); fs.mkdirSync(bare, { recursive: true }); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
    // the older sync's own work, as the real engine does it
    const { GitTransport } = await import('../../src/main/sync-spaces/git-transport');
    const old = new GitTransport({ deviceName: 'Old' }); const space = { id: 'project:ghuser', kind: 'project' as const, root: proj };
    await old.init(space); await old.setRemote(space, bare); await old.push(space, 'two-way');
    const mainBefore = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim();
    expect(fs.readFileSync(path.join(proj, '.youcoded', 'sync.git', 'config'), 'utf8')).toContain('origin');
    const { A } = await setup();
    (A.svc as unknown as { o: { oldSyncTwoWay?: () => boolean } }).o.oldSyncTwoWay = () => false;   // after the switch: the old engine is only a backup
    const id = await A.svc.shareFolder(proj); expect(id).toBeTruthy();
    fs.writeFileSync(path.join(proj, 'new.txt'), 'after the switch\n');
    await A.svc.sharedProject(proj)!.pump(); await W.quiet(); await A.svc.sharedProject(proj)!.pump();
    const dir = path.join(proj, '.youcoded');
    expect(fs.readdirSync(dir).some((n) => /^sync\.old-\d+\.git$/.test(n))).toBe(true);                 // kept, not deleted
    expect(fs.readFileSync(path.join(dir, 'sync.git', 'config'), 'utf8')).not.toContain('origin');         // the new history has no remote
    expect(execFileSync('git', ['--git-dir', bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()).toBe(mainBefore);
    expect(execFileSync('git', ['--git-dir', bare, 'for-each-ref'], { encoding: 'utf8' }).split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('names that differ only by case are the same place on a disk that folds case (home, shared projects)', async () => {
    const base = fs.realpathSync(tmp('fold-')); const home = path.join(base, 'Home'); const lower = path.join(base, 'home'); for (const d of [home, lower]) fs.mkdirSync(d, { recursive: true });   // one folder on a disk that folds case
    const other = path.join(home, 'Shared'); const otherLower = path.join(home, 'shared');   // inside home, so no rule about places outside it answers first
    fs.mkdirSync(path.join(otherLower, 'inner'), { recursive: true }); fs.mkdirSync(other, { recursive: true });
    const input = (folder: string, platform: NodeJS.Platform) => ({ folder, home, appData: path.join(base, 'app'), shared: [other], otherChatFolders: [], evidence: async () => true, oldSyncOwns: async () => false, platform });
    expect(await checkShareable(input(lower, 'darwin'))).toEqual({ ok: false, why: 'home' });                          // `home` is `Home` on such a disk
    expect(await checkShareable(input(path.join(otherLower, 'inner'), 'win32'))).toEqual({ ok: false, why: 'overlap' });
    expect(await checkShareable(input(path.join(otherLower, 'inner'), 'linux'))).toMatchObject({ ok: true });          // on Linux it is another folder, which is not shared
  });
});

describe('sharing is registered once, and only becomes permanent when the first copy is ready', () => {
  it('many requests for one folder at once (and the startup restore) make ONE project', async () => {
    const { A } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const space = { id: 'project:x', kind: 'project' as const, root: proj };
    const ps = await Promise.all([A.svc.shareFolder(proj), A.svc.shareFolder(proj), A.svc.registerProject(space, 'zzz'), A.svc.shareFolder(path.join(proj, '..', pn))]);
    expect(new Set(ps).size).toBe(1); expect(A.svc.sharedProject(proj)).toBe(ps[0]);
  });

  // skipped on Windows: the failure is made with a read-only folder, which Windows ignores
  it.skipIf(process.platform === 'win32')('a share that fails to start is undone completely: not registered, no id remembered, nothing re-registered after a restart', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const chat = await chatIn(A, B, proj);
    fs.chmodSync(proj, 0o555);                                                                       // the hidden history cannot be made here
    try {
      const r = await settle(B.svc.fetchProjectFacts(chat), 'the answer'); expect(r.ok, JSON.stringify(r)).toBe(true);   // looking is fine (nothing is made)
      const started = await settle(B.svc.fetchProject(chat), 'the start'); expect(started.ok).toBe(true);
      await W.until(() => A.svc.projectShared(proj) === false && !fs.existsSync(path.join(proj, '.youcoded')), 'the failed sharing is undone', 60_000);
      await W.quiet();
    } finally { fs.chmodSync(proj, 0o755); }
    expect(A.svc.projectShared(proj)).toBe(false); expect(A.svc.sharedProject(proj)).toBeNull();
    const idsFile = path.join(A.svc.dir, 'files', 'project-ids.json');
    expect(fs.existsSync(idsFile) ? fs.readFileSync(idsFile, 'utf8') : '').not.toContain(proj);
    await W.stop('A'); const A2 = await W.boot('A', { homeFolder: homeA, projectIsHere: async () => false });
    await W.quiet(); expect(A2.svc.projectShared(proj)).toBe(false);                                 // a restart does not take up something broken
  });
});

describe('a copy in any state never changes the holder\'s own project', () => {
  /** A holder with live sync, a chat on it, and a downloading device whose home is its own. */
  async function holderWithSync() {
    const homeB = fs.realpathSync(tmp('guardB-'));
    const { A, B } = await setup({ homeFolderB: homeB });
    const proj = mkproj(path.join(homeA, pn), { 'a.txt': 'from A\n', 'sub/b.txt': 'more\n', 'big.bin': crypto.randomBytes(1_500_000).toString('base64') });
    const pa = await A.svc.shareFolder(proj);                                                        // continuous sync is LIVE on the holder from here on
    const chat = await chatIn(A, B, proj); const base = treeOf(proj);
    const check = async (what: string): Promise<void> => { await pa.pump(); await W.quiet(); await pa.pump(); expect(treeOf(proj), what).toEqual(base); };
    return { A, B, homeB, proj, chat, base, check, dest: path.join(homeB, pn) };
  }
  const reboot = async (A: Dev, homeB: string) => { await W.stop('B'); const B2 = await W.boot('B', { homeFolder: homeB, projectIsHere: async () => false }); (B2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId]; return B2; };

  it('the person presses Stop', async () => {
    const { B, chat, check } = await holderWithSync(); const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const s = await settle(B.svc.fetchProject(chat), 'the start'); expect(s.ok).toBe(true);
    if (s.ok) B.svc.cancelFetch(s.job);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000); await check('after Stop');
  });

  it('the destination is already there with the person\'s own file: refused, nothing written anywhere', async () => {
    const { B, chat, check, dest } = await holderWithSync();
    fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, 'mine.txt'), 'the person\'s own');
    expect(await settle(B.svc.fetchProject(chat), 'the refusal')).toMatchObject({ ok: false }); expect(fs.readdirSync(dest)).toEqual(['mine.txt']); await check('destination exists');
  });

  it('the downloading device quits while copying and its temp folder is removed: nothing is placed, the holder is untouched', async () => {
    const { A, B, homeB, chat, check, dest } = await holderWithSync();
    const s = await settle(B.svc.fetchProject(chat), 'the start'); expect(s.ok).toBe(true);
    await W.stop('B');
    for (const e of fs.readdirSync(homeB)) if (e.includes('.yc-copying-')) fs.rmSync(path.join(homeB, e), { recursive: true, force: true });
    const B2 = await reboot(A, homeB); void B2; await W.quiet(); await check('temp folder removed');
    expect(fs.existsSync(path.join(dest, 'a.txt')) ? fs.readdirSync(dest).includes('.youcoded') : true).toBe(true);
  });

  // WHY apart from the test below: the quit must land AFTER the download, while the copy is being checked and unpacked; left to timing that happens only on a busy machine
  it('it quits while the downloaded copy is being checked: the next start finishes it', async () => {
    const { A, homeB, B, chat, base, check, dest } = await holderWithSync();
    let quit!: () => void; const quitting = new Promise<void>((r) => { quit = r; });
    let stopped: Promise<void> | null = null;
    const realSuspend = ProjectFetcher.prototype.suspendAll; const realAdopt = MeshProject.prototype.adoptWholeBundle;
    const suspend = vi.spyOn(ProjectFetcher.prototype, 'suspendAll').mockImplementation(function (this: ProjectFetcher) { realSuspend.call(this); quit(); });
    const adopt = vi.spyOn(MeshProject.prototype, 'adoptWholeBundle').mockImplementation(async function (this: MeshProject, ...args: Parameters<typeof realAdopt>) {
      adopt.mockRestore(); stopped = W.stop('B'); await quitting; return realAdopt.apply(this, args);
    });
    const s = await settle(B.svc.fetchProject(chat), 'the start'); expect(s.ok).toBe(true);
    await vi.waitFor(async () => { await W.quiet(); expect(stopped).not.toBeNull(); }, { timeout: 100_000, interval: 100 });
    await stopped; suspend.mockRestore();
    expect(fs.existsSync(dest)).toBe(false);
    const B2 = await reboot(A, homeB);
    await vi.waitFor(async () => { await W.quiet(); expect(fs.existsSync(path.join(dest, 'a.txt')) && B2.svc.projectShared(dest)).toBe(true); }, { timeout: 100_000, interval: 500 });
    await check('stopped while checking, then resumed'); expect(treeOf(dest)).toEqual(base);
  });

  it('it quits while copying and starts again: the copy continues or ends, and the holder stays byte for byte the same; a placed copy equals it', async () => {
    const { A, B, homeB, chat, base, check, dest } = await holderWithSync();
    const s = await settle(B.svc.fetchProject(chat), 'the start'); expect(s.ok).toBe(true);
    // WHY wait for the note of the pieces already received: that is what a restart continues from (a copy stopped before it exists is cleaned up, which the earlier test covers)
    const hasNote = (): boolean => fs.readdirSync(homeB).some((e) => e.includes('.yc-copying-') && fs.existsSync(path.join(homeB, e, '.youcoded', 'fetch-partial.json'))) || fs.existsSync(path.join(dest, 'a.txt'));
    await vi.waitFor(() => { expect(hasNote()).toBe(true); }, { timeout: 100_000, interval: 5 });
    const B2 = await reboot(A, homeB);
    // WHY real time: the continuing copy waits for the other device with the app's own (real) timers
    await vi.waitFor(async () => { await W.quiet(); expect(fs.existsSync(path.join(dest, 'a.txt')) && B2.svc.projectShared(dest)).toBe(true); }, { timeout: 100_000, interval: 500 });
    await check('stopped and resumed'); expect(treeOf(dest)).toEqual(base);
    await W.stop('A'); await W.quiet(); expect(treeOf(path.join(homeA, pn))).toEqual(base);
  });
});

describe('a failed first share leaves nothing that blocks the next try, and a reset profile adopts its own history', () => {
  /** The project start fails once sync.git exists, until the returned function is called. */
  const failStart = (): (() => void) => { const spy = vi.spyOn(MeshProject.prototype as unknown as { tellArriving(): void }, 'tellArriving').mockImplementation(() => { throw new Error('the start failed'); }); return () => spy.mockRestore(); };
  const verdictOf = async (A: Dev, folder: string, chat: string) => A.svc.shareVerdict(folder, (await A.svc.chats()).find((r) => r.chatId === chat)!);

  it('a first share that fails after the history was made removes what the request made (and only that), so the retry works', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    fs.mkdirSync(path.join(proj, '.youcoded', 'comments'), { recursive: true }); fs.writeFileSync(path.join(proj, '.youcoded', 'comments', 'note.json'), '{}');   // something of the person's own app data
    const heal = failStart();
    const chat = await chatIn(A, B, proj);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const started = await settle(B.svc.fetchProject(chat), 'the start'); expect(started.ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'failed'), 'the first try fails', 120_000);
    await W.quiet();
    expect(fs.existsSync(path.join(proj, '.youcoded', 'sync.git')) || fs.existsSync(path.join(proj, '.youcoded', 'mesh-files'))).toBe(false);   // what the failed request made is removed
    expect(A.svc.projectShared(proj)).toBe(false);
    expect(fs.existsSync(path.join(proj, '.youcoded', 'comments', 'note.json'))).toBe(true);          // nothing else in the hidden folder was touched
    expect(await verdictOf(A, proj, chat)).toMatchObject({ ok: true });                                 // NOT "foreign history": the retry is not refused for ever
    heal();                                                                                             // the cause is gone
    events.length = 0;
    const again = await settle(B.svc.fetchProject(chat), 'the second start'); expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the retry ends', 120_000);
    expect(events.some((e) => e.type === 'done')).toBe(true); expect(A.svc.projectShared(proj)).toBe(true);
  });

  it('after a profile reset (project list lost, history and mark still in the folder) mesh\'s own history is adopted after the usual trust check, not refused as foreign', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    await A.svc.shareFolder(proj);                                                                      // makes the history and the mark; the id is remembered
    const chat = await chatIn(A, B, proj);
    await W.stop('A'); fs.rmSync(path.join(A.svc.dir, 'files', 'project-ids.json'), { force: true });   // the list is lost
    const A2 = await W.boot('A', { homeFolder: homeA, projectIsHere: async () => false }); await W.quiet();
    expect(A2.svc.projectShared(proj)).toBe(false);                                                     // nothing remembers it
    expect(await verdictOf(A2, proj, chat)).toMatchObject({ ok: true });
    const p = await A2.svc.shareFolder(proj); expect(p).toBeTruthy(); expect(A2.svc.sharedProject(proj)).toBe(p);
  });

  it('a history WITHOUT the mark and not known here is still refused (it is not ours), and one with an origin remote is the older sync\'s even when it carries the mark', async () => {
    const { A, B } = await setup(); const a = mkproj(path.join(homeA, `${pn}-a`)); const b = mkproj(path.join(homeA, `${pn}-b`));
    fs.mkdirSync(path.join(a, '.youcoded', 'sync.git'), { recursive: true });
    fs.mkdirSync(path.join(b, '.youcoded', 'mesh-files'), { recursive: true }); fs.writeFileSync(path.join(b, '.youcoded', 'mesh-files', 'owner'), 'x');
    fs.mkdirSync(path.join(b, '.youcoded', 'sync.git'), { recursive: true }); fs.writeFileSync(path.join(b, '.youcoded', 'sync.git', 'config'), '[remote "origin"]\n\turl = https://example.invalid/r.git\n');
    const ca = await chatIn(A, B, a); const cb = await chatIn(A, B, b);
    expect(await verdictOf(A, a, ca)).toEqual({ ok: false, why: 'old-sync' }); expect(await verdictOf(A, b, cb)).toEqual({ ok: false, why: 'old-sync' });
    await expect(A.svc.shareFolder(b)).rejects.toThrow(/older sync/);                                   // and the registration itself refuses (nothing adopts it)
    expect(A.svc.projectShared(b)).toBe(false);
  });
});

describe('the older sync and mesh never both manage one folder (overlap, both directions)', () => {
  it('a folder equal to, inside, or above a folder the older sync manages is refused, with the reason the other device is told', async () => {
    const parent = path.join(homeA, `${pn}-parent`); const inside = path.join(parent, 'child'); const above = path.join(homeA, `${pn}-above`); const below = path.join(above, 'sub');
    const { A, B } = await setup(); mkproj(inside); mkproj(below); mkproj(parent, { 'x.txt': 'x' });
    (A.svc as unknown as { o: { syncSpacesRoots?: () => string[] } }).o.syncSpacesRoots = () => [parent, below];
    const chat = await chatIn(A, B, inside); const cAbove = await chatIn(A, B, above);
    expect(await A.svc.shareVerdict(inside, (await A.svc.chats()).find((r) => r.chatId === chat)!)).toEqual({ ok: false, why: 'old-sync' });             // inside a managed folder
    expect(await A.svc.shareVerdict(above, (await A.svc.chats()).find((r) => r.chatId === cAbove)!)).toEqual({ ok: false, why: 'old-sync' });           // above one
    expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why: 'old-sync' } });
    await expect(A.svc.shareFolder(inside)).rejects.toThrow(/older sync/);
  });
  it('once mesh syncs a folder, the older sync is told it is not its to manage (and the folder is listed again when mesh lets go)', async () => {
    const { A } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const { overlapsMeshRoot } = await import('../../src/main/mesh/files/mesh-roots');
    await A.svc.shareFolder(proj); expect(overlapsMeshRoot(proj)).toBe(true); expect(overlapsMeshRoot(path.join(proj, 'sub'))).toBe(true);
    await A.svc.unshareFolder(proj); expect(overlapsMeshRoot(proj)).toBe(false);
  });
});

describe('the machine reason a refusal carries to the other device', () => {
  it.each([
    ['a folder that is a link', 'linked-folder'], ['a home folder', 'home-or-general-folder'], ['a chat with no local transcript', 'no-local-chat'],
  ] as const)('%s -> %s', async (what, why) => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn)); let cwd = proj; let transcript = true;
    if (what === 'a folder that is a link') { cwd = path.join(homeA, `${pn}-link`); fs.symlinkSync(proj, cwd); }
    if (what === 'a home folder') cwd = homeA;
    if (what === 'a chat with no local transcript') transcript = false;
    const chat = await chatIn(A, B, cwd, { transcript });
    expect(await settle(B.svc.fetchProjectFacts(chat), 'the answer')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why } });
    expect(await settle(B.svc.fetchProject(chat), 'the start')).toEqual({ ok: false, failure: { reason: 'holder-cannot-share', why } });
  });
});

describe('evidence is the folder the transcripts name, not a look-alike transcript folder', () => {
  it('two different folders with one transcript-folder name: a chat that ran in the other one is no evidence for this one', async () => {
    const { A, B } = await setup();
    const real = mkproj(path.join(homeA, pn, 'b-c')); const other = mkproj(path.join(homeA, pn, 'b', 'c'));
    expect(ccProjectSlug(real)).toBe(ccProjectSlug(other));                                             // the look-alike: both give the same transcript-folder name
    const chat = await chatIn(A, B, other);                                                              // the chat really ran in `other`
    const row = (await A.svc.chats()).find((r) => r.chatId === chat)!;
    expect(await A.svc.shareVerdict(other, row)).toMatchObject({ ok: true });
    expect(await A.svc.shareVerdict(real, { ...row, project: real })).toEqual({ ok: false, why: 'no-local-chat' });
  });
});

describe('the folder is the one that was checked, and the watcher starts only after the first copy is kept', () => {
  it('a folder swapped for another between the check and the registration is refused', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const chat = await chatIn(A, B, proj); const row = (await A.svc.chats()).find((r) => r.chatId === chat)!;
    expect(await A.svc.shareVerdict(proj, row)).toMatchObject({ ok: true });
    const moved = `${proj}-old`; fs.renameSync(proj, moved); mkproj(proj, { 'other.txt': 'a different folder' });   // same name, a different folder
    await expect(A.svc.shareFolder(proj)).rejects.toThrow(/replaced/); expect(A.svc.projectShared(proj)).toBe(false);
  });
  it('a request shares without a watcher; the watcher starts when the copy is kept, and stops when the sharing is undone', async () => {
    const { A, B } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const space = { id: 'project:w1', kind: 'project' as const, root: proj };
    await A.svc.registerProject(space, 'w1', { watch: false }); expect(A.svc.isWatching(proj)).toBe(false);    // registered, no round started by a watch
    await A.svc.registerProject(space, 'w1'); expect(A.svc.isWatching(proj)).toBe(true);                       // the kept sharing is watched
    await A.svc.unshareFolder(proj); expect(A.svc.isWatching(proj)).toBe(false);
    void B;
  });
});
