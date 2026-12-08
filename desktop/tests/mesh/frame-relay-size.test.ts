// A sealed frame must fit the relay's frame limit at every body size the replicator can send (padding included).
// The first real run with a 3 MB chat: bodies of 600 KB were padded up to 1 MiB, the sealed frame came to 1 MiB + 214 bytes, the relay refused it ("hold refused: frame") and the chat never reached the other device.
import { describe, expect, it } from 'vitest';
import { FrameReceiver, FrameSender } from '../../src/main/mesh/crypto/frames';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MAX_FRAME_BYTES as RELAY_MAX_FRAME } from '../../src/shared/mesh-protocol';
import { PAYLOAD_BUDGET_BYTES } from '../../src/main/mesh/replicator/wire';
import { toHex } from '../../src/main/mesh/crypto/bytes';

describe('sealed frame size against the relay limit', () => {
  it.each([1000, 100_000, 300_000, 524_000, 600_000, PAYLOAD_BUDGET_BYTES, PAYLOAD_BUDGET_BYTES + 2000])('a %i byte body, padded, fits the relay and still opens', (n) => {
    const id = generateIdentity(); const setId = setIdFor(id.signKey); const secret = newSetSecret();
    const sender = new FrameSender({ identity: id, setId, padding: 'buckets' });
    const wire = sender.seal({ secret, gen: 1, group: 'chat.x', kind: 'rep.lines', body: { l: Buffer.alloc(n, 7) } });
    expect(wire.length).toBeLessThanOrEqual(RELAY_MAX_FRAME);
    const rx = new FrameReceiver({ setId, secretFor: () => secret, signKeyFor: (d) => (toHex(d) === toHex(id.deviceId) ? id.signKey : undefined) });
    expect((rx.open(wire).body as { l: Buffer }).l.length).toBe(n);
  });
  it('small bodies are still padded to powers of two (what padding is for)', () => {
    const id = generateIdentity(); const setId = setIdFor(id.signKey); const secret = newSetSecret();
    const sender = new FrameSender({ identity: id, setId, padding: 'buckets' });
    const a = sender.seal({ secret, gen: 1, group: 'g', kind: 'k', body: { l: Buffer.alloc(300) } }).length;
    const b = sender.seal({ secret, gen: 1, group: 'g', kind: 'k', body: { l: Buffer.alloc(330) } }).length;
    expect(a).toBe(b);
  });
});
