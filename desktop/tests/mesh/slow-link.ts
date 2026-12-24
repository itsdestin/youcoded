// A pretend pair of devices whose relay link has a speed limit, for "what waits behind file bytes" tests. Real Links, real sealing, over the in-memory
// carrier; each direction of the slow device's link is one first-in first-out pipe, as a socket (and the relay's queue for it) is.
import { randomBytes } from 'crypto';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryCarrier, MemoryHub } from '../../src/main/mesh/carrier-memory';
import { Link, type LinkFrame } from '../../src/main/mesh/link';
import { tmp } from './helpers';

export interface Speed { /** bytes per second; 0 = no limit */ rate: number; /** one-way delay */ delayMs: number }
export interface End { id: DeviceIdentity; hex: string; link: Link; carrier: MemoryCarrier; on: (f: LinkFrame) => void; /** how long a message handed over now would sit behind what is already queued */ behindMs: () => number }

export async function slowPair(speed: Speed): Promise<{ a: End; b: End; speed: Speed }> {
  const hub = new MemoryHub(); const secret = newSetSecret();
  const ids = [generateIdentity(), generateIdentity()]; const setId = setIdFor(ids[0].signKey);
  const make = async (i: number): Promise<End> => {
    const id = ids[i]; const hex = id.deviceId.toString('hex');
    const carrier = hub.carrier(`d${i}`); carrier.deviceHex = hex;
    let free = 0;   // when this direction's pipe next has nothing queued
    carrier.passFilter = (_g, _to, frame) => {
      const now = performance.now(); free = Math.max(free, now) + (speed.rate ? (frame.length / speed.rate) * 1000 : 0);
      return Math.round(free - now + speed.delayMs);
    };
    const end = { id, hex, carrier, on: (() => undefined) as (f: LinkFrame) => void } as End;
    let saved = 0;
    end.behindMs = () => Math.max(0, free - performance.now());
    end.link = new Link({
      identity: id, setId, carrier, meshDir: tmp(`slow-${i}-`), secrets: () => new Map([[1, secret]]),
      signKeyFor: (d) => ids.find((x) => x.deviceId.equals(d))?.signKey,
      counter: { get: () => saved, set: async (v) => { saved = v; } }, onFrame: (f) => end.on(f),
    });
    await end.link.start([]);
    return end;
  };
  return { a: await make(0), b: await make(1), speed };
}
export const noise = (n: number): Buffer => randomBytes(n);
