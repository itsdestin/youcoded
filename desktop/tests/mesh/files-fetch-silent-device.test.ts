// A device counted as "on" that never answers (a phone or a sleeping computer) must not hold up a Restore.
import { describe, expect, it } from 'vitest';
import { askRound } from '../../src/main/mesh/files/fetcher';

type R = { ok: boolean };
const answers = (table: Record<string, R | 'silent'>) => {
  const told: string[] = [];
  const ask = (h: string, signal: AbortSignal): Promise<R> => (table[h] === 'silent'
    ? new Promise<R>((res) => signal.addEventListener('abort', () => { told.push(h); res({ ok: false }); }))
    : Promise.resolve(table[h] as R));
  return { ask, told };
};

const nothingSure = () => false;
type Told = (h: string, signal: AbortSignal, working: () => void) => Promise<R>;

describe('asking who has a project', () => {
  it('takes a sure yes at once, and tells the silent device to stop', async () => {
    const { ask, told } = answers({ sleeping: 'silent', laptop: { ok: true } });
    const got = await askRound(['sleeping', 'laptop'], ask, (_h, r) => r.ok, 600_000);
    expect(got.map((a) => a.h)).toEqual(['laptop']);
    expect(told).toEqual(['sleeping']);
  });
  it('after an unsure yes, gives the others a while and then goes on', async () => {
    const { ask, told } = answers({ sleeping: 'silent', laptop: { ok: true } });
    expect((await askRound(['sleeping', 'laptop'], ask, nothingSure, 20)).map((a) => a.h)).toEqual(['laptop']);
    expect(told).toEqual(['sleeping']);
  });
  it('a later sure yes within that while is heard, in the list\'s order', async () => {
    let finish: (r: R) => void = () => {};
    const ask: Told = (h) => (h === 'host' ? new Promise((res) => { finish = res; }) : Promise.resolve({ ok: true }));
    const all = askRound(['host', 'other'], ask, (h) => h === 'host', 600_000);
    await new Promise((r) => setImmediate(r)); // the other yes is in first
    finish({ ok: true });
    expect((await all).map((a) => a.h)).toEqual(['host', 'other']);
  });
  it('keeps waiting, past that while, for a device that says it is still working, and while nobody has said yes', async () => {
    let finish: (r: R) => void = () => {};
    const slow: Told = (h, _s, working) => (h === 'slow' ? new Promise((res) => { finish = res; working(); }) : Promise.resolve({ ok: h === 'yes' }));
    for (const online of [['slow', 'yes'], ['slow', 'no']]) {
      let done = false;
      const all = askRound(online, slow, nothingSure, 1).then((v) => { done = true; return v; });
      // settle: negative check that the 1 ms limit has not ended the round
      await new Promise((r) => setTimeout(r, 30));
      expect(done).toBe(false);
      finish({ ok: true });
      expect((await all).map((a) => a.h)).toEqual(online);
    }
  });
});
