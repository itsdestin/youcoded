// The home folder is never a synced project: no chip about sync for it, and the enable-sync act refuses it.
import { describe, it, expect } from 'vitest';
import { syncDotFor, syncPillFor, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

const status: SyncStatusData = { enabled: true, devicesSync: true, home: '/home/u', spaces: [], recentEvents: [] };

describe('the home folder and sync', () => {
  it('has no sync chip, however the path is written', () => {
    expect(syncDotFor('/home/u/', status)).toBeNull();
    expect(syncPillFor('/home/u', status)).toBeNull();
  });
  it('leaves a folder inside it as before', () => {
    expect(syncPillFor('/home/u/proj', status)).not.toBeNull();
  });
});
