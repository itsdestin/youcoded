// With cloud sync off (the iPhone), the GitHub backup push never starts and the restore answers "not-available" before it looks at anything.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const log: string[] = [];
vi.mock('../../src/main/sync-spaces/git-transport', () => ({
  GitTransport: class {
    async init(): Promise<void> {} async ignoredDirs(): Promise<string[] | null> { return null; } async hasRemote(): Promise<boolean> { return true; } async setRemote(): Promise<void> {}
    async pull(): Promise<unknown> { log.push('pull'); return { updated: false, conflictCopies: [], contacted: true }; }
    async push(_s: unknown, _m: string, opts?: { pushOnly?: { branch: string } }): Promise<unknown> { log.push(opts?.pushOnly ? 'push-only' : 'push'); return { pushed: false, contacted: true, oversize: [] }; }
    async maybeGc(): Promise<void> {} async gitDirSizeBytes(): Promise<number> { return 0; } async repair(): Promise<unknown> { return {}; }
  },
}));
import { startSyncSpaces, stopSyncSpaces, setOldSyncPullOff, backupNow } from '../../src/main/sync-spaces/service';
import { backupRunning, cloudSyncAllowed, setCloudSyncAllowed } from '../../src/main/sync-spaces/backup-lane';
import { restoreFromGithubNow } from '../../src/main/mesh/switchover/restore-github';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { tmp } from './helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeEach(() => {
  log.length = 0; const home = tmp('home-'); process.env.HOME = home; process.env.USERPROFILE = home; expect(os.homedir()).toBe(home);
  const f = path.join(home, '.claude', 'toolkit-state', 'sync-spaces.json');
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ enabled: true, remotes: { personal: 'https://example.invalid/p.git' } }));
});
afterEach(async () => {
  setCloudSyncAllowed(true); await stopSyncSpaces(); await setOldSyncPullOff(false); await stopSyncSpaces(); setOldChatSyncOff(false);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('cloud sync off', () => {
  it('defaults to on', () => { expect(cloudSyncAllowed()).toBe(true); });
  it('the backup push never starts and "back up now" says off', async () => {
    setCloudSyncAllowed(false);
    await startSyncSpaces(async () => [], () => {}, null);
    await setOldSyncPullOff(true, true);
    // settle: a fixed wait is right before a NEGATIVE assertion (nothing was uploaded)
    await new Promise((r) => setTimeout(r, 200));
    expect(log.some((l) => l === 'push-only')).toBe(false);
    expect(backupRunning()).toBe(false);
    expect(await backupNow()).toEqual({ ok: false, failure: { reason: 'off' } });
  });
  it('with it on, the same steps do start the push-only backup', async () => {
    await startSyncSpaces(async () => [], () => {}, null);
    await setOldSyncPullOff(true, true);
    await vi.waitFor(() => expect(log.includes('push-only')).toBe(true));
  });
  it('restore answers not-available, by the option or by the device setting', async () => {
    expect(await restoreFromGithubNow({ cloudSync: false })).toEqual({ ok: false, failure: { reason: 'not-available' } });
    setCloudSyncAllowed(false);
    expect(await restoreFromGithubNow()).toEqual({ ok: false, failure: { reason: 'not-available' } });
  });
});
