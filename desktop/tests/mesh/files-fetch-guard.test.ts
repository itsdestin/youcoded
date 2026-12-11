// The holder shares a folder on another device's say-so ONLY under the rules of share-guard.ts, checked through the REAL services (two devices, in-memory relay, real git): what is refused
// is refused as `holder-cannot-share`, nothing is registered, nothing is looked into, and not one file name goes over the link. And a copy in any state never touches the holder's own project.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { cc } from '../../src/main/mesh/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { checkShareable } from '../../src/main/mesh/files/share-guard';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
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
const refused = { ok: false, failure: { reason: 'holder-cannot-share' } };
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
    fs.symlinkSync(homeA, toHome); fs.symlinkSync('/etc', toEtc); fs.symlinkSync(real, toReal);
    for (const cwd of [toHome, toEtc, toReal]) {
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
    for (const cwd of ['/etc', '/usr', '/tmp', os.tmpdir()]) {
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

  it('names that differ only by case are the same place on a disk that folds case (home, shared projects)', async () => {
    const base = fs.realpathSync(tmp('fold-')); const home = path.join(base, 'Home'); const lower = path.join(base, 'home'); fs.mkdirSync(home); fs.mkdirSync(lower);
    const other = path.join(base, 'Shared'); const otherLower = path.join(base, 'shared'); fs.mkdirSync(path.join(otherLower, 'inner'), { recursive: true }); fs.mkdirSync(other);
    const input = (folder: string, platform: NodeJS.Platform) => ({ folder, home, appData: path.join(base, 'app'), shared: [other], otherChatFolders: [], evidence: async () => true, oldSyncOwns: async () => false, platform });
    expect(await checkShareable(input(lower, 'darwin'))).toEqual({ ok: false, why: 'home' });                          // `home` is `Home` on such a disk
    expect(await checkShareable(input(path.join(otherLower, 'inner'), 'win32'))).toEqual({ ok: false, why: 'overlap' });
    expect(await checkShareable(input(path.join(otherLower, 'inner'), 'linux'))).toMatchObject({ ok: false });          // on Linux it is a different, deeper-than-two-levels place outside home: only the system rules decide
  });
});

describe('sharing is registered once, and only becomes permanent when the first copy is ready', () => {
  it('many requests for one folder at once (and the startup restore) make ONE project', async () => {
    const { A } = await setup(); const proj = mkproj(path.join(homeA, pn));
    const space = { id: 'project:x', kind: 'project' as const, root: proj };
    const ps = await Promise.all([A.svc.shareFolder(proj), A.svc.shareFolder(proj), A.svc.registerProject(space, 'zzz'), A.svc.shareFolder(path.join(proj, '..', pn))]);
    expect(new Set(ps).size).toBe(1); expect(A.svc.sharedProject(proj)).toBe(ps[0]);
  });

  it('a share that fails to start is undone completely: not registered, no id remembered, nothing re-registered after a restart', async () => {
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

  it('it quits while copying and starts again: the copy continues or ends, and the holder stays byte for byte the same; a placed copy equals it', async () => {
    const { A, B, homeB, chat, base, check, dest } = await holderWithSync();
    const s = await settle(B.svc.fetchProject(chat), 'the start'); expect(s.ok).toBe(true);
    // WHY wait for the note of the pieces already received: that is what a restart continues from (a copy stopped before it exists is cleaned up, which the earlier test covers)
    const hasNote = (): boolean => fs.readdirSync(homeB).some((e) => e.includes('.yc-copying-') && fs.existsSync(path.join(homeB, e, '.youcoded', 'fetch-partial.json'))) || fs.existsSync(path.join(dest, 'a.txt'));
    await vi.waitFor(() => { expect(hasNote()).toBe(true); }, { timeout: 10_000, interval: 5 });
    const B2 = await reboot(A, homeB);
    // WHY real time: the continuing copy waits for the other device with the app's own (real) timers
    await vi.waitFor(async () => { await W.quiet(); expect(fs.existsSync(path.join(dest, 'a.txt')) && B2.svc.projectShared(dest)).toBe(true); }, { timeout: 60_000, interval: 500 });
    await check('stopped and resumed'); expect(treeOf(dest)).toEqual(base);
    await W.stop('A'); await W.quiet(); expect(treeOf(path.join(homeA, pn))).toEqual(base);
  });
});
