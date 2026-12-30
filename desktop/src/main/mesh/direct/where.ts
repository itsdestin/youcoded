// Where a device listens on its home network, as it tells another of the person's devices through the relay (sealed; the relay cannot read it). WHY: a computer with a firewall cannot
// hear announcements, and two such computers cannot be called at all. A device that knows where the other is can call it, and when BOTH call each other at once from the ports they named,
// each firewall takes the other's call for the answer to its own.
import { asMap, asText, asUint, type CborValue } from '../crypto/cbor';
import { isLoopback, isPrivateAddress, isTailnetRange, tailnetAddresses } from './discovery';
import { deviceInterfaces } from './interfaces';

export const KIND_WHERE = 'direct.where';
/** `hosts`: its listening addresses. `port`: the listener. `punch`: the port it will call THIS recipient from, and may be called at. `ask`: please tell me yours. */
export interface Where { hosts: string[]; port: number; punch: number; ask: boolean }
export const MAX_WHERE_HOSTS = 4;

export const whereBody = (w: Where): CborValue => ({ h: w.hosts, p: w.port, x: w.punch, a: w.ask });
export function parseWhere(body: unknown): Where | null {
  try {
    const m = asMap(body, 'where'); 
    if (!Array.isArray(m.h) || m.h.length > MAX_WHERE_HOSTS || typeof m.a !== 'boolean') return null;
    const hosts = m.h.map((h) => asText(h, 'host', 45));
    const port = asUint(m.p, 'port'); const punch = asUint(m.x, 'punch');
    if (port < 1 || port > 65535 || punch < 1 || punch > 65535) return null;
    return { hosts, port, punch, ask: m.a };
  } catch { return null; /* benign: a malformed one is ignored */ }
}

const num = (ip: string): number => ip.split('.').reduce((n, x) => (n * 256 + Number(x)) >>> 0, 0);
/** The first pair (mine, theirs) on one network: theirs is private and inside the range of one of my listening interfaces. WHY so strict: an address told to this device is only ever called on the home network it is on. */
export function sameNetworkPair(mine: string[], theirs: string[], allowLoopback: boolean, ifaces = deviceInterfaces()): { local: string; remote: string } | null {
  const masks = new Map<string, string>();
  for (const list of Object.values(ifaces)) for (const i of list ?? []) if (i.family === 'IPv4') masks.set(i.address, i.netmask);
  for (const remote of theirs) {
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(remote) || !(isPrivateAddress(remote) || (allowLoopback && isLoopback(remote)))) continue;
    for (const local of mine) {
      const mask = masks.get(local) ?? (allowLoopback && isLoopback(local) ? '255.0.0.0' : undefined);
      if (mask && ((num(local) & num(mask)) >>> 0) === ((num(remote) & num(mask)) >>> 0)) return { local, remote };
    }
  }
  return null;
}

/** Their Tailscale address and mine, when both devices have one. Their address is called from anywhere: it stays the same on every network. */
export function tailnetPair(mine: string[], theirs: string[], ifaces = deviceInterfaces()): { local: string; remote: string } | null {
  const local = tailnetAddresses(ifaces).find((a) => mine.includes(a));
  const remote = theirs.find(isTailnetRange);
  return local && remote ? { local, remote } : null;
}

/** A mark of the network `local` is on, from what every platform gives without asking: this device's own address and range, and the IPv6 ranges the router hands out there (if any). */
export function networkMark(local: string, ifaces = deviceInterfaces()): { v4: string; v6: string[] } | null {
  for (const list of Object.values(ifaces)) {
    const mine = list?.find((i) => i.family === 'IPv4' && i.address === local);
    if (!mine) continue;
    const range = (ip: string): string => { const [head, tail] = ip.split('::').map((s) => (s ? s.split(':') : [])); return [...head, ...Array<string>(tail ? 8 - head.length - tail.length : 0).fill('0'), ...(tail ?? [])].slice(0, 4).join(':'); };
    return { v4: `${local}/${mine.netmask}`, v6: [...new Set(list!.filter((i) => i.family === 'IPv6' && !i.internal && !/^fe80/i.test(i.address)).map((i) => range(i.address)))] };
  }
  return null;
}
/** WHY IPv6 ranges only have to overlap when both sides have some: a router whose internet is down may stop handing out its range, which is when calling matters most. */
export const sameNetworkMark = (a: { v4: string; v6: string[] }, b: { v4: string; v6: string[] }): boolean => a.v4 === b.v4 && (!a.v6.length || !b.v6.length || a.v6.some((x) => b.v6.includes(x)));

/** The pair of call ports for one minute of re-finding without the server: each side works out the same pair from its own clock.
 *  WHY a new pair each minute: a firewall remembers an unanswered call for two minutes, and calling on the same pair while the other side is not
 *  calling leaves a record that fails the next tries, for minutes. The pair comes round again after eight, when that record is gone. */
export const portsForMinute = (theirs: number, mine: number, minute: number): { theirs: number; mine: number } =>
  ({ theirs: Math.min(theirs + minute % 8, 65535), mine: Math.min(mine + minute % 8, 65535) });
