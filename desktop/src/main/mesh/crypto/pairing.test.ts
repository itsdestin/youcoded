// Pairing over a hostile in-memory pipe. Ported from the T5 prototype's run-pairing.mjs scenarios
// (the pipe sees every message and may read, drop, replay, reorder and inject; E counts failures;
// nothing else is trusted), plus the cases the T5 gap list adds. The prototype's Monte Carlo and
// timing runs are research output, not regression checks, and are not ported.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CODE_ALPHABET, CODE_LENGTH, Existing, INVITE_LIFETIME_MS, MAX_CONNECTIONS, MAX_FAILURES, MAX_MESSAGE_BYTES, MIN_ROOM_BYTES, NewDevice, PROMPT_LIFETIME_MS, SAS_DIGITS, generateCode, nameBesideNumber, normalizeCode, shortAuthString, type AddPromptInfo, type ExistingState, type Invite, type PairingSuccess } from './pairing';
import { CPace } from './cpace';
import { decode, encode } from './cbor';
import { FrameReceiver, FrameSender } from './frames';
import { generateIdentity, setIdFor, type DeviceIdentity } from './identity';
import { LABEL, sha256, toHex } from './bytes';
import { MAX_SEEN, makeAddEntry, makeGenesisEntry, makeRemoveEntry, makeRenameEntry, seenForNextEntry, verifyRosterLog, type SignedEntry } from './roster';
import { newSetSecret } from './keys';
import { MeshCryptoError } from './errors';

const tOf = (b: Uint8Array): string => {
  try {
    return String((decode(b) as { t: string }).t);
  } catch {
    return '?';
  }
};

interface Item { dir: 'N2E' | 'E2N'; conn: string; bytes: Buffer }
interface Adv { mangle?: (item: Item, ctx: { q: Item[] }) => Item[] }

function makeSet(opts: { approve?: boolean | undefined; now?: () => number; revealNonce?: Buffer } = {}) {
  const id = generateIdentity();
  const setId = setIdFor(id.signKey);
  const state: ExistingState = { setId, secrets: new Map([[1, newSetSecret()]]), roster: [makeGenesisEntry(id, 'Desktop', 'linux', 1)] };
  const prompts: AddPromptInfo[] = [];
  const added: unknown[] = [];
  const E = new Existing(id, state, {
    onAddPrompt: (info) => {
      prompts.push(info);
      return 'approve' in opts ? opts.approve : true;
    },
    onAdded: (e) => added.push(e),
    now: opts.now,
    testHooks: opts.revealNonce ? { revealNonce: opts.revealNonce } : undefined,
  });
  return { id, state, E, prompts, added };
}
const newDev = (inv: Pick<Invite, 'room' | 'secret'>, name = 'Phone') =>
  new NewDevice(generateIdentity(), { room: inv.room, secret: inv.secret }, { name, platform: 'android' });

/** Run N against E through a pipe. */
function pipeRun(E: Existing, N: NewDevice, adv: Adv = {}): Item[] {
  const log: Item[] = [];
  const q: Item[] = [{ dir: 'N2E', conn: 'n1', bytes: N.start() }];
  for (let steps = 0; q.length && steps < 200; steps++) {
    const item = q.shift() as Item;
    log.push(item);
    const deliver = adv.mangle ? adv.mangle(item, { q }) : [item];
    for (const d of deliver) {
      if (d.dir === 'N2E') for (const r of E.onMessage(d.conn, d.bytes)) q.push({ dir: 'E2N', conn: d.conn, bytes: r });
      else if (d.conn === 'n1') for (const r of [...N.onMessage(d.bytes), ...N.agree(true)]) q.push({ dir: 'N2E', conn: 'n1', bytes: r });
    }
  }
  return log;
}
/** The pipe-only attacker plays N itself against E with a guessed secret. */
function attacker(E: Existing, inv: Invite, guess: string, tag: string): NewDevice {
  const A = newDev({ room: inv.room, secret: Buffer.from(guess) }, 'attacker');
  let msgs: Buffer[] = [A.start()];
  for (let i = 0; i < 10 && msgs.length; i++) {
    const next: Buffer[] = [];
    for (const m of msgs) for (const r of E.onMessage(tag, m)) next.push(...A.onMessage(r), ...A.agree(true));
    msgs = next;
  }
  return A;
}
const wrongCode = (not: string): string => {
  for (;;) {
    const c = generateCode();
    if (c !== not) return c;
  }
};

describe('a newer build\'s pairing messages', () => {
  it('a field this build does not know on any message is ignored', () => {
    const { E } = makeSet();
    const N = newDev(E.openInvite());
    const seen: string[] = [];
    pipeRun(E, N, { mangle: (item) => { seen.push(tOf(item.bytes)); return [{ ...item, bytes: Buffer.from(encode({ ...(decode(item.bytes) as Record<string, never>), later: 1 })) }]; } });
    expect(seen).toEqual(expect.arrayContaining(['reveal', 'agree']));
    expect(N.result?.ok).toBe(true);
  });
});

describe('typed code, honest devices, a recording pipe', () => {
  const { E, state, prompts, added, id } = makeSet();
  const inv = E.openInvite();
  const N = newDev(inv, 'Phone');
  const log = pipeRun(E, N);
  it('completes; both sides show the same matching number', () => {
    expect(N.result?.ok).toBe(true);
    if (!N.result?.ok) return;
    expect(N.result.sas).toBe(prompts[0].sas);
    expect(N.result.sas).toMatch(new RegExp(`^\\d{${SAS_DIGITS}}$`));
  });
  it('key confirmation happens BEFORE "Add this device?"; the name appears only then', () => {
    expect(E.events).toEqual(['pake1', 'confirm-ok', 'prompt', 'offer-sent', 'welcome-sent']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].name).toBe('Phone');
  });
  it('the new device learns the host\'s name with the number, and it never crosses the pipe readably', () => {
    expect(N.peerName).toBe('Desktop');
    expect(log.some((i) => Buffer.from(i.bytes).includes('Desktop'))).toBe(false);
  });
  it('the set secret, signed roster and a first real frame arrive', () => {
    if (!N.result?.ok) throw new Error('not paired');
    const paired: PairingSuccess = N.result;
    expect(paired.existing.deviceId).toEqual(id.deviceId);
    expect(N.result.secrets.get(1)?.equals(Buffer.from(state.secrets.get(1) as Uint8Array))).toBe(true);
    expect(N.result.roster).toHaveLength(2);
    expect(added).toHaveLength(1);
    const sender = new FrameSender({ identity: id, setId: state.setId });
    const wire = sender.seal({ secret: state.secrets.get(1) as Uint8Array, gen: 1, group: 'chat:x', kind: 'lines', body: { ok: 1 } });
    const rx = new FrameReceiver({ setId: N.result.setId, secretFor: (g) => N.result?.ok ? N.result.secrets.get(g) : undefined, signKeyFor: (d) => (N.result?.ok ? N.result.devices.get(toHex(d))?.signKey : undefined) });
    expect((rx.open(wire).body as { ok: number }).ok).toBe(1);
  });
  it('a set that keeps more than 256 secrets can still take a new device', () => {
    const big = makeSet();
    for (let g = 2; g <= 300; g++) (big.state.secrets as Map<number, Buffer>).set(g, newSetSecret());
    const n = newDev(big.E.openInvite());
    pipeRun(big.E, n);
    expect(n.result?.ok && n.result.secrets.size).toBe(300);
  });
  // WHY: the welcome's device list was checked for who is on it, not for who has been removed from it
  it('a welcome from a device that the list shows as removed is refused', () => {
    const A = generateIdentity(); const B = generateIdentity(); const N = generateIdentity(); const setId = setIdFor(A.signKey);
    const info = (d: DeviceIdentity, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });
    const g = makeGenesisEntry(A, 'A', 'linux', 1);
    const addB = makeAddEntry(A, info(B, 'B'), [g.id], 2);
    const addN = makeAddEntry(A, info(N, 'N'), [addB.id], 3);
    const gone = makeRemoveEntry(A, B.deviceId, [addN.id], 4);
    // N is already on the list (a pairing whose welcome was lost), so the host adds nothing and hands the list over as it stands
    const E = new Existing(B, { setId, secrets: new Map([[1, newSetSecret()]]), roster: [g, addB, addN, gone] }, { onAddPrompt: () => true, onAdded: () => undefined });
    const inv = E.openInvite();
    const n = new NewDevice(N, { room: inv.room, secret: inv.secret }, { name: 'N', platform: 'linux' });
    pipeRun(E, n);
    expect(n.result).toMatchObject({ ok: false, why: 'welcome shows a removed device' });
  });
  it('the recording pipe saw none of: the device name, the code, the set secret', () => {
    const seen = Buffer.concat(log.map((l) => l.bytes));
    expect(seen.includes(Buffer.from('Phone'))).toBe(false);
    expect(seen.includes(inv.secret)).toBe(false);
    expect(seen.includes(Buffer.from(state.secrets.get(1) as Uint8Array))).toBe(false);
  });
  it('the code is single-use: spent after one success; the right code replayed afterwards is refused', () => {
    expect(E.isSpent).toBe(true);
    const again = attacker(E, inv, inv.code as string, 'late');
    expect(again.result).toEqual({ ok: false, why: 'closed' });
  });
});

describe('a pipe that drops, replays, reorders and injects', () => {
  it('dropping the confirmation: no prompt on E, no result on N', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N, { mangle: (it) => (tOf(it.bytes) === 'cN' ? [] : [it]) });
    expect(prompts).toHaveLength(0);
    expect(N.result).toBeNull();
  });
  it('a confirmation held back, then delivered late and twice: accepted at most once', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const N = newDev(inv);
    const held: Item[] = [];
    pipeRun(E, N, { mangle: (it) => { if (tOf(it.bytes) === 'cN') { held.push(it); return []; } return [it]; } });
    for (const h of held) {
      E.onMessage(h.conn, h.bytes);
      E.onMessage(h.conn, h.bytes);
    }
    expect(E.events.filter((e) => e === 'confirm-ok')).toHaveLength(1);
    expect(prompts).toHaveLength(0); // N never saw E's answer, so it never sent its name
    expect(N.result).toBeNull();
  });
  it('garbage and a forged welcome injected into N are ignored; the real welcome still completes', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N, { mangle: (it, { q }) => {
      if (it.dir === 'E2N' && tOf(it.bytes) === 'cE') {
        q.push({ dir: 'E2N', conn: 'n1', bytes: encode({ t: 'welcome', ct: randomBytes(300) }) });
        q.push({ dir: 'E2N', conn: 'n1', bytes: randomBytes(50) });
      }
      return [it];
    } });
    expect(N.result?.ok).toBe(true);
  });
  it('replaying a whole recorded session: no second prompt at the spent code; 1 failure and no prompt at a fresh code', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const log = pipeRun(E, newDev(inv));
    const before = E.failureCount;
    for (const l of log.filter((x) => x.dir === 'N2E')) E.onMessage('replay', l.bytes);
    expect(E.failureCount).toBe(before);
    expect(prompts).toHaveLength(1);
    const { E: E2, prompts: p2 } = makeSet();
    E2.openInvite();
    for (const l of log.filter((x) => x.dir === 'N2E')) E2.onMessage('replay', l.bytes);
    expect(E2.failureCount).toBe(1);
    expect(p2).toHaveLength(0);
    expect(E2.events).not.toContain('confirm-ok');
  });
  it('messages out of order, for an unknown connection, or after a drop are ignored and cost nothing', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    expect(E.onMessage('nobody', encode({ t: 'cN', mac: randomBytes(32) }))).toEqual([]);
    expect(E.onMessage('nobody', encode({ t: 'hello', ct: randomBytes(40) }))).toEqual([]);
    const N = newDev(inv);
    const first = E.onMessage('c', N.start());
    expect(first).toHaveLength(1);
    E.dropConnection('c');
    expect(E.onMessage('c', encode({ t: 'cN', mac: randomBytes(32) }))).toEqual([]);
    expect(E.failureCount).toBe(0);
  });
});

describe('online guessing: the code burns after 3 failures counted on E', () => {
  it('three wrong guesses burn it; afterwards even the CORRECT code is refused and no prompt is shown', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const attempts = [0, 1, 2].map((i) => attacker(E, inv, wrongCode(inv.code as string), 'evil' + i));
    expect(attempts.every((a) => a.result?.ok === false)).toBe(true);
    expect(E.failureCount).toBe(MAX_FAILURES);
    expect(E.isBurned).toBe(true);
    const legit = newDev(inv);
    pipeRun(E, legit);
    expect(legit.result).toEqual({ ok: false, why: 'closed' });
    expect(prompts).toHaveLength(0);
    expect(E.evaluatedCount).toBe(3); // no 4th guess is ever checked
  });
  it('50 simultaneous connections still get at most 3 evaluated confirmations', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    const attackers = Array.from({ length: 50 }, (_, i) => ({ A: newDev({ room: inv.room, secret: Buffer.from(wrongCode(inv.code as string)) }, 'a'), tag: 'p' + i }));
    const replies = attackers.map(({ A, tag }) => ({ A, tag, r: E.onMessage(tag, A.start()) }));
    const second = replies.map(({ A, tag, r }) => ({ tag, r: r.flatMap((m) => A.onMessage(m)) }));
    second.forEach(({ tag, r }) => r.forEach((m) => E.onMessage(tag, m)));
    expect(E.evaluatedCount).toBeLessThanOrEqual(MAX_FAILURES);
  });
  // WHY not "busy": connections that never go further cost their sender nothing, and they shut the real device out for a minute at a time
  it('connections that never confirm make room for a new one, oldest first, and cost no guess', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    const answers = Array.from({ length: MAX_CONNECTIONS + 4 }, (_, i) => E.onMessage('c' + i, newDev(inv).start()));
    expect(answers.filter((a) => tOf(a[0]) === 'pake2')).toHaveLength(MAX_CONNECTIONS + 4);
    const honest = newDev(inv);
    pipeRun(E, honest);
    expect(honest.result?.ok).toBe(true);
    expect(E.failureCount).toBe(0);
  });
  it('a full man in the middle with guessed codes: E counts 1 failure, N is left waiting and has revealed nothing', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const N = newDev(inv);
    const ci = encode([LABEL + 'pair', 'code']);
    const sid = sha256(Buffer.from(LABEL + 'pair/sid\0'), inv.room).subarray(0, 16);
    const mitm = new CPace({ prs: Buffer.from('ZZZZZZ'), ci, sid, role: 'responder' });
    pipeRun(E, N, { mangle: (it) => {
      if (it.dir === 'N2E' && tOf(it.bytes) === 'pake1') {
        mitm.finish({ Y: (decode(it.bytes) as { Y: Buffer }).Y, AD: Buffer.alloc(0) });
        attacker(E, inv, wrongCode(inv.code as string), 'mitm-to-E');
        return [{ dir: 'E2N', conn: 'n1', bytes: encode({ t: 'pake2', Y: mitm.Y }) }];
      }
      return [];
    } });
    expect(E.failureCount).toBe(1);
    expect(prompts).toHaveLength(0);
    expect(N.stageName).toBe('await-cE');
    expect(N.sas).toBeUndefined(); // no matching number until the other side proved the code
    expect(N.peerName).toBeUndefined();
  });
  it('a low-order point in pake1 is rejected and counted', () => {
    const { E } = makeSet();
    E.openInvite();
    const out = E.onMessage('c', encode({ t: 'pake1', Y: Buffer.alloc(32) }));
    expect(tOf(out[0])).toBe('rejected');
    expect(E.failureCount).toBe(1);
  });
});

describe('approval, expiry and what leaves E before "yes"', () => {
  it('declining sends no set secret and no roster', () => {
    const { E, state } = makeSet({ approve: false });
    const inv = E.openInvite();
    const N = newDev(inv);
    const log = pipeRun(E, N);
    expect(N.result).toEqual({ ok: false, why: 'declined' });
    const sent = Buffer.concat(log.filter((l) => l.dir === 'E2N').map((l) => l.bytes));
    expect(sent.includes(Buffer.from(state.secrets.get(1) as Uint8Array))).toBe(false);
    expect(E.events).not.toContain('welcome-sent');
  });
  it('a human answering later: nothing sealed under the set secret leaves E until decide(true)', () => {
    const { E, prompts } = makeSet({ approve: undefined });
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N);
    expect(prompts).toHaveLength(1);
    expect(N.result).toBeNull();
    expect(E.events).not.toContain('welcome-sent');
    // the yes here only asks the new device; its person's yes is what releases the welcome
    expect(N.onMessage(E.decide('n1', true)[0])).toEqual([]);
    expect(E.events).not.toContain('welcome-sent');
    const [welcome] = E.onMessage('n1', N.agree(true)[0]);
    expect(N.onMessage(welcome)).toEqual([]);
    expect(N.result?.ok).toBe(true);
    expect(E.decide('n1', true)).toEqual([]); // a second yes does nothing
  });
  it('decide() for an unknown connection or the wrong stage does nothing', () => {
    const { E } = makeSet({ approve: undefined });
    E.openInvite();
    expect(E.decide('nobody', true)).toEqual([]);
  });
  it('the invite expires after 5 minutes', () => {
    let t = 1_000_000;
    const { E } = makeSet({ now: () => t });
    const inv = E.openInvite();
    t += INVITE_LIFETIME_MS + 1;
    const N = newDev(inv);
    pipeRun(E, N);
    expect(N.result).toEqual({ ok: false, why: 'closed' });
  });
  it('a yes that comes after the prompt lifetime is refused', () => {
    let t = 1_000_000;
    const { E } = makeSet({ approve: undefined, now: () => t });
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N);
    t += PROMPT_LIFETIME_MS + 1;
    const out = E.decide('n1', true);
    expect(tOf(out[0])).toBe('closed');
    expect(E.events).not.toContain('welcome-sent');
  });
  it('device names are sanitised before they reach the prompt and the roster', () => {
    const { E, prompts, added } = makeSet();
    const inv = E.openInvite();
    pipeRun(E, newDev(inv, 'Lap‮top\u0007'));
    expect(prompts[0].name).toBe('Laptop');
    expect((added[0] as { body: { name: string } }).body.name).toBe('Laptop');
    expect(prompts[0].fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });
  it('a meeting point shorter than 64 bits is refused', () => {
    const { E } = makeSet();
    expect(() => E.openInvite(Buffer.alloc(MIN_ROOM_BYTES - 1))).toThrowError(MeshCryptoError);
    expect(() => E.openInvite(Buffer.alloc(MIN_ROOM_BYTES))).not.toThrow();
  });
  it('reopening an invite resets the budget and drops old connections', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    attacker(E, inv, wrongCode(inv.code as string), 'x');
    expect(E.failureCount).toBe(1);
    E.openInvite();
    expect(E.failureCount).toBe(0);
  });
});

describe('message size cap', () => {
  it('an oversized message is ignored without parsing and costs nothing', () => {
    const { E } = makeSet();
    E.openInvite();
    expect(E.onMessage('c', Buffer.alloc(MAX_MESSAGE_BYTES + 1))).toEqual([]);
    expect(E.failureCount).toBe(0);
  });
  it('N ignores an oversized message too', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    const N = newDev(inv);
    N.start();
    N.onMessage(Buffer.alloc(MAX_MESSAGE_BYTES + 1));
    expect(N.result).toBeNull();
  });
});

describe('what N refuses even from an authenticated E', () => {
  function pairWith(mutate: (s: ExistingState, id: DeviceIdentity) => void): NewDevice {
    const { E, state, id } = makeSet();
    mutate(state, id);
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N);
    return N;
  }
  it('a set id that does not match the roster genesis', () => {
    expect(pairWith((s) => { s.setId = randomBytes(32); }).result).toEqual({ ok: false, why: 'set id does not match roster' });
  });
  it('a roster E itself is not part of', () => {
    const N = pairWith((s) => { s.roster = [makeGenesisEntry(generateIdentity(), 'Other', 'linux', 1)]; });
    expect(N.result?.ok).toBe(false);
    expect((N.result as { why: string }).why).toBe('bad roster');
  });
  it('a roster whose signatures are tampered', () => {
    // tampered after E has made its offer (E itself refuses to offer from a list that does not verify)
    const { E, state } = makeSet();
    const N = newDev(E.openInvite());
    pipeRun(E, N, { mangle: (i) => { if (tOf(i.bytes) === 'offer') state.roster = [{ ...state.roster[0], at: 777 }]; return [i]; } });
    expect((N.result as { why: string }).why).toBe('bad roster');
  });
});

describe('code format helpers', () => {
  it('the alphabet has exactly 32 distinct symbols and no look-alikes (0, 1, I, O)', () => {
    expect(CODE_ALPHABET.length).toBe(32);
    expect(new Set(CODE_ALPHABET).size).toBe(32);
    for (const ch of '01IO') expect(CODE_ALPHABET.includes(ch)).toBe(false);
  });
  it('generated codes have the configured length and alphabet, and are not all alike', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = generateCode();
      expect(c).toHaveLength(CODE_LENGTH);
      for (const ch of c) expect(CODE_ALPHABET.includes(ch)).toBe(true);
      seen.add(c);
    }
    expect(seen.size).toBeGreaterThan(190);
  });
  it('every symbol is equally likely (mask of a byte over a 32-symbol alphabet has no bias)', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) for (const ch of generateCode(8)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    const expected = (4000 * 8) / 32;
    for (const ch of CODE_ALPHABET) expect(Math.abs((counts.get(ch) ?? 0) - expected)).toBeLessThan(expected * 0.2);
  });
  it('normalizeCode accepts case, spaces and dashes; refuses the rest with invalid-code', () => {
    expect(normalizeCode('k7qd-4m')).toBe('K7QD4M');
    expect(normalizeCode(' K7Q D4M ')).toBe('K7QD4M');
    for (const bad of ['K7QD4', 'K7QD4MM', 'K7QD40', 'K7QD41', 'K7QDIM', 'K7QDOM', '', 'K7QD4!']) {
      expect(() => normalizeCode(bad), bad).toThrowError(MeshCryptoError);
    }
  });
});

// Regression pin of this implementation (a new function with no external vectors).
const PINNED_SAS = '774914';

describe('the matching number is commit-then-reveal', () => {
  const part = (b: number) => ({ transcript: Buffer.alloc(32, b), nonceN: Buffer.alloc(16, b + 1), nonceE: Buffer.alloc(16, b + 2) });
  it('is at least 6 digits, a fixed length, zero-padded, pinned, and changes with every input', () => {
    expect(SAS_DIGITS).toBeGreaterThanOrEqual(6);
    expect(shortAuthString(part(1))).toMatch(new RegExp(`^\\d{${SAS_DIGITS}}$`));
    expect(shortAuthString(part(1))).toBe(PINNED_SAS);
    const base = part(1);
    for (const changed of [{ ...base, transcript: Buffer.alloc(32, 9) }, { ...base, nonceN: Buffer.alloc(16, 9) }, { ...base, nonceE: Buffer.alloc(16, 9) }]) expect(shortAuthString(changed)).not.toBe(shortAuthString(base));
    expect(() => shortAuthString({ ...base, nonceN: Buffer.alloc(3) })).toThrowError(MeshCryptoError);
  });
  it('an attacker who fixes its values first gets nothing better than 1 in 10^6 per try, however it grinds', () => {
    // The attacker knows the code, so it controls the WHOLE transcript and its own nonce on the leg it
    // runs, and may try 200 different choices. The honest side's nonce is random and unknown when the
    // attacker's choices are fixed (it is only revealed afterwards), so each choice hits a target number
    // with probability 10^-6. 200 choices x 1,000 honest nonces = 200,000 draws: expected hits 0.2.
    const target = shortAuthString(part(77));
    let hits = 0;
    for (let c = 0; c < 200; c++) {
      const transcript = randomBytes(32);
      const nonceE = randomBytes(16);
      for (let h = 0; h < 1000; h++) if (shortAuthString({ transcript, nonceN: randomBytes(16), nonceE }) === target) hits++;
    }
    expect(hits).toBeLessThanOrEqual(4);
  });
  it('a new device that reveals a different nonce than it committed to is dropped before any prompt', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const N = new NewDevice(generateIdentity(), { room: inv.room, secret: inv.secret }, { name: 'Phone', platform: 'android' }, { revealNonce: randomBytes(16) });
    pipeRun(E, N);
    expect(prompts).toHaveLength(0);
    expect(E.events).not.toContain('prompt');
    expect(E.events).not.toContain('welcome-sent');
  });
  it('an existing device that reveals a different nonce than it committed to makes the new device give up', () => {
    const { E, prompts } = makeSet({ revealNonce: randomBytes(16) });
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N);
    expect(N.result).toEqual({ ok: false, why: 'matching number commitment broken' });
    expect(N.sas).toBeUndefined();
    expect(prompts).toHaveLength(0);
  });
  it('a man in the middle that knows the code and runs both legs sees two different numbers; the code allows one confirmed leg, so it gets one try', () => {
    let matches = 0;
    const TRIALS = 150;
    for (let i = 0; i < TRIALS; i++) {
      const real = makeSet();
      const inv = real.E.openInvite();
      // The middle party's fake "existing device" faces the user's new device, using the code it learned.
      const M = generateIdentity();
      const mSas: string[] = [];
      const X = new Existing(M, { setId: setIdFor(M.signKey), secrets: new Map([[1, newSetSecret() as Uint8Array]]), roster: [makeGenesisEntry(M, 'Fake', 'linux', 1)] }, { onAddPrompt: (p) => { mSas.push(p.sas); return true; }, newCode: () => inv.code as string });
      X.openInvite(inv.room);
      const N = newDev(inv);
      const Y = newDev(inv, 'mitm');
      pipeRun(real.E, Y); // leg 2 first: the real device's number is now fixed
      pipeRun(X, N);
      if (N.result?.ok && real.prompts.length === 1 && N.result.sas === real.prompts[0].sas) matches++;
      if (i === 0) {
        // One try: the real code is spent by the first confirmed connection, so further legs are refused.
        for (let k = 0; k < 20; k++) {
          const again = newDev(inv, 'mitm' + k);
          pipeRun(real.E, again);
          expect(again.result).toEqual({ ok: false, why: 'closed' });
        }
        expect(real.prompts).toHaveLength(1);
      }
    }
    expect(matches).toBeLessThanOrEqual(1); // expected 150 x 10^-6; any real grinding would show up as many
  }, 300_000); // WHY 300_000: ~9 s alone (3,000 signatures), but it overran 60 s at load 50 on 32 threads (2026-11-25); only a hang should reach it
});

describe('every failed attempt costs a try, whoever caused it', () => {
  const pake1 = (inv: Invite, tag: string, E: Existing): void => {
    const A = newDev(inv, 'x');
    E.onMessage(tag, A.start());
  };
  it('garbage on a connection that has done pake1 but not confirmed costs one try; three burn the code', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    for (let i = 0; i < MAX_FAILURES; i++) {
      pake1(inv, 'g' + i, E);
      expect(E.failureCount).toBe(i);
      E.onMessage('g' + i, randomBytes(30));
      expect(E.failureCount).toBe(i + 1);
    }
    expect(E.isBurned).toBe(true);
  });
  it('a confirmation of the wrong shape costs one try and is not evaluated', () => {
    const { E } = makeSet();
    const inv = E.openInvite();
    pake1(inv, 'c', E);
    E.onMessage('c', encode({ t: 'cN', mac: randomBytes(5) }));
    expect(E.failureCount).toBe(1);
    expect(E.evaluatedCount).toBe(0);
  });
  it('a malformed pake1 costs one try; an oversized or unknown-connection message still costs nothing', () => {
    const { E } = makeSet();
    E.openInvite();
    E.onMessage('c', encode({ t: 'pake1', Y: randomBytes(5) }));
    expect(E.failureCount).toBe(1);
    E.onMessage('c', encode({ t: 'pake1', Y: 'not bytes' }));
    expect(E.failureCount).toBe(2);
    E.onMessage('nobody', randomBytes(30));
    E.onMessage('nobody', encode({ t: 'cN', mac: randomBytes(32) }));
    expect(E.failureCount).toBe(2);
  });
});

describe('what a new device may say about itself', () => {
  it('a long or booby-trapped name and platform are cleaned by the sender and again by the receiver', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const N = new NewDevice(generateIdentity(), { room: inv.room, secret: inv.secret }, { name: 'x'.repeat(500) + '‮', platform: '‮linux\n' });
    pipeRun(E, N);
    expect(N.result?.ok).toBe(true);
    expect(prompts[0].name).toBe('x'.repeat(40));
    expect(prompts[0].platform).toBe('linux');
  });
  it('a weak (all-zero) agreement key in hello is refused with no prompt and no exception from onMessage', () => {
    const { E, prompts } = makeSet();
    const inv = E.openInvite();
    const real = generateIdentity();
    const weak = { signSeed: real.signSeed, signKey: real.signKey, agreeSecret: real.agreeSecret, agreeKey: Buffer.alloc(32), deviceId: real.deviceId } as unknown as DeviceIdentity;
    const N = new NewDevice(weak, { room: inv.room, secret: inv.secret }, { name: 'p', platform: 'x' });
    expect(() => pipeRun(E, N)).not.toThrow();
    expect(prompts).toHaveLength(0);
    expect(E.events).not.toContain('welcome-sent');
  });
});

describe('a long roster pairs (3,000 entries)', () => {
  it('E cites only the current heads, so the new entry stays small and the new device verifies the whole log', () => {
    const { E, state, id } = makeSet();
    // WHY thirteen signers: one device may sign at most MAX_ENTRIES_PER_DEVICE entries and admit at most 4 devices (review finding 4, third review).
    const others = Array.from({ length: 12 }, () => generateIdentity());
    const last = new Map<string, SignedEntry>([[id.deviceId.toString('hex'), state.roster[0]]]);
    for (const [oi, o] of others.entries()) {
      const by = oi < 3 ? id : others[Math.floor((oi - 3) / 4)]; // E keeps one admission free for the pairing below
      const a = makeAddEntry(by, { name: 'o', platform: 'linux', signKey: o.signKey, agreeKey: o.agreeKey }, seenForNextEntry(state.roster, by.deviceId), state.roster.length + 1);
      state.roster.push(a);
      last.set(o.deviceId.toString('hex'), a);
    }
    const all = [id, ...others];
    while (state.roster.length < 3000) {
      const d = all[state.roster.length % 13];
      const mine = last.get(d.deviceId.toString('hex'))!;
      const head = state.roster[state.roster.length - 1];
      const e = makeRenameEntry(d, 'n' + state.roster.length, mine.id.equals(head.id) ? [head.id] : [mine.id, head.id], state.roster.length + 1);
      state.roster.push(e);
      last.set(d.deviceId.toString('hex'), e);
    }
    const inv = E.openInvite();
    const N = newDev(inv);
    pipeRun(E, N);
    expect(N.result?.ok).toBe(true);
    if (!N.result?.ok) return;
    expect(N.result.roster).toHaveLength(3001);
    const add = N.result.roster[3000];
    expect(add.seen.length).toBeLessThanOrEqual(MAX_SEEN);
    expect(verifyRosterLog(N.result.roster).devices.size).toBe(14);
  }, 300_000); // WHY 300_000: ~9 s alone (3,000 signatures), but it overran 60 s at load 50 on 32 threads (2026-11-25); only a hang should reach it
});

describe('a name shown beside the matching number', () => {
  it('cannot carry a number of that length, in any script or spacing', () => {
    const six = '1234567890'.slice(0, SAS_DIGITS);
    for (const n of [six, six.split('').join(' '), `${six.slice(0, 3)}-${six.slice(3)}`, '４８２９１３', '٤٨٢٩١٣', '④⑧②⑨①③', '4.8·2_9/1 3']) expect(nameBesideNumber(`Desktop ${n}`)).toBe('Desktop');
    expect(nameBesideNumber(six)).toBe('Unnamed device');
  });
  it('leaves ordinary names alone', () => {
    for (const n of ['Desktop', 'iPhone 15 Pro', 'Pixel 9 (2025)', 'DESKTOP-4F8K2Q1', 'Room 12345']) expect(nameBesideNumber(n)).toBe(n);
  });
});
