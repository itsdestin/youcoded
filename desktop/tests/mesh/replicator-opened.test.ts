// A long first copy: the chat the person opens is copied ahead of its turn.
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, line, type World } from './replicator-world';
import { PULL_WINDOW } from '../../src/main/mesh/replicator/budget';
import { KIND_LINES } from '../../src/main/mesh/replicator/wire';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const K = 120; const LINES = 60;
/** D is new and takes A's 120 chats; `opened` is asked for on D once D knows of it. Returns the order they became whole, how many were before the opening, and the virtual seconds from it.
 *  WHY `before` is apart: how soon D hears of a chat depends on how busy the computer is (25 to 60 were whole by then), and nothing can be opened before that. */
async function copy(opened: number | null): Promise<{ done: number[]; before: number; seconds: number }> {
  w = await repWorld(['A', 'D'], { discoveryMs: 600_000 }); const world = w;
  world.devs.D.rep.stop(); await world.devs.D.link.stop(); await world.devs.D.store.close();
  const vs: Buffer[] = [];
  for (let i = 0; i < K; i++) { const V = wireId(`op${i}`); await world.create('A', V, { chatId: `claude-code:synthetic-chat-${i}` }); await world.append('A', V, lineSet(LINES, `c${i}`)); vs.push(V); }
  await world.settle(300_000, 15, 3); world.hub.stored.length = 0;   // nothing waits at the relay: D fetches from A
  await world.restart('D');
  const whole = new Set<number>(); const done: number[] = [];
  const look = async (): Promise<void> => { for (let i = 0; i < K; i++) { if (whole.has(i)) continue; const l = await world.devs.D.rep.localId(vs[i]).catch(() => null); if (l && (await world.devs.D.store.head(l)).lines === LINES) { whole.add(i); done.push(i); } } };
  let asked = false; let t = 0; let from = 0; let before = 0;
  for (; t < 400; t++) {
    await world.clock.advance(1000); await world.settle(300_000, 15, 3); await look();
    if (opened === null) { if (whole.size === K) break; continue; }
    if (!asked && await world.devs.D.rep.localId(vs[opened]).catch(() => null)) { world.devs.D.rep.prefer(`claude-code:synthetic-chat-${opened}`); asked = true; from = t; before = whole.size; }
    if (whole.has(opened)) break;
  }
  return { done, before, seconds: t - from };
}

describe('a chat opened during a long first copy', () => {
  it('is whole within seconds, well before its turn', async () => {
    const plain = await copy(null);
    const last = plain.done[plain.done.length - 1];                 // the one that would have waited longest
    await w?.stopAll(); w?.cleanup(); w = null;
    const r = await copy(last);
    expect(r.done, 'it arrived').toContain(last);
    console.log(`turn without opening: ${plain.done.indexOf(last)} of ${K}; opened with ${r.before} whole, then after ${r.done.indexOf(last) - r.before} others, ${r.seconds} s`);
    expect(K - r.before, 'it still had a long wait ahead').toBeGreaterThan(PULL_WINDOW * 2);
    expect(r.done.indexOf(last) - r.before, 'others finished between the opening and it: at most those already on their way').toBeLessThanOrEqual(PULL_WINDOW);
    expect(r.seconds).toBeLessThanOrEqual(10);
  }, 1_800_000);
});

describe('a long copy that is interrupted goes on where it was', () => {
  const N = 6000; const V = wireId('big');
  for (const how of ['the app is restarted', 'the connection drops, then returns'] as const) {
    it(`${how}: no line already written is fetched again`, async () => {
      w = await repWorld(['A', 'D'], { discoveryMs: 600_000 }); const world = w;
      world.devs.D.rep.stop(); await world.devs.D.link.stop(); await world.devs.D.store.close();
      await world.create('A', V); for (let i = 0; i < N; i += 500) await world.append('A', V, Array.from({ length: 500 }, (_, k) => line(`${i + k} ${'y'.repeat(1000)}`, i + k)));
      await world.settle(300_000, 15, 3); world.hub.groups.clear();   // the relay holds nothing: every line has to be asked of A
      const sent: number[] = [];   // the first line number of every batch A sends
      const real = world.devs.A.link.sendDurable.bind(world.devs.A.link);
      let through = 3;           // batches that get out before the interruption
      world.devs.A.link.sendDurable = ((f: Parameters<typeof real>[0]) => { if (f.kind === KIND_LINES) { if (through <= 0) return new Promise(() => undefined); through--; sent.push((f.body as { from: number }).from); } return real(f); }) as typeof real;
      const have = async (): Promise<number> => { const l = await world.devs.D.rep.localId(V).catch(() => null); return l ? (await world.devs.D.store.head(l)).lines : 0; };
      const tick = async (): Promise<void> => { await world.clock.advance(200); await world.settle(300_000, 15, 3); };
      await world.restart('D');
      for (let t = 0; t < 600 && (await have()) === 0; t++) await tick();
      for (let t = 0; t < 20; t++) await tick();
      const before = await have(); expect(before).toBeGreaterThan(0); expect(before, 'interrupted part way').toBeLessThan(N);
      if (how === 'the app is restarted') { await world.restart('D', { graceful: false }); }
      else { world.devs.D.carrier.setOnline(false); for (let t = 0; t < 20; t++) await tick(); world.devs.D.carrier.setOnline(true); }
      sent.length = 0; through = Infinity;
      for (let t = 0; t < 900 && (await have()) < N; t++) { await world.clock.advance(2000); await world.settle(300_000, 15, 3); }
      expect(await have()).toBe(N);
      expect(Math.min(...sent), 'the lowest line asked for again').toBeGreaterThanOrEqual(before);
    }, 1_800_000);
  }
});
