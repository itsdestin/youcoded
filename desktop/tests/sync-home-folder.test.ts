// The home folder is never a synced project: its chip only says it is here, and the enable-sync act refuses it.
import { describe, it, expect } from 'vitest';
import { syncDotFor, syncPillFor, ONLY_HERE, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

const status: SyncStatusData = { enabled: true, devicesSync: true, home: '/home/u', spaces: [], recentEvents: [] };

describe('the home folder and sync', () => {
  it('says only that it is on this device, however the path is written', () => {
    expect(syncDotFor('/home/u/', status)).toMatchObject({ label: ONLY_HERE, home: true });
    expect(syncPillFor('/home/u', status)?.short).toBe(ONLY_HERE);
  });
  it('leaves a folder inside it as before', () => {
    expect(syncPillFor('/home/u/proj', status)).not.toBeNull();
  });
});
