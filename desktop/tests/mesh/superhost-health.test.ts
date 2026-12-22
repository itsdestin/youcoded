// Review F2: a Mesh that fails to start leaves the process alive, so nothing was counted, nothing rolled back and the night update never ran.
// The super-host now gives up with a failure after a limit; a cause that is not this version's fault never counts and is only retried slowly.
import { describe, expect, it, vi } from 'vitest';
import { watchStart, START_LIMIT_MS, RETRY_SLOWLY_MS, troubleFrom } from '../../src/main/headless/superhost-health';

function rig(o: { upAfter?: number; trouble?: () => 'version' | 'other' | null; network?: boolean } = {}) {
  let now = 0; const exits: Array<[number, number]> = []; let up = 0;
  const deps = {
    isUp: async () => now >= (o.upAfter ?? Infinity), trouble: o.trouble ?? (() => null), network: () => o.network ?? true,
    now: () => now, sleep: async (ms: number) => { now += ms; }, exit: (code: number) => { exits.push([code, now]); }, onUp: () => { up++; }, log: vi.fn(),
  };
  return { deps, exits, ups: () => up };
}

describe('watching the start', () => {
  it('a start that comes up is reported and never ended', async () => {
    const r = rig({ upAfter: 3000 }); await watchStart(r.deps);
    expect(r.ups()).toBe(1); expect(r.exits).toEqual([]);
  });
  it('a Mesh that failed because of this version ends at once with a failure (counted toward going back)', async () => {
    const r = rig({ trouble: () => 'version' }); await watchStart(r.deps);
    expect(r.exits).toEqual([[1, 0]]); expect(r.ups()).toBe(0);
  });
  it('one that never answers and says nothing ends with a failure after the limit, not before', async () => {
    const r = rig(); await watchStart(r.deps);
    expect(r.exits[0][0]).toBe(1); expect(r.exits[0][1]).toBeGreaterThanOrEqual(START_LIMIT_MS);
  });
  it.each([['a cause outside the version', { trouble: () => 'other' as const }], ['no network at all', { network: false }]])('%s: never counted, and retried only after a long wait', async (_n, o) => {
    const r = rig(o); await watchStart(r.deps);
    expect(r.exits).toHaveLength(1); expect(r.exits[0][0]).toBe(4); expect(r.exits[0][1]).toBeGreaterThanOrEqual(RETRY_SLOWLY_MS);
  });
  it('tells a full disk, a dead network or a locked key store from a broken build', () => {
    for (const code of ['ENOSPC', 'EACCES', 'EROFS', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNREFUSED']) expect(troubleFrom(Object.assign(new Error('x'), { code }))).toBe('other');
    expect(troubleFrom(Object.assign(new Error('x'), { name: 'MeshKeyStoreRefused' }))).toBe('other');
    expect(troubleFrom(new TypeError('x is not a function'))).toBe('version');
  });
});
