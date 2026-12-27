// Two ends of the file transfer joined by an in-memory live lane that encodes and decodes every body like the wire does, and can lose frames by rule.
import { decode, encode, type CborValue } from '../../src/main/mesh/crypto/cbor';
import type { FetchFrame, FetchLink } from '../../src/main/mesh/files/fetch';

export const A_HEX = Buffer.alloc(16, 1).toString('hex');
export const B_HEX = Buffer.alloc(16, 2).toString('hex');
export function lane() {
  const l = {
    drop: [] as Array<(kind: string, to: string) => boolean>, off: new Set<string>(), sent: [] as string[], bytes: 0,
    ends: new Map<string, (f: FetchFrame) => unknown>(),
    link(from: string): FetchLink {
      return { sendLive: (a) => {
        const to = a.to!.toString('hex');
        if (l.off.has(from) || l.off.has(to)) return false;
        l.sent.push(a.kind);
        const body = decode(encode(a.body as CborValue));
        if (a.kind === 'fetch.chunk') l.bytes += (body as { bytes: Buffer }).bytes.length;
        if (!l.drop.some((d) => d(a.kind, to))) setImmediate(() => { void l.ends.get(to)?.({ header: { kind: a.kind, from: Buffer.from(from, 'hex') }, body }); });
        return true;
      } };
    },
  };
  return l;
}
