// A watched chat holds on to the DEVICE, not to one connection: when a way to it comes or goes, whatever was sent over the old one
// is gone and nothing repeats it. Seen on a real iPhone coming back from the background: 20 to 30 s until the finished reply showed.
import { describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
import { K } from '../../src/main/mesh/watch';
import { settle, watchWorld, type WatchDev } from './watch-world';

const V = 'chat-1';
async function watching() {
  const w = await watchWorld(['host', 'watcher']);
  w.devs.host.chat.hosted.set(V, 'claim-1');
  const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, V);
  await settle();
  let shown: string[] = [];
  p.subscribe({ onOpen: (r) => { shown = [...(r as unknown as { history: string[] }).history]; }, onPush: (x) => shown.push((x.payload as { line: string }).line) });
  const states: string[] = []; p.subscribe({ onState: (s) => states.push(s) });
  /** The chat says one more line (kept in its history, as a real chat keeps it). */
  const say = (line: string): void => { w.devs.host.chat.history.push(line); w.devs.host.chat.emit(V, 't', { line }); };
  return { w, p, say, states, shown: () => shown };
}
const lose = (d: WatchDev, ...kinds: string[]): (() => void) => { d.hold = (kind) => (kinds.includes(kind) ? null : 0); return () => { d.hold = undefined; }; };

describe('a watched chat and a connection that went away', () => {
  it('a last line lost with the old connection shows as soon as another way is there, without blanking the view', async () => {
    const t = await watching();
    const back = lose(t.w.devs.watcher, K.live);
    t.say('the finished reply');   // handed to a connection that was already dead
    await settle();
    back();
    t.w.devs.watcher.watching.client.wayChanged(true);
    await t.w.clock.advance(1_000);
    expect(t.shown()).toEqual(['the finished reply']);
    expect(t.states).toEqual([]);   // it stayed "live": no "Connecting to…" for a change of road
  });
  it('a view already waiting asks again at once, not only after half a minute of silence', async () => {
    const t = await watching();
    const back = lose(t.w.devs.watcher, K.beat, K.live);
    await t.w.clock.advance(5_000);
    expect(t.p.state).toBe('connecting');
    t.say('said meanwhile');
    await settle();
    back();
    t.w.devs.host.watching.router.dropDevice(t.w.devs.watcher.hex);   // the host no longer beats to it
    t.w.devs.watcher.watching.client.wayChanged(true);
    await t.w.clock.advance(1_000);
    expect(t.p.state).toBe('live');
    expect(t.shown()).toEqual(['said meanwhile']);
  });
  it('news about a device whose ways did not change asks nothing', async () => {
    const t = await watching();
    t.w.devs.watcher.watching.client.wayChanged();   // the first look only takes note
    await t.w.clock.advance(1_000);
    const before = t.w.devs.host.chat.openCalls;
    t.w.devs.watcher.watching.client.wayChanged();
    await t.w.clock.advance(1_000);
    expect(t.w.devs.host.chat.openCalls).toBe(before);
  });
});

describe('the running computer\'s own connection went away and came back, unnoticed by the watcher', () => {
  it('a finished reply that fell into the gap still shows, and the view stays up', async () => {
    const t = await watching();
    t.w.devs.host.carrier.setOnline(false);
    t.say('the finished reply');   // nothing can leave the running computer now
    await settle();
    t.w.devs.host.carrier.setOnline(true);
    t.w.devs.host.watching.wayChanged(true);   // the service's call
    await t.w.clock.advance(1_000);
    expect(t.shown()).toEqual(['the finished reply']);
    expect(t.states).toEqual([]);
  });
  it('a watcher that missed nothing is told where the chat stands and asks for nothing', async () => {
    const t = await watching();
    t.say('seen');
    await settle();
    const before = t.w.devs.host.chat.openCalls;
    t.w.devs.host.watching.wayChanged(true);
    await t.w.clock.advance(1_000);
    expect(t.w.devs.host.chat.openCalls).toBe(before);
    expect(t.shown()).toEqual(['seen']);
  });
});

describe('one rule: the view never goes back, and draws nothing anew when it is level', () => {
  const slow = (d: WatchDev, ms: number): (() => void) => { d.hold = (kind) => (kind === K.snap ? ms : 0); return () => { d.hold = undefined; }; };
  const redraws = (p: { subscribe(l: { onOpen?(): void }): () => void }): { n: number } => { const c = { n: 0 }; p.subscribe({ onOpen: () => { c.n++; } }); return c; };

  it('an older picture that arrives after a newer line is dropped: the reply that ended meanwhile stays', async () => {
    const t = await watching();
    const fast = slow(t.w.devs.watcher, 2_000);
    t.w.devs.watcher.watching.client.wayChanged(true);
    await t.w.clock.advance(500);   // the computer has read the chat; its answer is still on the way
    t.say('the reply just ended');
    await settle();
    expect(t.shown()).toEqual(['the reply just ended']);
    await t.w.clock.advance(3_000);
    fast();
    expect(t.shown()).toEqual(['the reply just ended']);
    expect(t.states).toEqual([]);
  });
  it('nothing missing, asked twice: two answers and no redraw', async () => {
    const t = await watching();
    t.say('seen');
    await settle();
    const drawn = redraws(t.p); const before = t.w.devs.host.chat.openCalls;
    for (let i = 0; i < 2; i++) { t.w.devs.watcher.watching.client.wayChanged(true); await t.w.clock.advance(1_000); }
    expect(t.w.devs.host.chat.openCalls).toBe(before + 2);
    expect(drawn.n).toBe(0);
    expect(t.states).toEqual([]);
  });
  it('the same missing line told twice is drawn once', async () => {
    const t = await watching();
    const back = lose(t.w.devs.watcher, K.live);
    t.say('missed');
    await settle();
    back();
    const drawn = redraws(t.p);
    t.w.devs.watcher.watching.client.wayChanged(true);
    t.w.devs.host.watching.wayChanged(true);
    await t.w.clock.advance(1_000);
    expect(drawn.n).toBe(1);
    expect(t.shown()).toEqual(['missed']);
  });
});

describe('connections changing at random moments', () => {
  it.each([1, 2, 3, 4, 5, 6])('the finished text is always complete (seed %i)', async (seed) => {
    const t = await watching();
    let x = seed * 2654435761 >>> 0;
    const rnd = (n: number): number => { x = (x * 1664525 + 1013904223) >>> 0; return (x >>> 16) % n; };
    const { host, watcher } = t.w.devs;
    const change = [
      () => { host.carrier.setOnline(false); },
      () => { host.carrier.setOnline(true); host.watching.wayChanged(true); },
      () => { watcher.hold = (kind) => (kind === K.live || kind === K.snap || kind === K.ok ? null : 0); },
      () => { watcher.hold = undefined; watcher.watching.client.wayChanged(true); },
      () => { watcher.hold = (kind) => (kind === K.snap ? 500 + rnd(2_000) : 0); watcher.watching.client.wayChanged(true); },
    ];
    let lines = 0;
    for (let i = 0; i < 40; i++) {
      if (rnd(3) === 0) change[rnd(change.length)](); else t.say(`line ${++lines}`);
      await t.w.clock.advance(rnd(800));
    }
    // every connection is back at last, and each side says so once
    host.carrier.setOnline(true); watcher.hold = undefined;
    host.watching.wayChanged(true); watcher.watching.client.wayChanged(true);
    await t.w.clock.advance(90_000);
    expect(t.shown()).toEqual(host.chat.history);
    expect(t.p.state).toBe('live');
  });
});

describe('a line said while the chat is still being read for the view', () => {
  it('on a first open it is not lost, even as the last line', async () => {
    const w = await watchWorld(['host', 'watcher']);
    w.devs.host.chat.hosted.set(V, 'claim-1');
    w.devs.watcher.hold = (kind) => (kind === K.ok || kind === K.snap ? 500 : 0);
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, V);
    let shown: string[] = [];
    p.subscribe({ onOpen: (r) => { shown = [...(r as unknown as { history: string[] }).history]; }, onPush: (x) => shown.push((x.payload as { line: string }).line) });
    await settle();   // the computer has read the chat; its answer is on the way
    w.devs.host.chat.history.push('said meanwhile'); w.devs.host.chat.emit(V, 't', { line: 'said meanwhile' });
    await settle();
    await w.clock.advance(3_000);
    expect(p.state).toBe('live');
    expect(shown).toEqual(['said meanwhile']);
  });
});
