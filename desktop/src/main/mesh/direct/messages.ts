// Same-wifi direct path: what travels INSIDE the encrypted channel (after the handshake in proto.ts). One CBOR map per record,
// parsed strictly (crypto/cbor.ts is size-bounded and rejects odd shapes); anything that does not fit throws and the caller hangs up.
// The sealed frame inside is byte-identical to what the relay would carry (design 5.2), so nothing here reads or changes it.
import { asBytes, asMap, asText, asUint, decode, encode, onlyKeys, type CborValue } from '../crypto/cbor';

const MAX_GROUP_CHARS = 100;
export type Ask =
  | { t: 'hold'; i: number; g: string; s: string; n: number; l: boolean; f: Buffer }
  | { t: 'ack'; i: number; r: 'kept' | 'retry' | 'skip' }
  | { t: 'pass'; g: string; f: Buffer }
  | { t: 'ping' };

const ACKS = ['kept', 'retry', 'skip'] as const;

export function encodeAsk(a: Ask): Buffer {
  switch (a.t) {
    case 'hold': return encode({ t: 'hold', i: a.i, g: a.g, s: a.s, n: a.n, l: a.l, f: a.f });
    case 'ack': return encode({ t: 'ack', i: a.i, r: a.r });
    case 'pass': return encode({ t: 'pass', g: a.g, f: a.f });
    case 'ping': return encode({ t: 'ping' });
  }
}

/** Throws on anything malformed: a wrong key, a wrong type, an over-long group. */
export function parseAsk(bytes: Uint8Array): Ask {
  const m = asMap(decode(bytes) as CborValue, 'direct message');
  const t = asText(m.t, 't', 8);
  if (t === 'hold') {
    onlyKeys(m, ['t', 'i', 'g', 's', 'n', 'l', 'f'], 'hold');
    if (typeof m.l !== 'boolean') throw new RangeError('hold.l');
    return { t, i: asUint(m.i, 'i', 0xffffffff), g: asText(m.g, 'g', MAX_GROUP_CHARS), s: asText(m.s, 's', 64), n: asUint(m.n, 'n'), l: m.l, f: asBytes(m.f, 'f') };
  }
  if (t === 'ack') {
    onlyKeys(m, ['t', 'i', 'r'], 'ack');
    const r = asText(m.r, 'r', 8);
    if (!(ACKS as readonly string[]).includes(r)) throw new RangeError('ack.r');
    return { t, i: asUint(m.i, 'i', 0xffffffff), r: r as 'kept' | 'retry' | 'skip' };
  }
  if (t === 'pass') { onlyKeys(m, ['t', 'g', 'f'], 'pass'); return { t, g: asText(m.g, 'g', MAX_GROUP_CHARS), f: asBytes(m.f, 'f') }; }
  if (t === 'ping') { onlyKeys(m, ['t'], 'ping'); return { t }; }
  throw new RangeError('unknown direct message');
}
