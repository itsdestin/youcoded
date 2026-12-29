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
// declares CHANGE_WIFI_MULTICAST_STATE). BOTH now exist (manifest line; host call `multicastLock`, BackendService.kt): UdpDiscovery takes the lock when it
// starts and gives it back when it stops, through `MulticastLock` below. The direct path itself stays behind its test-only fence (direct/index.ts). The TCP side (peers.ts) needs only the INTERNET permission it already has.
import dgram from 'dgram';
import { hasHost, hostNotify } from '../../headless/host-bridge';
import os from 'os';
import { LABEL, concat, ctEqual, hmacSha256, random, utf8 } from '../crypto/bytes';
import { candidateSlotKeys, slotKey, slotOf } from './proto';
import { deviceInterfaces } from './interfaces';

const ANNOUNCE_MAGIC = Buffer.from('YCD1');
export const ANNOUNCE_BYTES = 30;
const MULTICAST_GROUP = '239.255.77.67';
const MULTICAST_PORT = 47653;
const ANNOUNCE_EVERY_MS = 5_000;

// WHY the sender's address is inside the check (review F12): a recorded announcement re-sent from another address would otherwise make members dial
// that address and hand over a valid first message. The receiver knows the packet's source address, so a copy sent from anywhere else fails the check.
const macOf = (key: Buffer, nonce: Buffer, port: Buffer, from: string): Buffer => hmacSha256(key, concat(utf8(`${LABEL}direct/announce\0`), nonce, port, utf8(from))).subarray(0, 16);

/** One announcement packet for `port`, sent FROM the address `from` (the interface it goes out of), made with the slot key of the newest secret. */
export function makeAnnouncement(key: Buffer, port: number, from: string): Buffer {
  const nonce = random(8);
  const p = Buffer.alloc(2); p.writeUInt16BE(port);
  return concat(ANNOUNCE_MAGIC, nonce, p, macOf(key, nonce, p, from));
}
/** Cheap first look (review F14): right size and magic. Everything keyed comes after this, so junk costs almost nothing. */
export function looksLikeAnnouncement(pkt: Uint8Array): boolean { return pkt.length === ANNOUNCE_BYTES && pkt[0] === ANNOUNCE_MAGIC[0] && pkt[1] === ANNOUNCE_MAGIC[1] && pkt[2] === ANNOUNCE_MAGIC[2] && pkt[3] === ANNOUNCE_MAGIC[3]; }
/** The port a packet announces, if it was made with one of `keys` for sender address `from`; null for anything else (never throws: this reads the open network). */
export function readAnnouncement(pkt: Uint8Array, keys: Buffer[], from: string): { port: number; key: number } | null {
  if (!looksLikeAnnouncement(pkt)) return null;
  const b = Buffer.from(pkt);
  const nonce = b.subarray(4, 12); const p = b.subarray(12, 14); const mac = b.subarray(14);
  let hit = -1;
  for (let i = 0; i < keys.length; i++) if (ctEqual(macOf(keys[i], nonce, p, from), mac)) hit = i; // (every key tried: no early exit to time)
  const port = p.readUInt16BE();
  return hit >= 0 && port > 0 ? { port, key: hit } : null;
}

// ---------------------------------------------------------------- addresses
// WHY canonical only (review F15): "010.0.0.1" looks like 10.x here but the system's resolver reads the leading zero as octal and connects to 8.0.0.1.
// Octal, hex and short forms are not addresses we accept; each number is 0 or has no leading zero.
const OCTET = '(0|[1-9]\\d{0,2})';
const V4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
const v4 = (ip: string): number[] | null => { const m = V4.exec(ip); return m ? m.slice(1).map(Number) : null; };
/** Private ranges only (W-5): 10/8, 172.16/12, 192.168/16, link-local 169.254/16 and IPv6 unique-local fc00::/7 and link-local fe80::/10. Never 100.64/10 (Tailscale and carrier NAT), never public. */
export function isPrivateAddress(ip: string): boolean {
  const a = v4(ip.replace(/^::ffff:/, ''));
  if (a) return a.every((x) => x <= 255) && (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168) || (a[0] === 169 && a[1] === 254));
  const l = ip.toLowerCase().split('%')[0];
  return /^f[cd][0-9a-f]{2}:/.test(l) || /^fe[89ab][0-9a-f]:/.test(l);
}
export const isLoopback = (ip: string): boolean => { if (ip === '::1') return true; const a = v4(ip.replace(/^::ffff:/, '')); return !!a && a[0] === 127 && a.every((x) => x <= 255); };
// WHY by name too: a VPN's address can sit in a private range (a company VPN hands out 10.x), but a listener must never be offered to it (W-5).
const VPN_NAME = /^(tailscale|ts\d|wg|tun|tap|utun|ppp|zt|ipsec|vpn|docker|br-|veth|virbr|vmnet|vboxnet)/i;
// WHY more than the name (review N5): a VPN or virtual adapter can be called anything ("Ethernet 3", a user's wireguard config name, Hyper-V's "vEthernet"). What does not change is how it looks:
//  - a tunnel has no hardware address (all zeros, trusted only together with a tunnel-like name, since Android hides the real ones too) or a single-host mask (/32) because it is a point-to-point link, not a network with neighbours;
//  - virtual machines and containers get hardware addresses from a few well-known vendor ranges;
//  - the common virtual-network address ranges (Docker's bridge, VirtualBox host-only, Docker Machine, libvirt) are never the person's wifi.
const TUNNEL_HINT = /(tun|tap|wg|wireguard|vpn|ppp|ipsec|tailscale|zerotier|zt|anyconnect|forti|nord|proton|pangp)/i;
const VIRTUAL_MAC = /^(00:50:56|00:0c:29|00:05:69|08:00:27|00:15:5d|02:42|00:1c:42|52:54:00):/i;
const VIRTUAL_RANGE = [[172, 17], [192, 168, 56], [192, 168, 99], [192, 168, 122]] as const;
const inVirtualRange = (ip: string): boolean => { const a = v4(ip); return !!a && VIRTUAL_RANGE.some((r) => r.every((x, i) => a[i] === x)); };
/** True for an interface that is a tunnel or virtual adapter by its type (hardware address, mask) or by its address range, whatever it is named. */
function looksVirtual(i: os.NetworkInterfaceInfo, name: string): boolean {
  // WHY a zero hardware address counts only WITH a tunnel-looking name (review): Android 11+ hides every adapter's hardware address as zeros, so on a phone the real wifi (wlan0) has one too.
  if (i.mac === '00:00:00:00:00:00' && TUNNEL_HINT.test(name)) return true;
  if (VIRTUAL_MAC.test(i.mac ?? '')) return true;
  if (i.netmask === '255.255.255.255') return true;
  return inVirtualRange(i.address);
}
/** The IPv4 addresses this device may listen on and announce from: private range, not a VPN or virtual bridge, not loopback. */
export function privateInterfaceAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = deviceInterfaces()): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (VPN_NAME.test(name)) continue;
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal && isPrivateAddress(i.address) && !looksVirtual(i, name)) out.push(i.address);
  }
  return out;
}

// Tailscale's own IPv6 range. WHY this decides and not the 100.x address or the interface's name: internet providers hand out 100.64/10 too, and only Linux and Windows name the adapter.
const TAILNET_V6 = /^fd7a:115c:a1e0:/i;
export const isTailnetRange = (ip: string): boolean => { const a = v4(ip.replace(/^::ffff:/, '')); return !!a && a[0] === 100 && a[1] >= 64 && a[1] <= 127 && a[2] <= 255 && a[3] <= 255; };
/** This device's own Tailscale IPv4 addresses (on an interface that also holds a Tailscale IPv6 address). */
export function tailnetAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = deviceInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) if (list?.some((i) => i.family === 'IPv6' && TAILNET_V6.test(i.address))) for (const i of list) if (i.family === 'IPv4' && isTailnetRange(i.address) && (!i.netmask || i.netmask === '255.255.255.255')) out.push(i.address);
  return out;
}

// ---------------------------------------------------------------- the interface
export interface Discovery {
  /** Start telling the world our port (if this kind announces) and calling `found` for each address worth trying. `found` may repeat; the caller de-duplicates. */
  start(o: { port: () => number; secrets: () => Iterable<Uint8Array>; now: () => number; found: (host: string, port: number, older?: Uint8Array) => void }): void;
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
/** The real multicast socket: joins the group on each private interface, TTL 1, one send per interface. Errors are reported through `onError` (a network that refuses multicast must not crash anything).
 *  WHY it waits to be bound before it joins or sends (two-computer run 8): a send on a socket that is not bound yet binds it to a RANDOM port by itself, and the explicit bind to the discovery port then fails, so the app never
 *  listened on the port and heard nobody. Now nothing is sent or joined until 'listening'; what is asked before that is held (a few packets) and sent once ready. A bind that fails is tried again, 1 s, 2 s ... up to 30 s. */
function multicastSocket(ifaces: () => string[], onError: (why: string) => void): PacketSocket {
  const cbs: Array<(pkt: Buffer, fromHost: string) => void> = [];
  let sock: dgram.Socket | null = null; let ready = false; let closed = false; let wait = 0; let retry: NodeJS.Timeout | null = null;
  const joined = new Set<string>(); const held: Array<{ pkt: Buffer; iface: string }> = [];
  const code = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error';
  const join = (s: dgram.Socket, iface: string): void => { if (joined.has(iface)) return; try { s.addMembership(MULTICAST_GROUP, iface); joined.add(iface); } catch (e) { onError(`multicast-join:${code(e)}`); } };
  const out = (s: dgram.Socket, pkt: Buffer, iface: string): void => { join(s, iface); try { s.setMulticastInterface(iface); s.send(pkt, MULTICAST_PORT, MULTICAST_GROUP, (e) => { if (e) onError(`multicast-send:${code(e)}`); }); } catch (e) { onError(`multicast-send:${code(e)}`); } };
  const failBind = (s: dgram.Socket, why: string): void => {
    onError(why);
    try { s.close(); } catch { /* benign: the socket never finished opening, so there is nothing to close */ }
    if (sock === s) { sock = null; ready = false; }
    if (closed || retry) return;
    wait = Math.min(30_000, wait ? wait * 2 : 1_000);
    retry = setTimeout(() => { retry = null; open(); }, wait); retry.unref?.();
  };
  const open = (): void => {
    if (closed) return;
    // reuseAddr: another program (or a second copy of the app on a test machine) may already hold the discovery port
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true }); sock = s; ready = false; joined.clear();
    s.on('error', (e) => { if (!ready) failBind(s, `multicast-bind:${code(e)}`); else onError(`multicast:${code(e)}`); });
    s.on('message', (m, r) => { if (m.length === ANNOUNCE_BYTES) cbs.forEach((cb) => cb(m, r.address)); });
    s.once('listening', () => {
      // F5 (review): bound to the GROUP address where the platform allows it (Linux, macOS), so the socket receives only our group's packets and not unicast to the port on any interface.
      try { s.setMulticastTTL(1); s.setMulticastLoopback(true); } catch (e) { onError(`multicast-setup:${code(e)}`); }
      ready = true; wait = 0;
      for (const h of held.splice(0)) out(s, h.pkt, h.iface);
    });
    // WHAT STILL LEAKS: Windows cannot bind a group address, so there the socket stays on every interface and the sender-address check is the only guard; and Linux's IP_MULTICAST_ALL delivers a joined group's packets from ANY interface.
    try { s.bind(MULTICAST_PORT, process.platform === 'win32' ? undefined : MULTICAST_GROUP); } catch (e) { failBind(s, `multicast-bind:${code(e)}`); }
  };
  open();
  return {
    send(pkt, iface) { if (ready && sock) { out(sock, pkt, iface); return; } if (held.length < 8) held.push({ pkt, iface }); },
    onPacket(cb) { cbs.push(cb); },
    close() { closed = true; if (retry) clearTimeout(retry); retry = null; try { sock?.close(); } catch { /* benign: the socket was never bound or is already closed */ } sock = null; ready = false; },
  };
}

/** What UdpDiscovery asks of the phone while it listens for announcements. WHY a pair of functions: a test stands in for the phone. */
export interface MulticastLock { acquire(): void; release(): void }
/** The phone app's WifiManager multicast lock, asked for through the host bridge (a no-op on a computer, where hasHost() is false). WHY only while discovery runs: Android drains the battery for as long as the lock is held. */
const hostMulticastLock: MulticastLock = {
  acquire: () => { if (hasHost()) hostNotify('multicastLock', { on: true }); },
  release: () => { if (hasHost()) hostNotify('multicastLock', { on: false }); },
};

export class UdpDiscovery implements Discovery {
  #timer: ReturnType<typeof setInterval> | null = null;
  #sock: PacketSocket | null = null;
  #locked = false;
  #keyMemo: { id: string; keys: Buffer[] } | null = null;
  /** Slot keys are computed once per slot and secret, not per packet (review F14: 191 us per packet at 16 secrets let junk saturate a core). */
  private keys(secrets: Iterable<Uint8Array>, now: number): Buffer[] {
    const list = [...secrets]; const id = `${slotOf(now)}:${Buffer.concat(list).toString('hex')}`;
    if (this.#keyMemo?.id !== id) this.#keyMemo = { id, keys: candidateSlotKeys(list, now) };
    return this.#keyMemo.keys;
  }
  // WHY each reason once (two-computer run 8): the old code swallowed a failed bind and nobody could tell why the app never heard the other device; a retry loop must not repeat the same line forever either.
  readonly #told = new Set<string>();
  private reportOnce(why: string): void { if (this.#told.has(why)) return; this.#told.add(why); this.o.log?.('direct-discovery-problem', { why }); }
  /** `allowLoopback` is for tests (a fake network on 127.0.0.1); a real run never sets it. */
  constructor(private readonly o: { /** Omitted: the real multicast socket. */ socket?: () => PacketSocket; interfaces: () => string[]; everyMs?: number; allowLoopback?: boolean; log?: (event: string, fields?: Record<string, string>) => void;
    /** Taken while discovery runs. Default: the phone app's lock for the REAL socket, none for an injected one (a test's fake network needs none). */
    multicastLock?: MulticastLock }) {}
  start(a: { port: () => number; secrets: () => Iterable<Uint8Array>; now: () => number; found: (host: string, port: number, older?: Uint8Array) => void }): void {
    const sock = this.o.socket ? this.o.socket() : multicastSocket(this.o.interfaces, (why) => this.reportOnce(why));
    this.#sock = sock;
    // WHY before the first packet: Android drops multicast packets the app has not asked for, so the lock must be on before we listen or announce
    const lock = this.o.multicastLock ?? (this.o.socket ? null : hostMulticastLock);
    if (lock && !this.#locked) { this.#locked = true; lock.acquire(); }
    sock.onPacket((pkt, from) => {
      // Only private-range senders (an announcement from anywhere else is not from this wifi), and only packets made with a secret we hold.
      if (!isPrivateAddress(from) && !(this.o.allowLoopback === true && isLoopback(from))) return;
      if (!looksLikeAnnouncement(pkt)) return; // (review F14: junk is dropped before any keyed work)
      const r = readAnnouncement(pkt, this.keys(a.secrets(), a.now()), from);
      // WHY said once per sender (two-computer run 9): a packet of the right shape from a private address that does not pass the check is either another set, a clock far off, or a sender whose packet came out of a different address than the one it signed;
      // without this line those three look the same as silence. (Capped so a noisy network cannot grow the list.)
      // (`older`: the sender holds only an earlier secret, so it has not heard of a removal; the three slot keys of one secret sit together)
      if (r) { const all = [...a.secrets()]; const at = Math.floor(r.key / 3); a.found(from, r.port, at < all.length - 1 ? all[at] : undefined); } else if (this.#told.size < 64) this.reportOnce(`announcement-not-verified:${from}`);
    });
    const tick = (): void => {
      const port = a.port();
      if (!port) return;
      // The newest secret's key for this slot: the key every member can check (members try all their secrets).
      let newest: Uint8Array | null = null; for (const s of a.secrets()) newest = s;
      if (!newest) return;
      const key = slotKey(newest, slotOf(a.now()));
      // One packet per interface, each made for the address it leaves from (the receiver checks that address).
      for (const i of this.o.interfaces()) sock.send(makeAnnouncement(key, port, i), i);
    };
    tick();
    this.#timer = setInterval(tick, this.o.everyMs ?? ANNOUNCE_EVERY_MS);
    this.#timer.unref?.();
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer); this.#timer = null; this.#sock?.close(); this.#sock = null;
    // WHY released here and only if taken: the phone must not keep the radio awake once discovery is off
    if (this.#locked) { this.#locked = false; (this.o.multicastLock ?? hostMulticastLock).release(); }
  }
}
