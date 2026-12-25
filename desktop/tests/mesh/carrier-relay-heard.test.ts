// Who is on is only known once the relay has answered: until then, and after the connection drops, no screen may call a device off.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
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
});
