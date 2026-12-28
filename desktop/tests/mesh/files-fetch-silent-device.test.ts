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

describe('asking who has a project', () => {
  it('goes on shortly after the first yes, and tells the silent device to stop', async () => {
    const { ask, told } = answers({ sleeping: 'silent', laptop: { ok: true } });
    const got = await askRound(['sleeping', 'laptop'], null, ask, 20);
    expect(got.map((a) => a.h)).toEqual(['laptop']);
    expect(told).toEqual(['sleeping']);
  });
  it('goes on at once when the chat\'s own device says yes', async () => {
    const { ask } = answers({ host: { ok: true }, sleeping: 'silent' });
    expect((await askRound(['host', 'sleeping'], 'host', ask, 600_000)).map((a) => a.h)).toEqual(['host']);
  });
  it('keeps waiting while nobody has said yes, and keeps the list\'s order', async () => {
    let finish: (r: R) => void = () => {};
    const ask = (h: string): Promise<R> => (h === 'slow' ? new Promise((res) => { finish = res; }) : Promise.resolve({ ok: false }));
    let done = false;
    const all = askRound(['slow', 'no'], null, ask, 1).then((v) => { done = true; return v; });
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false);
    finish({ ok: true });
    expect((await all).map((a) => a.h)).toEqual(['slow', 'no']);
  });
});
