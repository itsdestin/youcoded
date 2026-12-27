// Who is on is only known once the relay has answered: until then, and after the connection drops, no screen may call a device off.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { relayCarrier } from '../../src/main/mesh/carrier-relay';
import type { RelayClient } from '../../src/main/mesh/relay-client';

describe('relayCarrier heard()', () => {
  it('is false until the presence answer, true after it, and false again when the connection drops', async () => {
    let answer: (l: string[]) => void = () => undefined;
    const client = Object.assign(new EventEmitter(), { state: 'ready', presence: () => new Promise<string[]>((r) => { answer = r; }) });
    const c = relayCarrier(client as unknown as RelayClient);
    let told = 0;
    c.onPresence!(() => { told++; });
    client.emit('ready');
    expect([c.connected, c.heard!()]).toEqual([true, false]);
    answer([]);                                       // nobody else is on: still a change, the screens may now say so
    await Promise.resolve();
    expect([c.heard!(), told]).toEqual([true, 1]);
    client.state = 'offline';
    client.emit('state', 'offline');
    expect([c.heard!(), told]).toEqual([false, 2]);
  });

  it('a first question that fails is asked again, with growing pauses, until it is answered; no reconnect needed', async () => {
    vi.useFakeTimers();
    try {
      const at: number[] = []; const t0 = Date.now();
      const client = Object.assign(new EventEmitter(), { state: 'ready', presence: () => { at.push(Date.now() - t0); return at.length < 4 ? Promise.reject(new Error('timeout')) : Promise.resolve(['b']); } });
      const c = relayCarrier(client as unknown as RelayClient);
      client.emit('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect([c.heard!(), c.peersOn!()]).toEqual([true, ['b']]);
      expect(at).toEqual([0, 1_000, 3_000, 7_000]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(at, 'answered: it is not asked any more').toHaveLength(4);
    } finally { vi.useRealTimers(); }
  });
  it('asking again for a screen stores the answer, and tells the screens only when something changed', async () => {
    let list = ['b'];
    const client = Object.assign(new EventEmitter(), { state: 'ready', presence: () => Promise.resolve(list) });
    const c = relayCarrier(client as unknown as RelayClient);
    let told = 0; c.onPresence!(() => { told++; });
    await c.askWhoIsOn!();
    expect([c.heard!(), c.peersOn!(), told]).toEqual([true, ['b'], 1]);
    await c.askWhoIsOn!();
    expect(told, 'the same answer again is no change (a screen asks in answer to being told)').toBe(1);
    list = [];
    await c.askWhoIsOn!();
    expect([c.peersOn!(), told]).toEqual([[], 2]);
  });
});
