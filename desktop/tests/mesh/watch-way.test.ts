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
