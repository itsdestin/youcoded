// Which addresses a picture download may reach. MAIN fetches, and it can reach this machine and the LAN, so only
// public addresses are allowed, checked on the RESOLVED addresses.
import { BlockList, isIP } from 'node:net';

const RANGES: [string, number, 'ipv4' | 'ipv6', string][] = [
  ['0.0.0.0', 8, 'ipv4', 'unspecified'],
  ['127.0.0.0', 8, 'ipv4', 'loopback'],
  ['10.0.0.0', 8, 'ipv4', 'private'],
  ['172.16.0.0', 12, 'ipv4', 'private'],
  ['192.168.0.0', 16, 'ipv4', 'private'],
  ['169.254.0.0', 16, 'ipv4', 'link-local'],
  ['100.64.0.0', 10, 'ipv4', 'carrier-grade NAT'],
  ['192.0.0.0', 24, 'ipv4', 'special-purpose'],
  ['198.18.0.0', 15, 'ipv4', 'special-purpose'],
  ['224.0.0.0', 4, 'ipv4', 'multicast'],
  ['240.0.0.0', 4, 'ipv4', 'reserved'],
  ['::', 128, 'ipv6', 'unspecified'],
  ['::1', 128, 'ipv6', 'loopback'],
  ['fc00::', 7, 'ipv6', 'unique-local'],
  ['fe80::', 10, 'ipv6', 'link-local'],
  ['fec0::', 10, 'ipv6', 'site-local'],
  ['ff00::', 8, 'ipv6', 'multicast'],
  ['64:ff9b:1::', 48, 'ipv6', 'local NAT64'],
  // Teredo hides an IPv4 address scrambled (could be 127.0.0.1); it is retired, so refuse the range.
  ['2001::', 32, 'ipv6', 'Teredo tunnel'],
];

// BlockList also matches IPv4-mapped IPv6 against the IPv4 ranges.
const LISTS = RANGES.map(([addr, prefix, family, why]) => {
  const list = new BlockList();
  list.addSubnet(addr, prefix, family);
  return { list, why };
});

function hextets(v6: string): number[] {
  let s = v6;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split('.').map(Number);
    s = s.slice(0, -dotted[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail] = s.split('::');
  const part = (x: string | undefined) => (x ? x.split(':').filter(Boolean).map((h) => parseInt(h, 16)) : []);
  const h = part(head), t = part(tail);
  return tail === undefined ? h : [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
}

const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** IPv4 carried by NAT64, 6to4 and IPv4-compatible forms, which must be judged by it. */
function embeddedV4(v6: string): string | null {
  const g = hextets(v6);
  if (g.length !== 8) return null;
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  if (g.slice(0, 6).every((x) => x === 0)) return v4(g[6], g[7]);
  return null;
}

/** null when public; else the class (for the log). A non-IP is refused. */
export function nonPublicReason(ip: string): string | null {
  const bare = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, ''); // [v6] literal, zone id
  const v = isIP(bare);
  if (!v) return 'not an address';
  for (const { list, why } of LISTS) if (list.check(bare, v === 4 ? 'ipv4' : 'ipv6')) return why;
  if (v === 6) {
    const inner = embeddedV4(bare);
    if (inner) return nonPublicReason(inner);
  }
  return null;
}
