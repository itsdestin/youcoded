// A watched chat on a slow link: heartbeats and the first picture arrive late while the other device is on (the relay says so, or it is sending us something).
// It is never called offline then; the view stays loading until the picture or a beat arrives. A device that is neither is offline as before.
import { describe, expect, it, vi } from 'vitest';
import { K, parseBody, WatchClient } from '../../src/main/mesh/watch';
import { ManualClock } from './watch-world';

vi.setConfig({ testTimeout: 60_000 });
const HOST = 'ab'.repeat(16);
const V = 'chat-1';

function view() {
  const clock = new ManualClock();
  const sent: string[] = [];
  const is = { on: true };
  const client = new WatchClient({ link: { sendLive: (a) => { sent.push(a.kind); return true; } }, appVersion: '1.0.0', clock, reachable: () => is.on });
  const p = client.watch(HOST, V);
  const seen: string[] = []; const pushes: unknown[] = [];
  p.subscribe({ onState: (s) => seen.push(s), onPush: (x) => pushes.push(x.payload) });
  const fill = () => {
    p.onOk({ version: V, hostEntry: 'e1', proto: 2, bootId: 'b1', beat: 1, beatMs: 2000, snapId: 's1', chunks: 1 } as never);
    p.onSnap({ version: V, snapId: 's1', index: 0, json: JSON.stringify({ ok: true, headSeq: 0, history: [] }) } as never);
  };
  return { clock, p, seen, pushes, is, fill, asks: () => sent.filter((k) => k === K.ask).length };
}

describe('a slow link is not a device that is off (watched chat)', () => {
  it('no first picture for a long time: still loading, asked again only after a long silence, and filled when it comes', async () => {
    const w = view();
    await w.clock.advance(20_000);
    expect(w.p.state).toBe('connecting');
    expect(w.asks()).toBe(1);
    await w.clock.advance(20_000);
    expect(w.asks()).toBe(2);
    w.fill();
    expect(w.p.state).toBe('live');
    expect(w.seen).not.toContain('host-offline');
  });

  it('no first picture and not on: offline after the usual few seconds', async () => {
    const w = view();
    w.is.on = false;
    await w.clock.advance(6000);
    expect(w.p.state).toBe('host-offline');
  });

  it('beats held up: loading, never offline; events that arrive are kept; a beat makes it live again without asking', async () => {
    const w = view();
    w.fill();
    await w.clock.advance(12_000);
    expect(w.p.state).toBe('connecting');
    w.p.onLive({ version: V, hostEntry: 'e1', n: 1, type: 'transcript:event', json: '{"a":1}' } as never);
    expect(w.pushes).toEqual([{ a: 1 }]);
    expect(w.p.state).toBe('live');
    await w.clock.advance(12_000);
    expect(w.p.state).toBe('connecting');
    w.p.onBeat({ n: 9, bootId: 'b1' });
    expect(w.p.state).toBe('live');
    expect(w.asks()).toBe(1);
    expect(w.seen).not.toContain('host-offline');
  });

  it('beats held up and then the device goes: offline', async () => {
    const w = view();
    w.fill();
    await w.clock.advance(12_000);
    w.is.on = false;
    await w.clock.advance(4000);
    expect(w.p.state).toBe('host-offline');
  });

  it('a long silence from a device that is on asks for the picture again (it may have restarted and forgotten this view)', async () => {
    const w = view();
    w.fill();
    await w.clock.advance(45_000);
    expect(w.asks()).toBe(2);
    expect(w.seen).not.toContain('host-offline');
  });
});
