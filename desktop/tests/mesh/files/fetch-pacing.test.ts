// The first copy's pieces and asks are bulk traffic: they ask the link for room first, wait when there is none, and the copy still completes whole.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { jobRig, CHAT } from './fetch-rig';
import { KIND_FETCH_CHUNK, KIND_FETCH_GET } from '../../../src/main/mesh/files/fetch-wire';

describe('the first copy under a relay allowance that keeps running out', () => {
  it('every piece and every ask is sent as bulk; refusals are waited out; the copy arrives whole', async () => {
    const r = await jobRig();
    const big = randomBytes(1_200_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
    let n = 0; r.noRoom.push(() => (++n % 3 !== 0));                                  // two of every three bulk sends are refused for lack of room
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    const dest = r.registered[0].folder;
    expect(fs.readFileSync(path.join(dest, 'big.bin')).equals(big)).toBe(true);
    expect(r.bulk).toContain(KIND_FETCH_CHUNK); expect(r.bulk).toContain(KIND_FETCH_GET);
    // no piece or ask went out on the unpaced path
    expect(r.sent.filter((m) => m.kind === KIND_FETCH_CHUNK || m.kind === KIND_FETCH_GET).length).toBeLessThanOrEqual(r.bulk.filter((k) => k === KIND_FETCH_CHUNK || k === KIND_FETCH_GET).length);
  }, 120_000);
});
