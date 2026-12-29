// "I am here": a device that has just started, woken or come to the front says so to the home network, and a computer that hears it calls back at once. WHY this shape: a computer's firewall drops a
// phone's call, but the usual Linux firewalls (ufw, firewalld) let multicast DNS questions in, and the phone has no firewall, so the computer's call to it gets through. What is sent is an ordinary
// mDNS question for one fixed service name: no device name, id, address list or key, and nobody answers it. It is a hint only: every connection is still proven by the handshake.
import dgram from 'node:dgram';
import { hasHost, hostCall, hostOs } from '../../headless/host-bridge';
import { privateInterfaceAddresses } from './discovery';

const GROUP = '224.0.0.251';
const PORT = 5353;
/** Also named in ios/project.yml (NSBonjourServices) and the iPhone app's `meshKnock`. */
export const KNOCK_SERVICE = '_ycmesh._tcp';
const NAME = Buffer.concat([...`${KNOCK_SERVICE}.local`.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
/** One question: header (one question), the name, type PTR, class IN. */
export const knockPacket = (): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), NAME, Buffer.from([0, 12, 0, 1])]);
export const isKnock = (pkt: Buffer): boolean => pkt.length >= 12 && (pkt[2] & 0x80) === 0 && pkt.includes(NAME);

export interface Knock {
  /** `heard`: a knock came from this address. Safe to call again after the addresses changed. */
  start(heard: (from: string) => void): void;
  send(): void;
  stop(): void;
}

export function systemKnock(interfaces: () => string[] = () => privateInterfaceAddresses(), log?: (event: string, fields?: Record<string, string>) => void): Knock {
  let sock: dgram.Socket | null = null;
  let joined = new Set<string>();
  const failed = (why: string) => (e: unknown): void => log?.('direct-knock-problem', { why: `${why}: ${(e as NodeJS.ErrnoException).code ?? 'error'}` });
  const join = (): void => {
    const want = new Set(interfaces());
    for (const i of want) if (!joined.has(i)) { try { sock?.addMembership(GROUP, i); } catch (e) { failed('join')(e); } }
    joined = want;
  };
  return {
    start(heard) {
      // WHY a phone never listens: nothing blocks a call to it, and an iPhone app may not receive raw multicast anyway
      if (hasHost()) return;
      if (sock) { join(); return; }
      // WHY reuseAddr: the system's own mDNS service (and other programs) hold this port too; each gets its own copy of a multicast packet
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock = s; joined = new Set();
      s.on('error', (e) => { failed('listen')(e); s.close(); if (sock === s) sock = null; });
      s.on('message', (pkt, from) => { if (isKnock(pkt)) heard(from.address); });
      s.bind(PORT, () => { s.unref(); join(); });
    },
    send() {
      // WHY through the app on an iPhone: it may ask through the system's Bonjour, not send multicast itself
      if (hasHost() && hostOs() === 'ios') { void hostCall('meshKnock', {}, 3_000).catch(failed('ask the app')); return; }
      for (const i of interfaces()) {
        const s = dgram.createSocket('udp4');
        s.on('error', (e) => { failed('send')(e); s.close(); });
        s.bind(0, i, () => { try { s.setMulticastInterface(i); s.send(knockPacket(), PORT, GROUP, () => s.close()); } catch (e) { failed('send')(e); s.close(); } });
      }
    },
    stop() { sock?.close(); sock = null; joined = new Set(); },
  };
}
