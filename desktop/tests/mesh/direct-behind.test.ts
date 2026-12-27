// The discovery half: an announcement made under an older secret is recognised as a behind device; the current one is not marked.
import { describe, expect, it } from 'vitest';
import { UdpDiscovery, makeAnnouncement, type PacketSocket } from '../../src/main/mesh/direct/discovery';
import { slotKey, slotOf } from '../../src/main/mesh/direct/proto';

describe('announcements under an older secret', () => {
  it('are passed on with that secret; current ones with none; others not at all', () => {
    let hear: (p: Buffer, from: string) => void = () => undefined;
    const sock: PacketSocket = { send: () => undefined, onPacket: (cb) => { hear = cb; }, close: () => undefined };
    const older = Buffer.alloc(32, 1); const current = Buffer.alloc(32, 2); const now = 1_800_000_000_000;
    const found: Array<[number, string | undefined]> = [];
    const d = new UdpDiscovery({ socket: () => sock, interfaces: () => [], allowLoopback: true });
    d.start({ port: () => 0, secrets: () => [older, current], now: () => now, found: (_h, p, s) => found.push([p, s ? Buffer.from(s).toString('hex') : undefined]) });
    for (const [i, s] of [older, current, Buffer.alloc(32, 3)].entries()) hear(makeAnnouncement(slotKey(s, slotOf(now)), 100 + i, '127.0.0.1'), '127.0.0.1');
    d.stop();
    expect(found).toEqual([[100, older.toString('hex')], [101, undefined]]);
  });
});
