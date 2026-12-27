// "Restore from GitHub" on a device that has never been paired: it gets its set of one first, and only once GitHub has answered.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreFromGithubNow } from '../../src/main/mesh/switchover/restore-github';

const state = vi.hoisted(() => ({ inSet: false, rosterCount: 0, github: true, repair: false, calls: [] as string[] }));
vi.mock('../../src/main/mesh/boot-hook', () => ({
  runningMeshForImport: async () => ({ chatRoots: {}, svc: {
    inSet: () => state.inSet, status: () => ({ rosterCount: state.rosterCount }),
    createSet: async () => { state.calls.push('createSet'); state.inSet = true; },
    switchoverPieces: () => { state.calls.push('restore'); throw new Error('far enough'); },
    chatFeedPoke: async () => {},
  } }),
}));
vi.mock('../../src/main/mesh/active', () => ({ needsRepairNow: () => state.repair }));
vi.mock('../../src/main/github-client', () => ({ getGithubClient: () => (state.github ? { api: async () => ({ status: 200, json: { login: 'someone' } }), getToken: async () => null } : null) }));
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => {} }));

beforeEach(() => { Object.assign(state, { inSet: false, rosterCount: 0, github: true, repair: false, calls: [] }); });
const run = () => restoreFromGithubNow({ cloudSync: true });

describe('restore on a device that was never paired', () => {
  it('makes its set of one and restores', async () => {
    await run();
    expect(state.calls).toEqual(['createSet', 'restore']);
  });
  it('makes nothing when GitHub is not connected', async () => {
    state.github = false;
    expect(await run()).toEqual({ ok: false, failure: { reason: 'no-github' } });
    expect(state.calls).toEqual([]);
  });
  it('a removed device and one that lost its key are still told to pair', async () => {
    for (const was of [{ rosterCount: 3 }, { repair: true }]) {
      Object.assign(state, { rosterCount: 0, repair: false }, was);
      expect(await run()).toEqual({ ok: false, failure: { reason: 'not-paired' } });
    }
    expect(state.calls).toEqual([]);
  });
});
