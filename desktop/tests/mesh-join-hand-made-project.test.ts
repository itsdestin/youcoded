// A folder put into YouCoded/Projects by hand, once the devices keep projects in step: "Only on this device", not "Sync is turned off".
import { describe, expect, it } from 'vitest';
import { syncDotFor, syncPillFor, ONLY_HERE, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

const folder = '/home/p/YouCoded/Projects/garden';
const status = { enabled: false, devicesSync: true, recentEvents: [], spaces: [{ id: 'project:garden', kind: 'project', root: folder, remote: 'https://example.invalid/r.git' }] } as unknown as SyncStatusData;

describe('a project that is not switched on for the devices', () => {
  it('says it is only here, also when it has an online backup', () => {
    expect(syncDotFor(folder, status)?.label).toBe(ONLY_HERE);
    expect(syncPillFor(folder, status)?.short).toBe(ONLY_HERE);
  });
});
