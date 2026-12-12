// Two real-git stories: a second device finding, copying and later letting go of a project the first one shared, and a
// crash-damaged sync history healing itself without ever touching or losing the person's files. A bare repo stands in
// for GitHub.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { ManagedRoots } from '../src/main/sync-spaces/managed-roots';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import { SpaceSyncEngine } from '../src/main/sync-spaces/engine';
import {
  readProjectRegistry, ensureProjectEntry, setProjectStopped, markProjectRemoved, readRemovedProjects,
} from '../src/main/sync-spaces/project-registry';
import { planReconcile, activeManagedSpaces } from '../src/main/sync-spaces/materialization-planner';
import { deleteZeroByteObjects, brokenBackupName, pruneBrokenBackups } from '../src/main/sync-spaces/repair';
import type { SyncSpace, SpaceSyncEvent } from '../src/main/sync-spaces/types';
import { initBare } from './helpers/sync-git';

// Every case spawns real git; the ceiling only bounds the failure case.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const tmps: string[] = [];
afterEach(() => { for (const t of tmps.splice(0)) fs.rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
const mkTmp = (prefix: string) => { const t = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmps.push(t); return t; };
const git = (args: string[], env?: NodeJS.ProcessEnv) => execFileSync('git', args, { env: env ?? process.env }).toString().trim();

describe('a second device discovers a project, then lets it go', () => {
  it('discovers and copies it, detaches after a stop, and a removal reaches every list without touching files or GitHub', async () => {
    const tmp = mkTmp('yc-disc-');
    const bare = (name: string) => { const p = path.join(tmp, name); initBare(p); return p; };
    const personalBare = bare('personal.git');
    const appBare = bare('app.git');
    const laptop = new ManagedRoots(path.join(tmp, 'laptop'));
    const desktop = new ManagedRoots(path.join(tmp, 'desktop'));
    laptop.ensure(); desktop.ensure();
    const lT = new GitTransport({ deviceName: 'Laptop' });
    const dT = new GitTransport({ deviceName: 'Desktop' });
    // WHY the debounce outlives the test: each registry write would otherwise schedule a background sync, and a sync
    // already running makes the test's own awaited syncSpace() return at once having synced nothing.
    const lEngine = new SpaceSyncEngine(lT, { debounceMs: 60_000, pollMs: 0, onEvent: () => {} });
    const dEngine = new SpaceSyncEngine(dT, { debounceMs: 60_000, pollMs: 0, onEvent: () => {} });
    const dLive = () => dEngine.liveSpaceIds().filter(id => id.startsWith('project:')).map(id => id.slice('project:'.length));
    const dPlan = async () => planReconcile(await readProjectRegistry(desktop.personalRoot), desktop.listProjects().map(p => p.name), dLive());

    const lPersonal = laptop.spaces().find(s => s.kind === 'personal')!;
    const dPersonal = desktop.spaces().find(s => s.kind === 'personal')!;
    await lEngine.addSpace(lPersonal); await lT.setRemote(lPersonal, personalBare);
    await dEngine.addSpace(dPersonal); await dT.setRemote(dPersonal, personalBare);

    laptop.createProject('app');
    const lApp = laptop.spaces().find(s => s.id === 'project:app')!;
    await lEngine.addSpace(lApp); await lT.setRemote(lApp, appBare);
    fs.writeFileSync(path.join(lApp.root, 'CLAUDE.md'), '# app\n');
    await lEngine.syncSpace(lApp);
    ensureProjectEntry(laptop.personalRoot, { name: 'app', repoName: 'app' });
    await lEngine.syncSpace(lPersonal);

    // The desktop pulls Personal, so the project list arrives, and copies the project it has never seen.
    await dEngine.syncSpace(dPersonal);
    const plan = await dPlan();
    expect(plan.toMaterialize.map(e => e.name)).toEqual(['app']);
    for (const entry of plan.toMaterialize) {
      desktop.createProject(entry.name);
      const space = desktop.spaces().find(s => s.id === `project:${entry.name}`) as SyncSpace;
      await dEngine.addSpace(space);
      await dT.setRemote(space, appBare);
      await dEngine.syncSpace(space);
    }
    expect(fs.readFileSync(path.join(desktop.projectsRoot, 'app', 'CLAUDE.md'), 'utf8')).toBe('# app\n');

    // The laptop stops syncing it: the desktop learns on its next pull, detaches, and keeps the folder.
    await setProjectStopped(laptop.personalRoot, 'app', 'app');
    await lEngine.syncSpace(lPersonal);
    await dEngine.syncSpace(dPersonal);
    const registry = await readProjectRegistry(desktop.personalRoot);
    expect(registry.find(e => e.name === 'app')!.state).toBe('stopped');
    expect((await dPlan()).toStop).toEqual(['app']);
    await dEngine.removeSpace('project:app');
    expect(dEngine.liveSpaceIds()).not.toContain('project:app');
    expect(fs.existsSync(path.join(desktop.projectsRoot, 'app', 'CLAUDE.md'))).toBe(true);
    // A stopped project is never brought back up, nor planned again.
    expect(activeManagedSpaces(registry, desktop.spaces()).map(s => s.id)).not.toContain('project:app');
    expect(await dPlan()).toEqual({ toMaterialize: [], toStop: [] });

    // Removal rides the same Personal push; an offline device learns it on its next pull.
    const appHead = git(['--git-dir', appBare, 'rev-parse', 'main']);
    await markProjectRemoved(laptop.personalRoot, 'app');
    await lEngine.syncSpace(lPersonal);
    expect([...await readRemovedProjects(desktop.personalRoot)]).toEqual([]); // not pulled yet
    await dEngine.syncSpace(dPersonal);
    expect([...await readRemovedProjects(desktop.personalRoot)]).toEqual(['app']);
    // An older build reads only ProjectSync/*.json: it still sees one stopped project and can never restart it.
    expect((await readProjectRegistry(desktop.personalRoot)).map(e => [e.name, e.state])).toEqual([['app', 'stopped']]);
    for (const roots of [desktop, laptop]) expect(fs.readFileSync(path.join(roots.projectsRoot, 'app', 'CLAUDE.md'), 'utf8')).toBe('# app\n');
    expect(git(['--git-dir', appBare, 'rev-parse', 'main'])).toBe(appHead); // GitHub's copy untouched

    await lEngine.stop(); await dEngine.stop();
  });
});

describe('healing a crash-damaged sync history', () => {
  // git writes loose objects read-only, so a bare truncate would fail and corrupt nothing: make it writable first.
  const truncateFile = (p: string) => { fs.chmodSync(p, 0o644); fs.truncateSync(p, 0); };
  const truncateObject = (gitDir: string, sha: string) => truncateFile(path.join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2)));
  const put = (root: string, rel: string, body: string) => fs.writeFileSync(path.join(root, rel), body);
  const brokenSiblings = (root: string) => fs.readdirSync(path.join(root, '.youcoded')).filter(e => e.startsWith('sync.git.broken-'));

  function world() {
    const tmp = mkTmp('yc-repair-');
    const bare = path.join(tmp, 'remote.git');
    initBare(bare);
    const logs: string[] = [];
    // One device attached to the remote; `at(name)` builds more.
    const device = async (name: string) => {
      const root = path.join(tmp, name);
      fs.mkdirSync(root);
      const space: SyncSpace = { id: 'project:repair', kind: 'project', root };
      const transport = new GitTransport({ deviceName: name, log: (m) => logs.push(m) });
      await transport.init(space);
      await transport.setRemote(space, bare);
      const gitDir = path.join(root, '.youcoded', 'sync.git');
      return { root, space, transport, gitDir, env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: root } };
    };
    /** Files on GitHub right now, plus a reader for one of them. */
    const remote = () => {
      const co = fs.mkdtempSync(path.join(tmp, 'verify-'));
      git(['clone', '--quiet', bare, co]);
      return { files: fs.readdirSync(co).filter(f => f !== '.git').sort(), read: (f: string) => fs.readFileSync(path.join(co, f), 'utf8') };
    };
    return { tmp, bare, logs, device, remote };
  }
  type Device = Awaited<ReturnType<ReturnType<typeof world>['device']>>;

  /** The 2026-07 crash: the newest save point never reached GitHub and its file was zeroed by a power cut. */
  async function strandedTip(w: ReturnType<typeof world>, d: Device) {
    put(d.root, 'pushed.md', 'made it out');
    await d.transport.push(d.space, 'seed');
    put(d.root, 'stranded.md', 'local only');
    await d.transport.push(d.space, 'will be stranded');
    const head = git(['rev-parse', 'HEAD'], d.env);
    const prev = git(['rev-parse', 'HEAD~1'], d.env);
    truncateObject(d.gitDir, head);
    git(['--git-dir', w.bare, 'update-ref', 'refs/heads/main', prev]);   // GitHub never saw it
    git(['update-ref', 'refs/remotes/origin/main', prev], d.env);        // and this device's mirror agrees
  }

  it('the small file helpers: only empty objects are removed, only the newest broken backup is kept, backup names avoid colons', () => {
    const tmp = mkTmp('yc-zb-');
    for (const [dir, file, body] of [['ab', 'empty1', ''], ['cd', 'empty2', ''], ['cd', 'real', 'content']]) {
      fs.mkdirSync(path.join(tmp, 'objects', dir), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'objects', dir, file), body);
    }
    expect(deleteZeroByteObjects(tmp)).toBe(2);
    expect(fs.readdirSync(path.join(tmp, 'objects', 'cd'))).toEqual(['real']);
    expect(deleteZeroByteObjects(path.join(tmp, 'missing'))).toBe(0);

    const gd = path.join(tmp, 'sync.git');
    for (const stamp of ['2026-07-27T19-21-00', '2026-07-30T14-00-00', '2026-07-28T20-16-00']) fs.mkdirSync(`${gd}.broken-${stamp}`);
    pruneBrokenBackups(gd);
    expect(fs.readdirSync(tmp).filter(e => e.includes('.broken-'))).toEqual(['sync.git.broken-2026-07-30T14-00-00']);
    expect(brokenBackupName('/x/sync.git', new Date('2026-07-30T14:05:06Z'))).toBe('/x/sync.git.broken-2026-07-30T14-05-06');
  });

  it('a damaged newest save point heals in place: the stranded file is kept, no backup is made, and the next push carries everything', async () => {
    const w = world();
    const d = await w.device('device');
    await strandedTip(w, d);
    const before = fs.statSync(path.join(d.root, 'stranded.md'));
    await expect(d.transport.push(d.space, 'x')).rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });

    const outcome = await d.transport.repair!(d.space);
    expect(outcome).toMatchObject({ tier: 1, zeroByteObjectsDeleted: 1 });
    expect(outcome.backupPath).toBeUndefined();
    expect(w.logs.some(l => /tier=1/.test(l))).toBe(true);
    expect(brokenSiblings(d.root)).toEqual([]);       // a backup would mean the heavy repair ran
    // The person's file is never rewritten by the light repair.
    const after = fs.statSync(path.join(d.root, 'stranded.md'));
    expect(fs.readFileSync(path.join(d.root, 'stranded.md'), 'utf8')).toBe('local only');
    expect(after.mtimeMs).toBe(before.mtimeMs);

    put(d.root, 'after-heal.md', 'post');
    expect((await d.transport.push(d.space, 'healed snapshot')).pushed).toBe(true);
    const r = w.remote();
    expect(r.files).toEqual(['after-heal.md', 'pushed.md', 'stranded.md']);
    expect(r.read('stranded.md')).toBe('local only');
  });

  it('a pushed tip emptied by a crash is refetched from GitHub and main returns to the exact same commit', async () => {
    const w = world();
    const d = await w.device('device');
    put(d.root, 'a.md', 'one'); await d.transport.push(d.space, 'first');
    put(d.root, 'b.md', 'two'); await d.transport.push(d.space, 'second'); // reached GitHub
    const tip = git(['rev-parse', 'HEAD'], d.env);
    const blob = git(['rev-parse', 'HEAD:b.md'], d.env); // resolve BEFORE zeroing the commit
    truncateObject(d.gitDir, tip);
    truncateObject(d.gitDir, blob);
    put(d.root, 'c.md', 'after the crash');

    expect((await d.transport.repair!(d.space)).tier).toBe(1);
    expect(brokenSiblings(d.root)).toEqual([]);
    expect(git(['rev-parse', 'refs/heads/main'], d.env)).toBe(tip);
    expect((await d.transport.push(d.space, 'healed')).pushed).toBe(true);
    expect(w.remote().files).toEqual(['a.md', 'b.md', 'c.md']);
  });

  it('everything unreadable and GitHub out of reach: the repo is set aside as a backup, files stay untouched, and a fresh start converges', async () => {
    const w = world();
    const d = await w.device('device');
    put(d.root, 'a.md', 'content-a');
    await d.transport.push(d.space, 'seed');
    const mtime = fs.statSync(path.join(d.root, 'a.md')).mtimeMs;
    const objects = path.join(d.gitDir, 'objects');
    for (const dir of fs.readdirSync(objects)) {
      if (!fs.statSync(path.join(objects, dir)).isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(objects, dir))) truncateFile(path.join(objects, dir, f));
    }
    await d.transport.setRemote(d.space, path.join(w.tmp, 'unreachable.git'));

    const outcome = await d.transport.repair!(d.space);
    expect(outcome.tier).toBe(2);
    expect(outcome.zeroByteObjectsDeleted).toBeGreaterThan(0);
    expect(outcome.tier1Failure).toBeTruthy(); // says WHY the light repair gave up
    expect(brokenSiblings(d.root)).toEqual([path.basename(outcome.backupPath ?? '')]);
    expect(fs.existsSync(path.join(d.gitDir, 'HEAD'))).toBe(true);
    expect(w.logs.some(l => /tier=2/.test(l))).toBe(true);
    expect(fs.readFileSync(path.join(d.root, 'a.md'), 'utf8')).toBe('content-a');
    expect(fs.statSync(path.join(d.root, 'a.md')).mtimeMs).toBe(mtime);

    // Re-provisioning (the engine does this) then a normal cycle: GitHub's history is re-adopted and the files go up.
    await d.transport.setRemote(d.space, w.bare);
    await d.transport.pull(d.space);
    put(d.root, 'b.md', 'content-b');
    expect((await d.transport.push(d.space, 'post tier2')).pushed).toBe(true);
    expect(w.remote().files).toEqual(['a.md', 'b.md']);
  });

  it('the app notices the damage on its own, heals once, says so, and GitHub ends up holding every file', async () => {
    const w = world();
    const d = await w.device('device');
    put(d.root, 'day1.md', 'pushed before the crash'); // strandedTip's seed push carries it to GitHub
    await strandedTip(w, d);
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(d.transport, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    await engine.addSpace(d.space);
    await engine.syncSpace(d.space);
    // WHY waitFor: syncSpace resolves when the corrupt first attempt ends; the healed rerun is fire-and-forget behind it.
    await vi.waitFor(() => expect(events.some(e => e.type === 'synced' && e.pushed)).toBe(true), { timeout: 120_000 });
    await engine.stop();

    expect(events.some(e => e.type === 'notice')).toBe(true);
    expect(events.filter(e => e.type === 'error')).toEqual([]); // the engine heals at most once per launch
    const r = w.remote();
    expect(r.files).toEqual(['day1.md', 'pushed.md', 'stranded.md']);
    expect(r.read('stranded.md')).toBe('local only');
    expect(r.read('day1.md')).toBe('pushed before the crash');
  });

  describe('light repair never turns an unapplied download into pushed edits (two devices)', () => {
    it("keeps a peer's new file and applies a peer's deletion when this device's tip is readable", async () => {
      const w = world();
      const a = await w.device('A');
      put(a.root, 'shared.txt', 'v1'); put(a.root, 'stale.txt', 'old');
      await a.transport.push(a.space, 'seed');
      const b = await w.device('B');
      await b.transport.pull(b.space);
      put(a.root, 'new.txt', 'from A'); fs.rmSync(path.join(a.root, 'stale.txt'));
      await a.transport.push(a.space, 'a edits');
      git(['fetch', '-q', 'origin', 'main'], b.env); // fetched, never applied
      expect((await b.transport.repair!(b.space)).tier).toBe(1);
      await b.transport.pull(b.space);
      await b.transport.push(b.space, 'after repair');
      expect(w.remote().files).toEqual(['new.txt', 'shared.txt']);
      expect(fs.existsSync(path.join(b.root, 'new.txt'))).toBe(true);
      expect(fs.existsSync(path.join(b.root, 'stale.txt'))).toBe(false);
    });

    it("with this device's tip unreadable: a peer's file survives and a differing local file becomes a visible copy", async () => {
      const w = world();
      const a = await w.device('A');
      put(a.root, 'shared.txt', 'v1');
      await a.transport.push(a.space, 'seed');
      const b = await w.device('B');
      await b.transport.pull(b.space);
      put(a.root, 'new.txt', 'from A'); put(a.root, 'shared.txt', 'v2 from A');
      await a.transport.push(a.space, 'a edits');
      put(b.root, 'shared.txt', 'B local edit');
      git(['add', '-A'], b.env); git(['commit', '-q', '-m', 'stranded'], b.env);
      const tip = git(['rev-parse', 'HEAD'], b.env);
      git(['fetch', '-q', 'origin', 'main'], b.env);
      truncateObject(b.gitDir, tip);
      expect((await b.transport.repair!(b.space)).tier).toBe(1);
      await b.transport.pull(b.space);
      await b.transport.push(b.space, 'after repair');
      const r = w.remote();
      expect(r.files).toContain('new.txt');
      expect(r.read('shared.txt')).toBe('v2 from A');
      const copy = r.files.find(f => f.startsWith('shared (from B, '));
      expect(copy && r.read(copy)).toBe('B local edit');
    });
  });
});
