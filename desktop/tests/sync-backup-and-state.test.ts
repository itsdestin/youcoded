// The quiet machinery around folder sync: what never leaves a device, the once-a-day backup of every synced folder, and
// the small settings file that remembers whether sync is on, where each folder's GitHub copy lives and when it last synced.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isIgnoredPath, conflictCopyName, DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES,
} from '../src/main/sync-spaces/guards';
import { nextGcCounter } from '../src/main/sync-spaces/gc-policy';
import { isBackupDue, datedFolderName, foldersToPrune, DailyBackup, backupExcludes } from '../src/main/sync-spaces/daily-backup';
import { loadSpaceBackupTargets } from '../src/main/sync-spaces/backup-targets';
import { SpaceManager, provisionGithubRemote } from '../src/main/sync-spaces/space-manager';
import type { SyncSpace } from '../src/main/sync-spaces/types';
import type { BackendInstance } from '../src/main/sync-state';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-bs-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

describe('what never leaves a device, and how clashes are named', () => {
  it('secrets, junk folders and abandoned import temps are skipped at any depth; ordinary look-alikes are not', () => {
    const skipped = [
      'node_modules/x/i.js', 'node_modules', 'dist/bundle.js', 'sub/__pycache__/mod.pyc', '.env', 'sub/dir/.env', '.DS_Store',
      'secrets/server.pem', 'id_rsa', 'id_rsa.pub', '.env.local', 'app/gcp.credentials.json',
      'Leases/0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b0001.json', // heartbeat files once drowned a real repo in commits
      'Pages/money/.swap-a1b2c3/run.mjs', 'Pages/money/.swap-a1b2c3',
      '.youcoded-import-1234-5678-budget.xlsx.part', 'docs/.youcoded-import-1-2-notes.md.part',
    ];
    const kept = ['docs/notes.md', 'src/main.ts', '.environment', 'Leases.md', 'docs/Leases-2026.xlsx',
      // a person's own "Leases" folder (rental papers) syncs; only the app's own heartbeat files are skipped
      'Leases/flat 2.pdf', 'Recipes/Leases/0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b0001.json', 'Leases', 'chapter.part', 'docs/thesis.part', 'Pages/money/swap-notes.md', ''];
    for (const p of skipped) expect(isIgnoredPath(p), p).toBe(true);
    for (const p of kept) expect(isIgnoredPath(p), p).toBe(false);
    // A folder-only pattern ignores a folder of that name (and what is inside it) but not a plain file with the same name.
    expect(isIgnoredPath('build')).toBe(true);
    expect(isIgnoredPath('build', false)).toBe(false);
    expect(isIgnoredPath('deploy/target', false)).toBe(false);
    expect(isIgnoredPath('build/out.js', false)).toBe(true);
    for (const p of ['node_modules/', '.youcoded/', '.git/', '.env', '*.pem', '.DS_Store']) expect(DEFAULT_IGNORES).toContain(p);
    expect(MAX_SYNC_FILE_BYTES).toBe(50 * 1024 * 1024);
  });

  it('a clashing edit becomes a visible copy named for the device and day', () => {
    const d = new Date('2026-07-03T14:00:00Z');
    expect(conflictCopyName('docs/notes.md', 'Laptop', d)).toBe('docs/notes (from Laptop, 2026-07-03).md');
    expect(conflictCopyName('Makefile', 'Laptop', d)).toBe('Makefile (from Laptop, 2026-07-03)');
  });

  it('housekeeping runs on every Nth sync and a mangled counter never wedges sync', () => {
    const gc = (prev: number, n: number) => nextGcCounter(prev, n);
    expect(gc(0, 50)).toEqual({ counter: 1, shouldGc: false });
    expect(gc(49, 50)).toEqual({ counter: 50, shouldGc: true });
    expect(gc(50, 50).shouldGc).toBe(false);
    expect(gc(99, 50).shouldGc).toBe(true);
    for (const bad of [NaN, -5, 3.7, undefined as unknown as number]) expect(gc(bad, 50)).toEqual({ counter: 1, shouldGc: false });
    for (const bad of [0, NaN]) expect(gc(49, bad).shouldGc).toBe(true); // falls back to 50
    expect([0, 1, 2, 3].map(p => gc(p, 2).shouldGc)).toEqual([false, true, false, true]);
  });
});

describe('where the daily backup goes', () => {
  const backend = (id: string, type: BackendInstance['type'], syncEnabled = true, config: Record<string, string> = {}) =>
    ({ id, label: id, type, syncEnabled, config }) as BackendInstance;
  const targets = (backends: BackendInstance[]) => loadSpaceBackupTargets(async () => ({ backends }));

  it('only Drive and iCloud destinations that were switched on get a snapshot, in order, with defaults filled in', async () => {
    expect(await targets([
      backend('drive-a', 'drive', true, { rcloneRemote: 'personal', DRIVE_ROOT: 'My Files' }),
      backend('drive-paused', 'drive', false),
      backend('icloud-a', 'icloud', true, { ICLOUD_PATH: '/fixtures/cloud-a' }),
      backend('github', 'github'),
      backend('icloud-paused', 'icloud', false, { ICLOUD_PATH: '/fixtures/paused' }),
      backend('drive-b', 'drive', true, { rcloneRemote: 'work', DRIVE_ROOT: 'Work' }),
    ])).toEqual([
      { type: 'drive', base: 'personal:My Files' }, { type: 'icloud', base: '/fixtures/cloud-a' }, { type: 'drive', base: 'work:Work' },
    ]);
    // Anything that is not literally "true" is not consent; an iCloud with no folder has nowhere to go.
    const odd = [false, undefined, null, 0, 1, '', 'false', 'true'].map(f => ({ ...backend(String(f), 'drive'), syncEnabled: f })) as unknown as BackendInstance[];
    expect(await targets([...odd, backend('icloud', 'icloud'), backend('blank', 'icloud', true, { ICLOUD_PATH: '' })])).toEqual([]);
    expect(await targets([])).toEqual([]);
    // Missing settings take the defaults; an explicitly empty one stays empty (and the input is not modified).
    const entries = [
      backend('defaults', 'drive'), backend('remote', 'drive', true, { rcloneRemote: '' }),
      backend('root', 'drive', true, { DRIVE_ROOT: '' }), backend('both', 'drive', true, { rcloneRemote: '', DRIVE_ROOT: '' }),
    ];
    entries.forEach(e => { Object.freeze(e.config); Object.freeze(e); });
    expect((await targets(Object.freeze(entries) as unknown as BackendInstance[])).map(t => t.base)).toEqual(['gdrive:Claude', ':Claude', 'gdrive:', ':']);
  });

  // A phone has no rclone, so its Drive entries must never be a target.
  describe('backup targets on a phone', () => {
    afterEach(async () => { (await import('../src/main/backup-platform')).setRunningOnPhone(false); });
    const mixed = [
      backend('drive-a', 'drive', true, { rcloneRemote: 'personal', DRIVE_ROOT: 'My Files' }),
      backend('icloud-a', 'icloud', true, { ICLOUD_PATH: '/fixtures/cloud-a' }),
    ];

    it('leaves Drive out on the phone\'s own backend and keeps it everywhere else', async () => {
      const platform = await import('../src/main/backup-platform');
      expect(await targets(mixed)).toHaveLength(2); // a computer (the default): both
      platform.setRunningOnPhone(true);
      expect(await targets(mixed)).toEqual([{ type: 'icloud', base: '/fixtures/cloud-a' }]);
    });

    it('targetForBackend builds one destination, including a paused one (a manual "Upload now")', async () => {
      const { targetForBackend } = await import('../src/main/sync-spaces/backup-targets');
      expect(targetForBackend(backend('d', 'drive', false, { rcloneRemote: 'w', DRIVE_ROOT: 'X' }))).toEqual({ type: 'drive', base: 'w:X' });
      expect(targetForBackend(backend('i', 'icloud', false, { ICLOUD_PATH: '/p' }))).toEqual({ type: 'icloud', base: '/p' });
      expect(targetForBackend(backend('g', 'github'))).toBeNull();
      expect(targetForBackend(backend('i2', 'icloud', true, { ICLOUD_PATH: '' }))).toBeNull();
      (await import('../src/main/backup-platform')).setRunningOnPhone(true);
      expect(targetForBackend(backend('d', 'drive', true))).toBeNull();
    });
  });

  it('the backup is due once per UTC day, and only dated folders older than 30 days go (never the newest)', () => {
    expect(isBackupDue(null, new Date('2026-07-03T10:00:00Z'))).toBe(true);
    expect(isBackupDue('2026-07-03', new Date('2026-07-03T23:00:00Z'))).toBe(false);
    expect(isBackupDue('2026-07-02', new Date('2026-07-03T00:10:00Z'))).toBe(true);
    expect(datedFolderName(new Date('2026-07-03T14:00:00Z'))).toBe('2026-07-03');
    const now = new Date('2026-07-03T00:00:00Z');
    expect(foldersToPrune(['2026-07-01', '2026-05-01', 'junk', '2026-06-04'], now, 30)).toEqual(['2026-05-01']);
    expect(foldersToPrune(['2020-01-01', '2020-02-01'], now, 30)).toEqual(['2020-01-01']);
  });
});

describe('the daily backup run', () => {
  const today = () => datedFolderName(new Date());
  const mkSpace = (name: string): SyncSpace => {
    const root = path.join(tmp, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.md'), name);
    return { id: `project:${name}`, kind: 'project', root };
  };
  const dayDir = (base: string, space: string) => path.join(base, 'Backup', 'spaces', today(), space);

  it('copies without secrets or junk, closes the day, then does nothing more until tomorrow', async () => {
    const space = mkSpace('demo');
    fs.mkdirSync(path.join(space.root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(space.root, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(space.root, 'node_modules', 'pkg', 'i.js'), 'x');
    const base = path.join(tmp, 'icloud');
    const markerPath = path.join(tmp, 'marker');
    const logs: string[] = [];
    const job = new DailyBackup({ markerPath });
    await job.runIfDue([space], [{ type: 'icloud', base }], m => logs.push(m));

    // Read the day back from the marker so a run straddling UTC midnight cannot flake.
    const marker = fs.readFileSync(markerPath, 'utf8');
    expect(marker).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const dest = path.join(base, 'Backup', 'spaces', marker, 'project-demo');
    expect(fs.readFileSync(path.join(dest, 'notes.md'), 'utf8')).toBe('demo');
    expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'node_modules'))).toBe(false);
    expect(logs).toHaveLength(1); // one "completed" line

    fs.writeFileSync(path.join(space.root, 'later.md'), 'x');
    await job.runIfDue([space], [{ type: 'icloud', base }], m => logs.push(m));
    expect(fs.existsSync(path.join(dest, 'later.md'))).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it('a failed copy keeps old snapshots and leaves the day open, then retries only what failed', async () => {
    const base = path.join(tmp, 'icloud');
    const old = path.join(base, 'Backup', 'spaces', '2020-01-01', 'project-a');
    fs.mkdirSync(old, { recursive: true });
    const good = mkSpace('good');
    const bad = mkSpace('bad');
    const markerPath = path.join(tmp, 'marker');
    const job = new DailyBackup({ markerPath });
    // Injected: a missing folder is skipped, not failed.
    const realCopy = (job as any).copySpace.bind(job);
    let badFails = true;
    vi.spyOn(job as any, 'copySpace').mockImplementation((async (sp: SyncSpace, ...rest: any[]) => {
      if (sp.id === 'project:bad' && badFails) throw new Error('disk said no');
      return realCopy(sp, ...rest);
    }) as any);
    const logs: string[] = [];
    await job.runIfDue([good, bad], [{ type: 'icloud', base }], m => logs.push(m));
    // With no fresh snapshot, pruning would only shrink what can be recovered.
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(logs.length).toBeGreaterThan(0);
    const failedLogs = logs.length;

    badFails = false;
    fs.writeFileSync(path.join(bad.root, 'notes.md'), 'bad');
    fs.writeFileSync(path.join(good.root, 'later.md'), 'x');
    await job.runIfDue([good, bad], [{ type: 'icloud', base }], m => logs.push(m));
    expect(fs.readFileSync(path.join(dayDir(base, 'project-bad'), 'notes.md'), 'utf8')).toBe('bad');
    expect(fs.existsSync(path.join(dayDir(base, 'project-good'), 'later.md'))).toBe(false); // not redone
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
    expect(fs.existsSync(old)).toBe(false); // pruned once today's snapshot landed
    expect(logs.length).toBeGreaterThan(failedLogs);
  });

  // One missing folder must not block pruning or the day's marker for the destination.
  it('a space whose folder is missing is skipped — the others still land, old snapshots prune, the day closes', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-'));
    const base = path.join(tmp, 'icloud');
    const old = path.join(base, 'Backup', 'spaces', '2020-01-01', 'project-a');
    fs.mkdirSync(old, { recursive: true });
    const good = mkSpace('good');
    const gone: SyncSpace = { id: 'project:gone', kind: 'project', root: path.join(tmp, 'deleted-project') };
    const markerPath = path.join(tmp, 'marker');
    const logs: string[] = [];
    await new DailyBackup({ markerPath }).runIfDue([good, gone], [{ type: 'icloud', base }], m => logs.push(m));
    expect(fs.readFileSync(path.join(base, 'Backup', 'spaces', today(), 'project-good', 'notes.md'), 'utf8')).toBe('good');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
    expect(fs.existsSync(old)).toBe(false);
    expect(logs.some(m => m.includes('project:gone') && m.includes('missing'))).toBe(true);
  });

  it("one destination's success does not end another destination's retries", async () => {
    const space = mkSpace('s');
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    fs.writeFileSync(b, 'a file where the folder should be');
    const markerPath = path.join(tmp, 'marker');
    const job = new DailyBackup({ markerPath });
    const both = [{ type: 'icloud' as const, base: a }, { type: 'icloud' as const, base: b }];
    await job.runIfDue([space], both, () => {});
    expect(fs.existsSync(markerPath)).toBe(false);
    fs.rmSync(b);
    await job.runIfDue([space], both, () => {});
    expect(fs.readFileSync(path.join(dayDir(b, 'project-s'), 'notes.md'), 'utf8')).toBe('s');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
  });

  it("an older device's copy never replaces a newer file in the shared dated folder", async () => {
    const base = path.join(tmp, 'icloud');
    const newer = mkSpace('laptop/s');
    const older = mkSpace('desktop/s');
    fs.writeFileSync(path.join(older.root, 'notes.md'), 'stale');
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(path.join(older.root, 'notes.md'), past, past);
    newer.id = older.id = 'project:s';
    await new DailyBackup({ markerPath: path.join(tmp, 'm1') }).runIfDue([newer], [{ type: 'icloud', base }], () => {});
    await new DailyBackup({ markerPath: path.join(tmp, 'm2') }).runIfDue([older], [{ type: 'icloud', base }], () => {});
    expect(fs.readFileSync(path.join(dayDir(base, 'project-s'), 'notes.md'), 'utf8')).toBe('laptop/s');
  });
});

describe('DailyBackup leaves Antigravity chats out of the Personal space backup', () => {
  let tmp: string;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  // Antigravity chats stay on their own computer: nothing of them leaves through sync or the
  // daily backup.
  it('copies the other chats\' records and names, not Antigravity\'s (iCloud)', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-agy-'));
    const root = path.join(tmp, 'Personal');
    const base = path.join(tmp, 'icloud');
    for (const folder of ['Conversations', 'ConversationNames']) {
      for (const provider of ['antigravity', 'claude']) {
        fs.mkdirSync(path.join(root, folder, provider), { recursive: true });
        fs.writeFileSync(path.join(root, folder, provider, 'a.json'), '{}');
      }
    }
    const markerPath = path.join(tmp, 'marker');
    await new DailyBackup({ markerPath }).runIfDue([{ id: 'personal', kind: 'personal', root }], [{ type: 'icloud', base }], () => {});
    const dest = path.join(base, 'Backup', 'spaces', fs.readFileSync(markerPath, 'utf8'), 'personal');
    expect(fs.existsSync(path.join(dest, 'Conversations', 'claude', 'a.json'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'ConversationNames', 'claude', 'a.json'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'Conversations', 'antigravity'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'ConversationNames', 'antigravity'))).toBe(false);
  });

  // WHY: "Back up now" is a second door to the same copy. The button and the Antigravity rule were built on separate
  // branches, so this pins that the button leaves the same chats out as the daily timer.
  it('"Back up now" leaves them out too', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-agy-now-'));
    const root = path.join(tmp, 'Personal');
    const base = path.join(tmp, 'icloud');
    for (const provider of ['antigravity', 'claude']) {
      fs.mkdirSync(path.join(root, 'Conversations', provider), { recursive: true });
      fs.writeFileSync(path.join(root, 'Conversations', provider, 'a.json'), '{}');
    }
    const res = await new DailyBackup({ markerPath: path.join(tmp, 'marker') }).runNow([{ id: 'personal', kind: 'personal', root }], [{ type: 'icloud', base }], () => {});
    expect(res.ok).toBe(true);
    const dest = path.join(base, 'Backup', 'spaces', datedFolderName(new Date()), 'personal');
    expect(fs.existsSync(path.join(dest, 'Conversations', 'claude', 'a.json'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'Conversations', 'antigravity'))).toBe(false);
  });

  it('gives Google Drive the same folders to leave out, anchored to the space, and only for the Personal space', () => {
    expect(backupExcludes({ id: 'personal', kind: 'personal', root: '/x' })).toEqual(expect.arrayContaining(['--exclude', '/Conversations/antigravity/**', '/ConversationNames/antigravity/**']));
    expect(backupExcludes({ id: 'project:p', kind: 'project', root: '/x' }).join(' ')).not.toContain('antigravity');
  });
});

// "Back up now" must copy conversations and project files too.
describe('DailyBackup.runNow', () => {
  let tmp: string;
  afterEach(() => { vi.restoreAllMocks(); if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const today = () => datedFolderName(new Date());
  const setup = () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-now-'));
    const root = path.join(tmp, 'space');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.md'), 'v1');
    const space: SyncSpace = { id: 'project:demo', kind: 'project', root };
    return { space, root, base: path.join(tmp, 'icloud'), markerPath: path.join(tmp, 'marker') };
  };

  it('copies even though today\'s marker says the day is done, and leaves the marker alone', async () => {
    const { space, base, markerPath } = setup();
    fs.writeFileSync(markerPath, today()); // the daily timer already finished today
    const job = new DailyBackup({ markerPath });
    await job.runIfDue([space], [{ type: 'icloud', base }], () => {});
    expect(fs.existsSync(path.join(base, 'Backup'))).toBe(false); // the timer correctly did nothing
    const res = await job.runNow([space], [{ type: 'icloud', base }], () => {});
    expect(res).toEqual({ ok: true, failures: [] });
    expect(fs.readFileSync(path.join(base, 'Backup', 'spaces', today(), 'project-demo', 'notes.md'), 'utf8')).toBe('v1');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today()); // unchanged value, not rewritten by runNow
  });

  it('picks up changes made since an earlier run the same day', async () => {
    const { space, root, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    await job.runNow([space], [{ type: 'icloud', base }], () => {});
    await new Promise(r => setTimeout(r, 20)); // a later mtime than the first copy
    fs.writeFileSync(path.join(root, 'notes.md'), 'v2');
    fs.writeFileSync(path.join(root, 'added.md'), 'new');
    await job.runNow([space], [{ type: 'icloud', base }], () => {});
    const dest = path.join(base, 'Backup', 'spaces', today(), 'project-demo');
    expect(fs.readFileSync(path.join(dest, 'added.md'), 'utf8')).toBe('new');
  });

  it('does NOT close the day: with no marker before, there is still none after (one destination must not close it for the rest)', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    await job.runNow([space], [{ type: 'icloud', base }], () => {});
    expect(fs.existsSync(markerPath)).toBe(false);
    // ...and the next hourly check only has to finish the day (nothing is copied again).
    const copy = vi.spyOn(job as any, 'copySpace');
    await job.runIfDue([space], [{ type: 'icloud', base }], () => {});
    expect(copy).not.toHaveBeenCalled();
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
  });

  it('uses the destinations it is given, so a paused one the person asked for by name is included', async () => {
    const { space, base, markerPath } = setup();
    // The timer's own list (loadSpaceBackupTargets) leaves paused destinations out; runNow takes what it is handed.
    await new DailyBackup({ markerPath }).runNow([space], [{ type: 'icloud', base }], () => {});
    expect(fs.existsSync(path.join(base, 'Backup', 'spaces', today(), 'project-demo', 'notes.md'))).toBe(true);
  });

  it('reports a failed copy with the tool\'s own words, and does not prune on it', async () => {
    const { space, base, markerPath } = setup();
    const old = path.join(base, 'Backup', 'spaces', '2020-01-01', 'project-a');
    fs.mkdirSync(old, { recursive: true });
    const job = new DailyBackup({ markerPath });
    vi.spyOn(job as any, 'copySpace').mockRejectedValue(Object.assign(new Error('x'), { stderr: 'token expired' }));
    const res = await job.runNow([space], [{ type: 'icloud', base }], () => {});
    expect(res.ok).toBe(false);
    expect(res.failures).toEqual([{ target: { type: 'icloud', base }, message: 'token expired' }]);
    expect(fs.existsSync(old)).toBe(true);
  });

  it('says which destination is being copied to while a copy runs, and nothing before or after (B-1)', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    expect(job.copyingTargets()).toEqual([]);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let seen: string[] = [];
    vi.spyOn(job as any, 'copySpace').mockImplementation(async () => { seen = job.copyingTargets(); await gate; });
    const run = job.runNow([space], [{ type: 'icloud', base }], () => {});
    await vi.waitFor(() => expect(seen).toEqual([`icloud|${base}`]));
    release();
    await run;
    expect(job.copyingTargets()).toEqual([]);
  });

  it('stops saying a copy is running when it failed too', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    vi.spyOn(job as any, 'copySpace').mockRejectedValue(new Error('x'));
    await job.runNow([space], [{ type: 'icloud', base }], () => {});
    expect(job.copyingTargets()).toEqual([]);
  });

  it('never overlaps itself or the hourly timer: a second run waits, a duplicate tap joins, the timer skips', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    let inFlight = 0; let maxInFlight = 0; let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    vi.spyOn(job as any, 'copySpace').mockImplementation(async () => {
      calls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await gate; inFlight--;
    });
    const target = { type: 'icloud' as const, base };
    const first = job.runNow([space], [target], () => {});
    const duplicate = job.runNow([space], [target], () => {});          // same button tapped again
    const other = job.runNow([space], [{ type: 'icloud', base: base + '2' }], () => {}); // a different destination
    const logs: string[] = [];
    await job.runIfDue([space], [target], m => logs.push(m));            // the hourly timer fires meanwhile
    expect(logs.some(m => m.includes('already running'))).toBe(true);
    release();
    await Promise.all([first, duplicate, other]);
    expect(maxInFlight).toBe(1);
    expect(calls).toBe(2); // the duplicate joined the first run instead of copying again
  });

  // Review M4: a manual run that arrives while the hourly timer is mid-copy waits for it; they never copy at once.
  it('a "Back up now" tapped while the hourly timer is copying waits for the timer to finish', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let first = true;
    vi.spyOn(job as any, 'copySpace').mockImplementation(async () => {
      const who = first ? 'timer' : 'manual'; first = false;
      events.push(`${who} start`);
      if (who === 'timer') await gate;
      events.push(`${who} end`);
    });
    const target = { type: 'icloud' as const, base };
    const timer = job.runIfDue([space], [target], () => {});
    await vi.waitFor(() => expect(events).toEqual(['timer start'])); // the timer is now inside its copy
    const manual = job.runNow([space], [target], () => {});
    // settle: a NEGATIVE check — give the manual run time to (wrongly) start before asserting it has not.
    await new Promise(r => setTimeout(r, 30));
    expect(events).toEqual(['timer start']); // the manual run has not started
    release();
    await Promise.all([timer, manual]);
    expect(events).toEqual(['timer start', 'timer end', 'manual start', 'manual end']);
  });

  it('the hourly timer cannot start a second copy on top of itself either', async () => {
    const { space, base, markerPath } = setup();
    const job = new DailyBackup({ markerPath });
    let inFlight = 0; let maxInFlight = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    vi.spyOn(job as any, 'copySpace').mockImplementation(async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await gate; inFlight--;
    });
    const t = [{ type: 'icloud' as const, base }];
    const a = job.runIfDue([space], t, () => {});
    const b = job.runIfDue([space], t, () => {});
    await new Promise(r => setTimeout(r, 10));
    release();
    await Promise.all([a, b]);
    expect(maxInFlight).toBe(1);
  });
});

describe('the sync settings file', () => {
  let stateFile: string;
  beforeEach(() => { stateFile = path.join(tmp, 'toolkit-state', 'sync-spaces.json'); });
  const make = (provisionRemote: (n: string) => Promise<string> = vi.fn()) => new SpaceManager({ stateFile, provisionRemote });
  const readDisk = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const URL1 = 'https://github.com/u/youcoded-sync-personal.git';
  const personal: SyncSpace = { id: 'personal', kind: 'personal', root: '' };

  it('turning sync on, a folder\'s GitHub address and its last sync all survive a restart; a corrupt file starts fresh and heals', async () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{not json!!');
    const m = make();
    expect(m.isEnabled()).toBe(false);
    expect(m.remoteFor('personal')).toBeNull();
    expect(m.lastSyncFor('personal')).toBeNull(); // never synced: the panel must not claim otherwise
    m.setEnabled(true);
    m.recordRemote('personal', URL1);
    m.recordSyncSuccess('personal', 1_800_000_000_000);
    expect(m.isEnabled() && m.remoteFor('personal') === URL1).toBe(true); // visible at once, before the write lands
    await m.flush();
    const m2 = make();
    expect([m2.isEnabled(), m2.remoteFor('personal'), m2.lastSyncFor('personal'), m2.lastSyncFor('project:other')])
      .toEqual([true, URL1, 1_800_000_000_000, null]);
    m2.recordSyncSuccess('personal', 1_800_000_000_500);
    expect(m2.lastSyncFor('personal')).toBe(1_800_000_000_500);
  });

  it('a brief read error (file busy) does not overwrite the real settings with defaults, and the change is kept for a retry', async () => {
    const m = make();
    m.setEnabled(true);
    m.recordRemote('personal', URL1);
    await m.flush();
    const real = fs.readFileSync(stateFile, 'utf8');
    const spy = vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    m.recordSyncSuccess('personal', 123);
    await expect(m.flush()).rejects.toThrow('busy');
    expect(fs.readFileSync(stateFile, 'utf8')).toBe(real); // untouched
    spy.mockRestore();
    await m.flush(); // the retry carries the kept change
    const m2 = make();
    expect([m2.isEnabled(), m2.remoteFor('personal'), m2.lastSyncFor('personal')]).toEqual([true, URL1, 123]);
  });

  it('a folder\'s GitHub repo is created once and remembered; a failed attempt records nothing and can be retried', async () => {
    const provision = vi.fn()
      .mockRejectedValueOnce(new Error('not signed in'))
      .mockImplementation(async (name: string) => `https://github.com/u/${name}.git`);
    const m = make(provision);
    await expect(m.ensureRemote(personal)).rejects.toThrow('not signed in');
    expect(m.remoteFor('personal')).toBeNull();
    const url = await m.ensureRemote(personal);
    expect(url).toBe(URL1);
    expect(await m.ensureRemote(personal)).toBe(url);
    expect(provision).toHaveBeenCalledTimes(2); // the failure, then exactly one success
    // A settings file that cannot be written is reported to the caller, not swallowed.
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('EACCES'));
    await expect(make(async () => URL1).ensureRemote({ ...personal, id: 'project:r' })).rejects.toThrow();
  });

  it('GitHub setup passes the client\'s result or error straight through, and says so when nobody is signed in', async () => {
    const client = { createPrivateRepo: vi.fn(async () => URL1) };
    await expect(provisionGithubRemote('youcoded-sync-personal', client)).resolves.toBe(URL1);
    expect(client.createPrivateRepo).toHaveBeenCalledWith('youcoded-sync-personal');
    const original = Object.assign(new Error('expired'), { syncErrorCode: 'github-auth' });
    await expect(provisionGithubRemote('r', { createPrivateRepo: async () => { throw original; } })).rejects.toBe(original);
    await expect(provisionGithubRemote('r', null)).rejects.toMatchObject({ syncErrorCode: 'github-auth' });
  });

  it('reads stay in memory: after the first read no blocking file call happens, however many syncs finish', async () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ enabled: true, remotes: { personal: 'u' } }));
    const m = make();
    expect(m.isEnabled()).toBe(true); // the one startup read
    const blocking = ['readFileSync', 'writeFileSync', 'renameSync', 'mkdirSync'].map(k => vi.spyOn(fs, k as 'readFileSync'));
    for (let i = 0; i < 5; i++) {
      m.recordSyncSuccess('personal', 1000 + i);
      expect([m.isEnabled(), m.remoteFor('personal'), m.lastSyncFor('personal')]).toEqual([true, 'u', 1000 + i]);
    }
    await m.flush();
    for (const s of blocking) expect(s).not.toHaveBeenCalled();
    expect(readDisk().lastSync).toEqual({ personal: 1004 });
  });

  it('several folders finishing together: every stamp lands, writes never overlap and they coalesce', async () => {
    const m = make();
    const realWrite = fs.promises.writeFile;
    let inFlight = 0, maxInFlight = 0, writes = 0;
    let finishWrite!: () => void;
    const slowDisk = new Promise<void>(r => { finishWrite = r; });
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args: unknown[]) => {
      // Only this manager's temp file counts: fs.promises is shared by the whole test process.
      if (!String(args[0]).startsWith(stateFile)) return (realWrite as (...a: unknown[]) => Promise<void>)(...args);
      inFlight++; writes++; maxInFlight = Math.max(maxInFlight, inFlight);
      await slowDisk; // a held-open write widens any race
      try { return await (realWrite as (...a: unknown[]) => Promise<void>)(...args); } finally { inFlight--; }
    });
    const ids = ['personal', 'project:a', 'project:b', 'project:c', 'project:d'];
    ids.forEach((id, i) => m.recordSyncSuccess(id, 2000 + i));
    await vi.waitFor(() => expect(inFlight).toBe(1)); // the second wave arrives while the first write is mid-flight
    ids.forEach((id, i) => m.recordSyncSuccess(id, 3000 + i));
    m.recordRemote('project:a', 'https://github.com/u/a.git');
    finishWrite();
    await m.flush();
    expect(maxInFlight).toBe(1);
    expect(writes).toBeLessThanOrEqual(2);
    expect(readDisk().lastSync).toEqual(Object.fromEntries(ids.map((id, i) => [id, 3000 + i])));
    expect(readDisk().remotes).toEqual({ 'project:a': 'https://github.com/u/a.git' });
    const m2 = make();
    for (const [i, id] of ids.entries()) expect(m2.lastSyncFor(id)).toBe(3000 + i);
  });

  it('a second app copy sharing the file: its changes are kept on our write and picked up on a later read, never overwritten by a stale re-read', async () => {
    const m = make();
    expect(m.isEnabled()).toBe(false);
    const other = (obj: unknown) => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(obj)); };
    other({ enabled: false, remotes: { personal: 'from-other-process' } });
    m.recordSyncSuccess('project:x', 42);
    await m.flush();
    expect(readDisk()).toMatchObject({ remotes: { personal: 'from-other-process' }, lastSync: { 'project:x': 42 } });
    expect(m.remoteFor('personal')).toBe('from-other-process');

    // A read once the cached copy is old kicks a background re-read that finds the other copy's change.
    other({ enabled: true, remotes: {} });
    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 60_000);
    m.isEnabled();
    await vi.waitFor(() => expect(m.isEnabled()).toBe(true));
    clock.mockRestore();

    // A re-read that was already in flight must not undo a change made while it was reading.
    const m3 = make();
    other({ enabled: false, remotes: {} });
    expect(m3.isEnabled()).toBe(false);
    const realRead = fs.promises.readFile;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async (...a: unknown[]) => {
      const old = await (realRead as (...x: unknown[]) => Promise<string>)(...a);
      await gate;
      return old;
    }).mockImplementation(realRead as never);
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 120_000);
    m3.isEnabled();
    m3.setEnabled(true);
    await m3.flush();
    release();
    // settle (negative assertion): the stale result arrives and must not undo the newer change.
    await new Promise(r => setTimeout(r, 20));
    expect(m3.isEnabled()).not.toBe(false);
    expect(readDisk().enabled).toBe(true);
  });

  it('a failed write loses nothing: memory keeps the value, flush reports it, the next write carries it', async () => {
    const m = make();
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' })).mockImplementation(realRename as never);
    m.recordSyncSuccess('personal', 111);
    await expect(m.flush()).rejects.toThrow('disk full');
    expect(m.lastSyncFor('personal')).toBe(111);
    m.recordSyncSuccess('project:a', 222);
    await m.flush();
    expect(readDisk().lastSync).toEqual({ personal: 111, 'project:a': 222 });
  });
});
