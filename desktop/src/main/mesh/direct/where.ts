// Where a device listens on its home network, as it tells another of the person's devices through the relay (sealed; the relay cannot read it). WHY: a computer with a firewall cannot
// hear announcements, and two such computers cannot be called at all. A device that knows where the other is can call it, and when BOTH call each other at once from the ports they named,
// each firewall takes the other's call for the answer to its own.
import os from 'node:os';
import { asMap, asText, asUint, onlyKeys, type CborValue } from '../crypto/cbor';
import { isLoopback, isPrivateAddress } from './discovery';

export const KIND_WHERE = 'direct.where';
/** `hosts`: its listening addresses. `port`: the listener. `punch`: the port it will call THIS recipient from, and may be called at. `ask`: please tell me yours. */
export interface Where { hosts: string[]; port: number; punch: number; ask: boolean }
export const MAX_WHERE_HOSTS = 4;

export const whereBody = (w: Where): CborValue => ({ h: w.hosts, p: w.port, x: w.punch, a: w.ask });
export function parseWhere(body: unknown): Where | null {
  try {
    const m = asMap(body, 'where'); onlyKeys(m, ['h', 'p', 'x', 'a'], 'where');
    if (!Array.isArray(m.h) || m.h.length > MAX_WHERE_HOSTS || typeof m.a !== 'boolean') return null;
    const hosts = m.h.map((h) => asText(h, 'host', 45));
    const port = asUint(m.p, 'port'); const punch = asUint(m.x, 'punch');
    if (port < 1 || port > 65535 || punch < 1 || punch > 65535) return null;
    return { hosts, port, punch, ask: m.a };
  } catch { return null; /* benign: a malformed one is ignored */ }
}

const num = (ip: string): number => ip.split('.').reduce((n, x) => (n * 256 + Number(x)) >>> 0, 0);
/** The first pair (mine, theirs) on one network: theirs is private and inside the range of one of my listening interfaces. WHY so strict: an address told to this device is only ever called on the home network it is on. */
export function sameNetworkPair(mine: string[], theirs: string[], allowLoopback: boolean, ifaces = os.networkInterfaces()): { local: string; remote: string } | null {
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
