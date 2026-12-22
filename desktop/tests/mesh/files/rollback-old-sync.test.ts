// Going back to the older GitHub sync after the switch: what changed since arrives there as ordinary edits and deletions, never as a comparison against the
// Mesh's history (which would bring deleted files and old text back). Real switch-over machine and driver, the real older sync service and engine, real Mesh
// services, real git; a bare repository in a temp folder stands in for GitHub, and HOME is a temp folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { setOldChatSyncOff } from '../../../src/main/conversations/old-sync-flag';
import { FileSwitchStorage, SwitchDriver } from '../../../src/main/mesh/switchover/driver';
import { oldSyncEffects } from '../../../src/main/mesh/switchover/old-effects';
import { GitTransport } from '../../../src/main/sync-spaces/git-transport';
import { repoNameForSpace } from '../../../src/main/sync-spaces/space-manager';
import { setOldSyncPullOff, startSyncSpaces, stopSyncSpaces, syncSpacesLastSync } from '../../../src/main/sync-spaces/service';
import type { SyncSpace } from '../../../src/main/sync-spaces/types';
import { serviceWorld } from '../service-world';
import { tmp } from '../helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home = '';
let W: ReturnType<typeof serviceWorld> | null = null;
beforeEach(() => { home = tmp('home-'); process.env.HOME = home; process.env.USERPROFILE = home; expect(os.homedir()).toBe(home); });
afterEach(async () => {
  await W?.stopAll(); W = null; await stopSyncSpaces(); await setOldSyncPullOff(false); await stopSyncSpaces(); setOldChatSyncOff(false);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const write = (root: string, f: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const read = (root: string, f: string): string | null => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return null; } };
const bare = (name: string): string => { const d = path.join(tmp('github-'), `${name}.git`); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', d]); return d; };
/** What GitHub holds now. */
const onGitHub = (url: string): Record<string, string> => Object.fromEntries(execFileSync('git', ['--git-dir', url, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  .filter((f) => !f.startsWith('.') && !f.startsWith('ProjectSync') && !f.startsWith('Devices')).map((f) => [f, execFileSync('git', ['--git-dir', url, 'show', `main:${f}`], { encoding: 'utf8' })]));

describe.each(['project', 'personal'] as const)('going back to the older sync (%s)', (kind) => {
  it.each([['at once', false], ['after a later start tidied the older histories', true]] as const)('%s: deletions and edits since the switch go to GitHub as they are', async (_name, restarted) => {
    const space: SyncSpace = kind === 'personal' ? { id: 'personal', kind, root: path.join(home, 'YouCoded', 'Personal') } : { id: 'project:work', kind, root: path.join(home, 'YouCoded', 'Projects', 'work') };
    fs.mkdirSync(space.root, { recursive: true });
    const url = bare(kind === 'personal' ? 'youcoded-sync-personal' : repoNameForSpace(space));
    const personalUrl = kind === 'personal' ? url : bare('youcoded-sync-personal');
    const stateFile = path.join(home, '.claude', 'toolkit-state', 'sync-spaces.json');
    write(path.dirname(stateFile), 'sync-spaces.json', JSON.stringify({ enabled: true, remotes: { personal: personalUrl, ...(kind === 'project' ? { 'project:work': url } : {}) } }));
    // before the switch
    const before = new GitTransport({ deviceName: 'A' }); await before.init(space); await before.setRemote(space, url);
    write(space.root, 'gone.txt', 'gone\n'); write(space.root, 'edited.txt', 'v1\n'); write(space.root, 'kept.txt', 'kept\n');
    await before.push(space, 'sync');
    // the switch: the Mesh takes the folder over, and things change
    W = serviceWorld(['A'], { files: true });
    const boot = async () => {
      const A = await W!.boot('A', { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: kind === 'project' ? [space.root] : [], off: [] }) });
      if (!A.svc.inSet()) await A.svc.createSet();
      if (kind === 'personal') await A.svc.syncPersonalFiles(space.root); else await A.svc.reconcileSyncedProjects();
      return A;
    };
    let A = await boot();
    fs.rmSync(path.join(space.root, 'gone.txt')); write(space.root, 'edited.txt', 'v2 after the switch\n'); write(space.root, 'new.txt', 'new\n');
    await A.svc.sharedProject(space.root)!.pump();
    if (restarted) { await W.stop('A'); A = await boot(); await A.svc.sharedProject(space.root)!.pump(); }
    await W.stopAll(); W = null;
    // the whole release is rolled back: the real machine, from `mesh`
    await setOldSyncPullOff(true);
    await startSyncSpaces(async () => [], () => {}, null);
    const dir = tmp('switch-');
    const port = { githubSyncOn: () => true, lastSync: () => syncSpacesLastSync(), setPullOff: (off: boolean, backup?: boolean) => setOldSyncPullOff(off, backup) };
    const old = oldSyncEffects(port);
    const driver = new SwitchDriver(new FileSwitchStorage(dir), { run: async (a) => {
      if (a === 'enable-old-pull') await old.enableOldPull();
      return a === 'run-last-sync' || a === 'run-import' || a === 'export-store-to-old' ? { ok: true as const } : undefined;
    } });
    await driver.load();
    // (the walk to `mesh`, with the old sync left alone, then the rollback)
    const quiet = new SwitchDriver(new FileSwitchStorage(dir), { run: async (a) => (a === 'run-last-sync' || a === 'run-import' ? { ok: true as const } : undefined) });
    await quiet.load(); await quiet.begin({ type: 'update-arrived' }); await quiet.resume(); expect(quiet.state().phase).toBe('mesh');
    await driver.load(); await driver.begin({ type: 'rollback' }); await driver.resume(); expect(driver.state().phase).toBe('rolled-back');
    const want = { 'edited.txt': 'v2 after the switch\n', 'kept.txt': 'kept\n', 'new.txt': 'new\n' };
    await vi.waitFor(() => expect(onGitHub(url)).toEqual(want), { timeout: 120_000, interval: 500 });
    expect(read(space.root, 'gone.txt')).toBeNull(); expect(read(space.root, 'edited.txt')).toBe(want['edited.txt']);
    expect(fs.readdirSync(space.root).filter((f) => f.includes('(from'))).toEqual([]);
  }, 400_000);
});
