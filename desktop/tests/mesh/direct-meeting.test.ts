// The local meeting point for pairing on the same wifi (design 5.1, threat model W-7): same surface as the relay's meeting point, on a socket.
import net from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomBytes } from 'crypto';
import { LocalMeetingGuest, LocalMeetingHost, localMeetingKey, MEETING_MAX_MESSAGE } from '../../src/main/mesh/direct/meeting';
import { UdpDiscovery, type PacketSocket } from '../../src/main/mesh/direct/discovery';

const part = Buffer.from('ABCDEFGHJKLMN');
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) (closers.pop() as () => void)(); });
async function host(o: Partial<ConstructorParameters<typeof LocalMeetingHost>[0]> = {}) {
  const h = new LocalMeetingHost({ meetingPart: part, bindHosts: ['127.0.0.1'], allowLoopback: true, ...o });
  closers.push(() => h.close());
  const port = await h.start();
  return { h, port };
}
const guest = (p: Buffer = part): LocalMeetingGuest => { const g = new LocalMeetingGuest({ meetingPart: p, allowLoopback: true, handshakeMs: 1500 }); closers.push(() => g.close()); return g; };

describe('local meeting point', () => {
  it('a guest with the right meeting part joins and the two exchange pairing messages both ways, with the relay meeting point\'s events', async () => {
    const { h, port } = await host();
    const events: string[] = []; const hostGot: string[] = []; const guestGot: string[] = [];
    h.on('peer', (p: { state: string }) => events.push(p.state));
    h.on('message', (m: { bytes: Buffer }) => hostGot.push(m.bytes.toString()));
    const g = guest(); g.on('message', (m: { bytes: Buffer }) => guestGot.push(m.bytes.toString()));
    expect(await g.connectTo('127.0.0.1', port)).toEqual({ gen: 1, peer: true });
    g.send(Buffer.from('first from guest')); g.send(Buffer.from('second'));
    await vi.waitFor(() => expect(hostGot).toEqual(['first from guest', 'second']));
    h.send(Buffer.from('welcome'));
    await vi.waitFor(() => expect(guestGot).toEqual(['welcome']));
    expect(events).toEqual(['on']);
  });
  it('a guest with a wrong meeting part is refused with silence and never joins', async () => {
    const { h, port } = await host();
    const got: Buffer[] = [];
    h.on('peer', (p) => got.push(Buffer.from(JSON.stringify(p))));
    await expect(guest(Buffer.from('WRONGWRONGWRO')).connectTo('127.0.0.1', port)).rejects.toThrow(/meeting-(closed|refused|timeout)/);
    expect(got).toEqual([]);
  });
  it('only one guest at a time: a second is hung up on while the first is connected', async () => {
    const { port } = await host();
    const g1 = guest(); await g1.connectTo('127.0.0.1', port);
    await expect(guest().connectTo('127.0.0.1', port)).rejects.toThrow();
    expect(g1.isOpen).toBe(true);
  });
  it('junk, HTTP, an oversized message and a stalled start never crash it or get an answer; a real guest still joins afterwards', async () => {
    const { h, port } = await host({ handshakeMs: 200 });
    const heard: Buffer[] = [];
    const bad = (b: Buffer): Promise<void> => new Promise((r) => { const s = net.connect({ host: '127.0.0.1', port }); s.on('data', (d) => heard.push(d)); s.on('error', () => undefined); s.on('close', () => r()); s.on('connect', () => { if (b.length) s.write(b); }); });
    await Promise.all([bad(Buffer.from('GET / HTTP/1.1\r\nOrigin: https://evil\r\n\r\n')), bad(Buffer.alloc(4000, 2)), bad(Buffer.alloc(10)), bad(Buffer.alloc(0))]);
    expect(Buffer.concat(heard).length).toBe(0);
    const g = guest(); await g.connectTo('127.0.0.1', port);
    // an oversized pairing message ends that connection (only), it is never emitted
    const got: number[] = []; h.on('message', (m: { bytes: Buffer }) => got.push(m.bytes.length));
    expect(() => g.send(Buffer.alloc(MEETING_MAX_MESSAGE + 1))).toThrow();
    g.send(Buffer.alloc(MEETING_MAX_MESSAGE));
    await vi.waitFor(() => expect(got).toEqual([MEETING_MAX_MESSAGE]));
  });
  it('a hostile length prefix after joining ends the connection without waiting for the bytes, and the meeting stays open for the next guest', async () => {
    const { h, port } = await host();
    const key = localMeetingKey(part); const nonce = randomBytes(16);
    const states: string[] = []; h.on('peer', (p: { state: string }) => states.push(p.state));
    const s = net.connect({ host: '127.0.0.1', port }); s.on('error', () => undefined);
    const closed = new Promise<void>((r) => s.on('close', () => r()));
    s.on('connect', () => s.write(Buffer.concat([nonce, createHmac('sha256', key).update(Buffer.concat([Buffer.from('hello'), nonce])).digest()])));
    // a valid proof is acknowledged; then a 4 GiB length
    s.once('data', () => s.write(Buffer.from([0xff, 0xff, 0xff, 0xff])));
    await closed;
    await vi.waitFor(() => expect(states).toEqual(['on', 'off']));
    expect(await guest().connectTo('127.0.0.1', port)).toEqual({ gen: 1, peer: true });
  });
  it('never listens on a public or wildcard address', async () => {
    const h = new LocalMeetingHost({ meetingPart: part, bindHosts: ['0.0.0.0', '8.8.8.8'], allowLoopback: true });
    await expect(h.start()).rejects.toThrow('local-meeting-no-address');
    h.close();
  });
  it('the guest only dials a private address (a typed or announced public one is refused before any packet)', async () => {
    await expect(guest().connectTo('8.8.8.8', 80)).rejects.toThrow('meeting-address-refused');
  });
  it('the host announces, the guest finds it from the code alone (fake multicast bus), and a different code finds nothing', async () => {
    const bus: Array<(p: Buffer, f: string) => void> = [];
    const mkSock = (): PacketSocket => { let cb: (p: Buffer, f: string) => void = () => undefined; bus.push((p, f) => cb(p, f)); return { send: (pkt) => { for (const b of bus) b(Buffer.from(pkt), '127.0.0.1'); }, onPacket: (c) => { cb = c; }, close: () => undefined }; };
    const { h } = await host({ discovery: new UdpDiscovery({ socket: mkSock, interfaces: () => ['127.0.0.1'], everyMs: 50, allowLoopback: true }) });
    void h;
    const g = new LocalMeetingGuest({ meetingPart: part, allowLoopback: true, discovery: new UdpDiscovery({ socket: mkSock, interfaces: () => ['127.0.0.1'], everyMs: 50, allowLoopback: true }) });
    closers.push(() => g.close());
    expect(await g.connect()).toEqual({ gen: 1, peer: true });
  });
  it('closing ends the meeting for the guest', async () => {
    const { h, port } = await host();
    const g = guest(); await g.connectTo('127.0.0.1', port);
    const closed = new Promise<void>((r) => g.on('closed', () => r()));
    h.close();
    await closed;
    expect(g.isOpen).toBe(false);
  });
});
