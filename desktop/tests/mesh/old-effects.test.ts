// The old sync's side of the switch-over: honest outcomes for the last sync, and no-ops on a device that never used GitHub sync.
import { describe, expect, it } from 'vitest';
import { oldSyncEffects, type OldSyncPort } from '../../src/main/mesh/switchover/old-effects';

const port = (o: Partial<OldSyncPort> & { calls?: string[] }): OldSyncPort => ({
  githubSyncOn: () => true, lastSync: async () => [], setPullOff: async (off) => { o.calls?.push(off ? 'off' : 'on'); }, ...o,
});

describe('the old sync actions of the switch-over', () => {
  it('a device that never used GitHub sync does nothing and succeeds, without asking GitHub', async () => {
    let asked = false;
    const fx = oldSyncEffects(port({ githubSyncOn: () => false, lastSync: async () => { asked = true; return []; } }));
    expect(await fx.runLastSync()).toEqual({ ok: true }); expect(asked).toBe(false);
  });
  it('the last sync succeeds only when every space finished', async () => {
    expect(await oldSyncEffects(port({ lastSync: async () => [{ spaceId: 'a', ok: true, reason: null }, { spaceId: 'b', ok: true, reason: null }] })).runLastSync()).toEqual({ ok: true });
  });
  it('one space that did not finish fails the last sync and names it', async () => {
    const r = await oldSyncEffects(port({ lastSync: async () => [{ spaceId: 'a', ok: true, reason: null }, { spaceId: 'b', ok: false, reason: 'could not reach GitHub' }] })).runLastSync();
    expect(r).toMatchObject({ ok: false }); expect(JSON.stringify(r)).toContain('b'); expect(JSON.stringify(r)).toContain('1 of 2');
  });
  it('a last sync that throws is a failure, never a success', async () => {
    expect(await oldSyncEffects(port({ lastSync: async () => { throw new Error('boom'); } })).runLastSync()).toMatchObject({ ok: false });
  });
  it('turning the old pull off and back on goes through the port both ways', async () => {
    const calls: string[] = []; const fx = oldSyncEffects(port({ calls }));
    await fx.disableOldPull(); await fx.enableOldPull(); expect(calls).toEqual(['off', 'on']);
  });
});
