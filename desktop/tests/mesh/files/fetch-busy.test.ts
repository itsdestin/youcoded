// A person's press that reaches the other device while it is only occupied is held and goes ahead, instead of answering "busy" (the other device looks at four requests at once).
import { describe, expect, it } from 'vitest';
import { CHAT, jobRig } from './fetch-rig';

type Rig = Awaited<ReturnType<typeof jobRig>>;
const busy = { ok: false as const, reason: 'busy' as const };
/** The other device answers busy to the first `times` of one kind of request. */
function occupied(r: Rig, what: 'ask' | 'begin', times: number): () => number {
  const orig = (r.client[what] as (...a: unknown[]) => Promise<unknown>).bind(r.client); let n = 0;
  (r.client as unknown as Record<string, unknown>)[what] = async (...a: unknown[]) => (++n <= times ? busy : orig(...a));
  return () => n;
}
const ended = (r: Rig): string[] => r.events.filter((e) => e.type === 'done' || e.type === 'failed').map((e) => e.type);

describe('a press while the other device is busy for a moment', () => {
  it.each(['ask', 'begin'] as const)('busy to the %s: the copy still happens', async (what) => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    const asked = occupied(r, what, 2);
    expect(await r.fetcher.start(CHAT)).toMatchObject({ ok: true });
    await r.fetcher.idle();
    expect(ended(r)).toEqual(['done']); expect(asked()).toBeGreaterThan(2);
  }, 40_000);
  it('busy for longer than a press is held: then, and only then, it is said', async () => {
    const r = await jobRig({}, {}, { pressWaitMs: 500 }); r.world.write('A', 'a.txt', 'x');
    const asked = occupied(r, 'ask', Infinity);
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'busy' } });
    expect(asked()).toBeGreaterThan(1);
  }, 40_000);
});
