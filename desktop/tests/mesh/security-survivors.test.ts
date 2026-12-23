// Protections the standards review found NO test for (its mutants survived). Each test below fails if its protection is removed.
import { describe, expect, it } from 'vitest';
import { aeadSeal } from '../../src/main/mesh/crypto/aead';
import { concat, u64 } from '../../src/main/mesh/crypto/bytes';
import { encode } from '../../src/main/mesh/crypto/cbor';
import { FrameReceiver, FrameSender, peekHeader } from '../../src/main/mesh/crypto/frames';
import { frameKey, newSetSecret } from '../../src/main/mesh/crypto/keys';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { Existing, NewDevice, type ExistingState } from '../../src/main/mesh/crypto/pairing';
import { makeGenesisEntry } from '../../src/main/mesh/crypto/roster';
import { noteBody } from '../../src/main/mesh/wire';

describe('junk does not poison the replay table (review mutant M2)', () => {
  it('a frame that opens (right key) but carries a BAD signature leaves the genuine frame with the same counter acceptable', () => {
    const A = generateIdentity();
    const setId = setIdFor(A.signKey);
    const secret = newSetSecret();
    const genuine = new FrameSender({ identity: A, setId }).seal({ secret, gen: 1, group: 'g', kind: 'note', body: noteBody('real') });
    // someone who holds the set secret re-seals the same header (same sender, session, counter) with a signature that is not A's
    const h = peekHeader(genuine);
    const header = { v: h.v, set: h.set, to: h.to, group: h.group, gen: h.gen, from: h.from, session: h.session, counter: h.counter, kind: h.kind };
    const aad = encode(header as never);
    const inner = encode({ b: encode(noteBody('junk') as never), s: Buffer.alloc(64, 1) } as never);
    const junk = encode({ h: header, c: aeadSeal(frameKey(secret, setId, h.gen, h.from, h.session), concat(Buffer.alloc(4), u64(h.counter)), aad, inner) } as never);
    const rx = new FrameReceiver({ setId, secretFor: () => secret, signKeyFor: () => A.signKey });
    expect(() => rx.open(junk)).toThrow(/bad-signature/);
    expect(() => rx.open(genuine)).not.toThrow(); // had the junk been recorded first, this would be refused as a replay
  });
});

describe('pairing: the welcome and the new device\'s proof of possession (review mutants M13, M18)', () => {
  const host = () => {
    const id = generateIdentity();
    const state: ExistingState = { setId: setIdFor(id.signKey), secrets: new Map([[1, newSetSecret()]]), roster: [makeGenesisEntry(id, 'Desktop', 'linux', 1)] };
    const prompts: unknown[] = [];
    return { E: new Existing(id, state, { onAddPrompt: (i) => { prompts.push(i); return undefined; } }), prompts };
  };
  it('decide() before the matching-number step is finished sends nothing (no welcome without the stage check)', () => {
    const { E } = host();
    const inv = E.openInvite();
    const N = new NewDevice(generateIdentity(), { room: inv.room, secret: Buffer.from(inv.code!) }, { name: 'Phone', platform: 'android' });
    const toE = [N.start()];
    while (toE.length) {
      const m = toE.shift()!;
      for (const o of E.onMessage('c', m)) toE.push(...N.onMessage(o), ...N.agree(true));
      if (toE.length > 0) expect(E.decide('c', true)).toEqual([]); // more of the exchange is still to come: an early "yes" must do nothing
    }
    expect(E.decide('c', true).length).toBeGreaterThan(0); // after the whole exchange the same "yes" releases the welcome
  });
  it('a new device whose proof of possession is not signed by the key it presents is refused before any prompt', () => {
    const { E, prompts } = host();
    const inv = E.openInvite();
    const real = generateIdentity();
    const other = generateIdentity();
    // presents `real`'s public key but signs its proof with `other`'s secret
    // (a proxy over an empty object, because a proxy over `other` itself may not change its read-only fields)
    const lying = new Proxy({}, { get: (_t, k) => (k === 'signKey' ? real.signKey : Reflect.get(other, k, other)) });
    const N = new NewDevice(lying as never, { room: inv.room, secret: Buffer.from(inv.code!) }, { name: 'Phone', platform: 'android' });
    const toE = [N.start()];
    for (let i = 0; i < 20 && toE.length; i++) {
      const m = toE.shift()!;
      try { for (const o of E.onMessage('c', m)) toE.push(...N.onMessage(o), ...N.agree(true)); } catch { /* benign in this test: a refusal may surface as a throw; what is asserted is that no prompt was raised */ }
    }
        expect(prompts.length).toBe(0);
    expect(N.result && N.result.ok).not.toBe(true);
  });
});
