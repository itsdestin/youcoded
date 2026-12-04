// Same-wifi direct path: finding the other devices (design 5.2, threat model W-1, W-2, W-5, W-8).
//
// WHAT AN ANNOUNCEMENT SAYS (and what it must not): "a YouCoded device of SOME set is here, on this port". It carries a random number and a keyed
// check made from the set secret and the current 15-minute slot, and nothing else: no device name, id, key hash or version. A stranger cannot
// check it, and cannot tell two announcements from the same device (or the same set) apart: the random number is fresh every time.
// An announcement is only a HINT ("try this address"); who is really there is proven by the handshake (proto.ts), never by what was announced,
// so a forged announcement only costs the forger a failed connection attempt (W-2).
//
// HOW DEVICES ARE FOUND. Two ways, behind one small interface (`Discovery`):
//   * UdpDiscovery: one small UDP packet to a local-scope multicast group, every few seconds, on each private-range interface; the packet's
//     time-to-live is 1 so a router never forwards it. WHY our own group and not mDNS: mDNS needs the system's responder (Avahi, Bonjour) and a
//     packet writer/reader we do not have as a dependency here; this needs only Node's `dgram`.
//   * ManualPeers: a fixed list of addresses from a file or an environment variable (the design's test-rig input, and the way to use the direct
//     path on a network that blocks multicast). No packets at all.
// ANDROID: Node's `dgram` runs there, but Android drops multicast packets unless the app holds a WifiManager MulticastLock (and the manifest
// declares CHANGE_WIFI_MULTICAST_STATE): the manifest has neither today and there is no host call to take the lock. So on a phone only
// ManualPeers works until that is added (T6). The TCP side (peers.ts) needs only the INTERNET permission it already has.
import dgram from 'dgram';
import os from 'os';
import { LABEL, concat, ctEqual, hmacSha256, random, utf8 } from '../crypto/bytes';
import { candidateSlotKeys, slotKey, slotOf } from './proto';

const ANNOUNCE_MAGIC = Buffer.from('YCD1');
export const ANNOUNCE_BYTES = 30;
const MULTICAST_GROUP = '239.255.77.67';
const MULTICAST_PORT = 47653;
const ANNOUNCE_EVERY_MS = 5_000;

const macOf = (key: Buffer, nonce: Buffer, port: Buffer): Buffer => hmacSha256(key, concat(utf8(`${LABEL}direct/announce\0`), nonce, port)).subarray(0, 16);

/** One announcement packet for `port`, made with the slot key of the newest secret. */
export function makeAnnouncement(key: Buffer, port: number): Buffer {
  const nonce = random(8);
  const p = Buffer.alloc(2); p.writeUInt16BE(port);
  return concat(ANNOUNCE_MAGIC, nonce, p, macOf(key, nonce, p));
}
/** The port a packet announces, if it was made with one of `keys`; null for anything else (never throws: this reads the open network). */
export function readAnnouncement(pkt: Uint8Array, keys: Buffer[]): { port: number } | null {
  if (pkt.length !== ANNOUNCE_BYTES) return null;
  const b = Buffer.from(pkt);
  if (!b.subarray(0, 4).equals(ANNOUNCE_MAGIC)) return null;
  const nonce = b.subarray(4, 12); const p = b.subarray(12, 14); const mac = b.subarray(14);
  let ok = false;
  for (const k of keys) if (ctEqual(macOf(k, nonce, p), mac)) ok = true; // (every key tried: no early exit to time)
  const port = p.readUInt16BE();
  return ok && port > 0 ? { port } : null;
}

// ---------------------------------------------------------------- addresses
const v4 = (ip: string): number[] | null => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip); return m ? m.slice(1).map(Number) : null; };
/** Private ranges only (W-5): 10/8, 172.16/12, 192.168/16, link-local 169.254/16 and IPv6 unique-local fc00::/7 and link-local fe80::/10. Never 100.64/10 (Tailscale and carrier NAT), never public. */
export function isPrivateAddress(ip: string): boolean {
  const a = v4(ip.replace(/^::ffff:/, ''));
  if (a) return a.every((x) => x <= 255) && (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168) || (a[0] === 169 && a[1] === 254));
  const l = ip.toLowerCase().split('%')[0];
  return /^f[cd][0-9a-f]{2}:/.test(l) || /^fe[89ab][0-9a-f]:/.test(l);
}
export const isLoopback = (ip: string): boolean => ip === '::1' || ip.replace(/^::ffff:/, '').startsWith('127.');
// WHY by name too: a VPN's address can sit in a private range (a company VPN hands out 10.x), but a listener must never be offered to it (W-5).
const VPN_NAME = /^(tailscale|ts\d|wg|tun|tap|utun|ppp|zt|ipsec|vpn|docker|br-|veth|virbr|vmnet|vboxnet)/i;
/** The IPv4 addresses this device may listen on and announce from: private range, not a VPN or virtual bridge, not loopback. */
export function privateInterfaceAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (VPN_NAME.test(name)) continue;
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal && isPrivateAddress(i.address)) out.push(i.address);
  }
  return out;
}

// ---------------------------------------------------------------- the interface
export interface Discovery {
  /** Start telling the world our port (if this kind announces) and calling `found` for each address worth trying. `found` may repeat; the caller de-duplicates. */
  start(o: { port: () => number; secrets: () => Iterable<Uint8Array>; now: () => number; found: (host: string, port: number) => void }): void;
  stop(): void;
}

/** A fixed list of `host:port` addresses (a file or an environment variable). No packets are sent or read. */
export class ManualPeers implements Discovery {
  #timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly peers: ReadonlyArray<{ host: string; port: number }>, private readonly everyMs = 10_000) {}
  start(o: { found: (host: string, port: number) => void }): void {
    const tick = (): void => { for (const p of this.peers) o.found(p.host, p.port); };
    tick();
    this.#timer = setInterval(tick, this.everyMs);
    this.#timer.unref?.();
  }
  stop(): void { if (this.#timer) clearInterval(this.#timer); this.#timer = null; }
}
/** "host:port,host:port" -> list; entries that are not an address and a port are dropped (the file is a hint, not trusted). */
export function parsePeerList(text: string): Array<{ host: string; port: number }> {
  const out: Array<{ host: string; port: number }> = [];
  for (const part of text.split(/[,\s]+/)) {
    const m = /^(.+):(\d{1,5})$/.exec(part.trim());
    if (m && Number(m[2]) > 0 && Number(m[2]) < 65536) out.push({ host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]) });
  }
  return out;
}

/** The part of a UDP socket UdpDiscovery needs, so a test can stand in for the network. */
export interface PacketSocket {
  send(pkt: Buffer, iface: string): void;
  onPacket(cb: (pkt: Buffer, fromHost: string) => void): void;
  close(): void;
}
/** The real multicast socket: joins the group on each private interface, TTL 1, one send per interface. Errors are reported through `onError` (a network that refuses multicast must not crash anything). */
function multicastSocket(ifaces: () => string[], onError: (why: string) => void): PacketSocket {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const cbs: Array<(pkt: Buffer, fromHost: string) => void> = [];
  const joined = new Set<string>();
  sock.on('error', (e) => onError((e as NodeJS.ErrnoException).code ?? 'error'));
  sock.on('message', (m, r) => { if (m.length === ANNOUNCE_BYTES) cbs.forEach((cb) => cb(m, r.address)); });
  sock.bind(MULTICAST_PORT, () => { try { sock.setMulticastTTL(1); sock.setMulticastLoopback(true); } catch { onError('multicast-setup'); } });
  const join = (iface: string): void => { if (joined.has(iface)) return; try { sock.addMembership(MULTICAST_GROUP, iface); joined.add(iface); } catch { onError('multicast-join'); } };
  return {
    send(pkt, iface) { join(iface); try { sock.setMulticastInterface(iface); sock.send(pkt, MULTICAST_PORT, MULTICAST_GROUP, (e) => { if (e) onError('multicast-send'); }); } catch { onError('multicast-send'); } },
    onPacket(cb) { cbs.push(cb); },
    close() { try { sock.close(); } catch { /* benign: the socket was never bound or is already closed */ } },
  };
}

export class UdpDiscovery implements Discovery {
  #timer: ReturnType<typeof setInterval> | null = null;
  #sock: PacketSocket | null = null;
  /** `allowLoopback` is for tests (a fake network on 127.0.0.1); a real run never sets it. */
  constructor(private readonly o: { /** Omitted: the real multicast socket. */ socket?: () => PacketSocket; interfaces: () => string[]; everyMs?: number; allowLoopback?: boolean }) {}
  start(a: { port: () => number; secrets: () => Iterable<Uint8Array>; now: () => number; found: (host: string, port: number) => void }): void {
    const sock = this.o.socket ? this.o.socket() : multicastSocket(this.o.interfaces, () => { /* benign: a network that refuses multicast just never announces; ManualPeers is the way around it */ });
    this.#sock = sock;
    sock.onPacket((pkt, from) => {
      // Only private-range senders (an announcement from anywhere else is not from this wifi), and only packets made with a secret we hold.
      if (!isPrivateAddress(from) && !(this.o.allowLoopback === true && isLoopback(from))) return;
      const r = readAnnouncement(pkt, candidateSlotKeys(a.secrets(), a.now()));
      if (r) a.found(from, r.port);
    });
    const tick = (): void => {
      const port = a.port();
      if (!port) return;
      // The newest secret's key for this slot: the key every member can check (members try all their secrets).
      let newest: Uint8Array | null = null; for (const s of a.secrets()) newest = s;
      if (!newest) return;
      const pkt = makeAnnouncement(slotKey(newest, slotOf(a.now())), port);
      for (const i of this.o.interfaces()) sock.send(pkt, i);
    };
    tick();
    this.#timer = setInterval(tick, this.o.everyMs ?? ANNOUNCE_EVERY_MS);
    this.#timer.unref?.();
  }
  stop(): void { if (this.#timer) clearInterval(this.#timer); this.#timer = null; this.#sock?.close(); this.#sock = null; }
}
