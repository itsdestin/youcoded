// What a device tells the others it holds: after the first whole list, only what changed. A whole list sent again after every chat of a first copy grew with the number of chats and held typed lines up behind it.
import { describe, expect, it } from 'vitest';
import { lineSet, repWorld, wireId } from './replicator-world';

const N = 40;
const chat = (i: number): string => `claude-code:synthetic-h-${i}`;
const v = (i: number) => wireId(`h${i}`);
/** Old chats: written in long before the world's clock, higher number = newer. */
const recencyOf = (c: string): number => 1 + Number(c.split('-').pop() ?? 0);

type Heads = { changes?: boolean; heads: unknown[] };
type Sender = { sendLive: (a: { kind: string; body: unknown }) => boolean };
function watch(dev: { link: unknown }, kind: string, seen: (body: unknown) => boolean | void): void {
  const l = dev.link as Sender; const send = l.sendLive.bind(dev.link);
  l.sendLive = (a) => (a.kind === kind && seen(a.body) === false ? true : send(a));
}

async function joinWorld() {
  const w = await repWorld(['A', 'B'], { recencyOf });
  w.devs.B.carrier.setOnline(false);
  for (let i = 0; i < N; i++) { await w.create('A', v(i), { chatId: chat(i) }); await w.append('A', v(i), lineSet(3, `c${i}`)); }
  await w.elapse(60_000);                            // (whatever was kept for later while B was away has gone by)
  return w;
}
const acked = (w: Awaited<ReturnType<typeof repWorld>>, i: number): number => w.devs.A.rep.peerAcks(v(i)).reduce((m, a) => Math.max(m, a.lines), 0);

describe('what a device says it holds', () => {
  it('grows with the number of chats, not with its square, during a first copy', async () => {
    const w = await joinWorld();
    let entries = 0; let frames = 0;
    watch(w.devs.B, 'rep.heads', (b) => { frames++; entries += (b as Heads).heads.length; });
    w.devs.B.carrier.setOnline(true);
    await w.elapse(60_000, 1_000);
    for (let i = 0; i < N; i++) expect(acked(w, i)).toBe(3);
    expect(entries).toBeLessThan(N * 4);
    expect(frames).toBeLessThan(N);
    await w.stopAll(); w.cleanup();
  }, 120_000);

  it('announces and copies the newest chats first', async () => {
    const w = await joinWorld();
    const order: number[] = [];
    const ids = new Map(Array.from({ length: N }, (_, i) => [v(i).toString('hex'), i]));
    watch(w.devs.A, 'rep.intro', (b) => { for (const x of (b as { batch?: Array<{ v: Uint8Array }> }).batch ?? [b as { v: Uint8Array }]) order.push(ids.get(Buffer.from(x.v).toString('hex')) as number); });
    w.devs.B.carrier.setOnline(true);
    await w.elapse(60_000, 1_000);
    expect(order.slice(0, N)).toEqual(Array.from({ length: N }, (_, i) => N - 1 - i));
    await w.stopAll(); w.cleanup();
  }, 120_000);

  it('confirms new lines of a chat it already holds at once, however old the chat, and never before it says it holds them', async () => {
    const w = await joinWorld();
    w.devs.B.carrier.setOnline(true);
    await w.elapse(60_000, 1_000);
    let lose = false;
    watch(w.devs.B, 'rep.heads', (b) => !(lose && (b as Heads).changes));
    await w.append('A', v(1), lineSet(1, 'new', 3)); await w.append('A', v(2), lineSet(1, 'new', 3));
    await w.settle();                                   // no virtual time passes: nothing may wait for a gap
    expect([acked(w, 1), acked(w, 2)]).toEqual([4, 4]);
    lose = true;
    await w.append('A', v(3), lineSet(1, 'new', 3));
    await w.settle();
    expect(acked(w, 3)).toBe(0);                        // the confirmation is there, the word of what B holds was lost: not "copied"
    lose = false;
    await w.elapse(130_000, 5_000);                     // the next hellos find the summaries differ and send the whole lists
    expect(acked(w, 3)).toBe(4);
    await w.stopAll(); w.cleanup();
  }, 120_000);
});
