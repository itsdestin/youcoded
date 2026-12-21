import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isBackupDue, datedFolderName, foldersToPrune, DailyBackup, backupExcludes } from '../src/main/sync-spaces/daily-backup';
import type { SyncSpace } from '../src/main/sync-spaces/types';
import type { BackendInstance } from '../src/main/sync-state';

const backend = (id: string, type: BackendInstance['type'], syncEnabled = true,
  config: Record<string, string> = {}): BackendInstance => ({ id, label: id, type, syncEnabled, config });

// WHY: exercise the same configuration-to-target composition the app supplies to startSyncSpaces.
const targets = async (backends: BackendInstance[]) => {
  const { loadSpaceBackupTargets } = await import('../src/main/sync-spaces/backup-targets');
  return loadSpaceBackupTargets(async () => ({ backends }));
};

describe('automatic spaces backup targets', () => {
  it('excludes paused Drive/iCloud and GitHub while keeping enabled target order', async () => {
    expect(await targets([
      backend('drive-a', 'drive', true, { rcloneRemote: 'personal', DRIVE_ROOT: 'My Files' }),
      backend('drive-paused', 'drive', false),
      backend('icloud-a', 'icloud', true, { ICLOUD_PATH: '/fixtures/cloud-a' }),
      backend('github', 'github'),
      backend('icloud-paused', 'icloud', false, { ICLOUD_PATH: '/fixtures/paused' }),
      backend('drive-b', 'drive', true, { rcloneRemote: 'work', DRIVE_ROOT: 'Work' }),
    ])).toEqual([
      { type: 'drive', base: 'personal:My Files' },
      { type: 'icloud', base: '/fixtures/cloud-a' },
      { type: 'drive', base: 'work:Work' },
    ]);
  });

  it('skips empty/missing iCloud paths and every non-true consent flag', async () => {
    const malformed = [false, undefined, null, 0, 1, '', 'false', 'true'].map(flag => ({
      ...backend(String(flag), 'drive'), syncEnabled: flag,
    })) as unknown as BackendInstance[];
    expect(await targets([...malformed, backend('icloud', 'icloud'), backend('blank', 'icloud', true, { ICLOUD_PATH: '' })])).toEqual([]);
    expect(await targets([])).toEqual([]);
  });

  it('preserves Drive defaults, explicit empty strings and frozen input', async () => {
    const entries = [
      backend('defaults', 'drive'), backend('remote', 'drive', true, { rcloneRemote: '' }),
      backend('root', 'drive', true, { DRIVE_ROOT: '' }),
      backend('both', 'drive', true, { rcloneRemote: '', DRIVE_ROOT: '' }),
    ];
    entries.forEach(entry => { Object.freeze(entry.config); Object.freeze(entry); });
    Object.freeze(entries);
    expect(await targets(entries)).toEqual([
      { type: 'drive', base: 'gdrive:Claude' }, { type: 'drive', base: ':Claude' },
      { type: 'drive', base: 'gdrive:' }, { type: 'drive', base: ':' },
    ]);
  });
});

describe('isBackupDue', () => {
  it('due when no marker', () => expect(isBackupDue(null, new Date('2026-07-03T10:00:00Z'))).toBe(true));
  it('not due same UTC day', () => expect(isBackupDue('2026-07-03', new Date('2026-07-03T23:00:00Z'))).toBe(false));
  it('due on a new UTC day', () => expect(isBackupDue('2026-07-02', new Date('2026-07-03T00:10:00Z'))).toBe(true));
});

describe('datedFolderName', () => {
  it('is the UTC date', () => expect(datedFolderName(new Date('2026-07-03T14:00:00Z'))).toBe('2026-07-03'));
});

describe('foldersToPrune', () => {
  it('keeps 30 days, prunes older, ignores non-date names', () => {
    const now = new Date('2026-07-03T00:00:00Z');
    expect(foldersToPrune(['2026-07-01', '2026-05-01', 'junk', '2026-06-04'], now, 30))
      .toEqual(['2026-05-01']);
  });
});

// End-to-end async iCloud path: real tmp dirs, no mocks. Pins that the copy
// scrubs DEFAULT_IGNORES, the marker gates same-day re-runs, and runIfDue
// never throws — the contract the hourly timer (Task 8) relies on.
describe('DailyBackup.runIfDue (icloud end-to-end)', () => {
  let tmp: string;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  it('copies scrubbed, writes marker, no-ops same UTC day', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-'));
    const root = path.join(tmp, 'space');
    const base = path.join(tmp, 'icloud');
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.md'), 'hello');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'i.js'), 'x');
    const markerPath = path.join(tmp, 'marker');
    const logs: string[] = [];
    const space: SyncSpace = { id: 'project:demo', kind: 'project', root };
    const job = new DailyBackup({ markerPath });

    await job.runIfDue([space], [{ type: 'icloud', base }], m => logs.push(m));

    // Read the dated folder back from the marker so a run that straddles UTC
    // midnight can't flake the test.
    const marker = fs.readFileSync(markerPath, 'utf8');
    expect(marker).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const dest = path.join(base, 'Backup', 'spaces', marker, 'project-demo');
    expect(fs.readFileSync(path.join(dest, 'notes.md'), 'utf8')).toBe('hello');
    expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'node_modules'))).toBe(false);
    expect(logs.some(m => m.includes('spaces-backup completed'))).toBe(true);

    // Same UTC day → second call must no-op (marker gate), so a file added
    // after the backup does not appear in the dated folder.
    fs.writeFileSync(path.join(root, 'later.md'), 'x');
    await job.runIfDue([space], [{ type: 'icloud', base }], m => logs.push(m));
    expect(fs.existsSync(path.join(dest, 'later.md'))).toBe(false);
  });
});

describe('DailyBackup leaves Antigravity chats out of the Personal space backup', () => {
  let tmp: string;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  // WHY: Antigravity chats stay on their own computer in this version (Destin, after-walkthrough 2026-12-18): nothing of them leaves it through
  // sync, and the daily backup copies the synced spaces to a cloud drive.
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

  it('gives Google Drive the same folders to leave out, anchored to the space, and only for the Personal space', () => {
    expect(backupExcludes({ id: 'personal', kind: 'personal', root: '/x' })).toEqual(expect.arrayContaining(['--exclude', '/Conversations/antigravity/**', '/ConversationNames/antigravity/**']));
    expect(backupExcludes({ id: 'project:p', kind: 'project', root: '/x' }).join(' ')).not.toContain('antigravity');
  });
});

describe('DailyBackup.runIfDue failure handling', () => {
  let tmp: string;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const mkSpace = (name: string): SyncSpace => {
    const root = path.join(tmp, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.md'), name);
    return { id: `project:${name}`, kind: 'project', root };
  };
  const today = () => datedFolderName(new Date());

  it('a failed copy keeps old snapshots and the day open, then retries only what failed', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-'));
    const base = path.join(tmp, 'icloud');
    const old = path.join(base, 'Backup', 'spaces', '2020-01-01', 'project-a');
    fs.mkdirSync(old, { recursive: true });
    const good = mkSpace('good');
    const bad: SyncSpace = { id: 'project:bad', kind: 'project', root: path.join(tmp, 'not-yet') };
    const markerPath = path.join(tmp, 'marker');
    const job = new DailyBackup({ markerPath });
    const logs: string[] = [];
    await job.runIfDue([good, bad], [{ type: 'icloud', base }], m => logs.push(m));
    // WHY: with no fresh snapshot, pruning would only shrink the recovery set.
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(logs.some(m => m.includes('spaces-backup completed'))).toBe(false);

    fs.mkdirSync(bad.root);
    fs.writeFileSync(path.join(bad.root, 'notes.md'), 'bad');
    fs.writeFileSync(path.join(good.root, 'later.md'), 'x');
    await job.runIfDue([good, bad], [{ type: 'icloud', base }], m => logs.push(m));
    const day = path.join(base, 'Backup', 'spaces', today());
    expect(fs.readFileSync(path.join(day, 'project-bad', 'notes.md'), 'utf8')).toBe('bad');
    expect(fs.existsSync(path.join(day, 'project-good', 'later.md'))).toBe(false); // not redone
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
    expect(fs.existsSync(old)).toBe(false); // pruned once today's snapshot landed
  });

  it("one destination's success does not end another destination's retries", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-'));
    const space = mkSpace('s');
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    fs.writeFileSync(b, 'a file where the folder should be');
    const markerPath = path.join(tmp, 'marker');
    const job = new DailyBackup({ markerPath });
    const targets = [{ type: 'icloud' as const, base: a }, { type: 'icloud' as const, base: b }];
    await job.runIfDue([space], targets, () => {});
    expect(fs.existsSync(markerPath)).toBe(false);
    fs.rmSync(b);
    await job.runIfDue([space], targets, () => {});
    expect(fs.readFileSync(path.join(b, 'Backup', 'spaces', today(), 'project-s', 'notes.md'), 'utf8')).toBe('s');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(today());
  });

  it("an older device's copy never replaces a newer file in the shared dated folder", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-backup-'));
    const base = path.join(tmp, 'icloud');
    const newer = mkSpace('laptop/s');
    const older = mkSpace('desktop/s');
    fs.writeFileSync(path.join(older.root, 'notes.md'), 'stale');
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(path.join(older.root, 'notes.md'), past, past);
    newer.id = older.id = 'project:s';
    await new DailyBackup({ markerPath: path.join(tmp, 'm1') }).runIfDue([newer], [{ type: 'icloud', base }], () => {});
    await new DailyBackup({ markerPath: path.join(tmp, 'm2') }).runIfDue([older], [{ type: 'icloud', base }], () => {});
    expect(fs.readFileSync(path.join(base, 'Backup', 'spaces', today(), 'project-s', 'notes.md'), 'utf8')).toBe('laptop/s');
  });
});

describe('foldersToPrune keeps the newest snapshot', () => {
  it('never returns the newest dated folder, however old', () => {
    expect(foldersToPrune(['2020-01-01', '2020-02-01'], new Date('2026-07-03T00:00:00Z'), 30)).toEqual(['2020-01-01']);
  });
});
