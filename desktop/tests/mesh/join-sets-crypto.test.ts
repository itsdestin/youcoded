// The pairing exchange when the joining device already has a set (design 2.4 "Both devices ask this", threat model P-7): both people must say yes before anything is
// added or sent, a join that cannot work is refused by name before any person is asked, and what one side agreed to is what the other side delivers.
// Pure crypto level (no files, no relay): a hostile in-memory pipe, like crypto/pairing.test.ts.
import { describe, expect, it } from 'vitest';
import { decode } from '../../src/main/mesh/crypto/cbor';
import { Existing, NewDevice, type AddPromptInfo, type ExistingOptions, type ExistingState, type MergeDeclaration } from '../../src/main/mesh/crypto/pairing';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { MAX_ENTRIES_PER_DEVICE, MAX_KNOWN_KEYS, encodeEntry, makeAddEntry, makeGenesisEntry, makeRemoveEntry, seenForNextEntry, verifyRosterLog, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { encodeStatement, parseStatement, signStatement } from '../../src/main/mesh/crypto/generation';
import { toHex } from '../../src/main/mesh/crypto/bytes';
import { JoinRefused, carryOver, legacySetIds, makeMovedEntry, movedBody, readNote } from '../../src/main/mesh/join-sets';

interface Set { ids: DeviceIdentity[]; log: SignedEntry[]; setId: Buffer; secret: Buffer }
/** A set of `n` devices: the first creates it, every device may admit at most 4 (the roster's own limit), so later ones are admitted by earlier ones. */
function makeSet(n: number, names = 'Dev'): Set {
  const ids = Array.from({ length: n }, () => generateIdentity());
  const log: SignedEntry[] = [makeGenesisEntry(ids[0], `${names}0`, 'linux', 1)];
  const count = new Map<number, number>();
  for (let i = 1; i < n; i++) {
    let by = 0;
    while ((count.get(by) ?? 0) >= 4) by++;
    count.set(by, (count.get(by) ?? 0) + 1);
    log.push(makeAddEntry(ids[by], { name: `${names}${i}`, platform: 'linux', signKey: ids[i].signKey, agreeKey: ids[i].agreeKey }, seenForNextEntry(log, ids[by].deviceId), 2 + i));
  }
  return { ids, log, setId: setIdFor(ids[0].signKey), secret: newSetSecret() };
}

interface Run { sent: Buffer[]; agreeMsg: Buffer | null; E: Existing; N: NewDevice; prompts: AddPromptInfo[]; added: SignedEntry[]; eventsOf: () => readonly string[]; pipe: (decideHost?: boolean | null, joinYes?: boolean | null, mangle?: (t: string, b: Buffer) => Buffer | null) => void; njoin: DeviceIdentity }
function setup(host: Set, join: Set, o: { host?: number; joiner?: number; hostOpts?: Partial<ExistingOptions>; counts?: MergeDeclaration['counts'] } = {}): Run {
  const state: ExistingState = { setId: host.setId, secrets: new Map([[1, host.secret]]), roster: [...host.log] };
  const prompts: AddPromptInfo[] = []; const added: SignedEntry[] = [];
  const E = new Existing(host.ids[o.host ?? 0], state, { onAddPrompt: (i) => { prompts.push(i); return undefined; }, onAdded: (e) => added.push(e), hostCounts: () => ({ chats: 630, projects: 9 }), ...o.hostOpts });
  const inv = E.openInvite();
  const njoin = join.ids[o.joiner ?? 0];
  const N = new NewDevice(njoin, { room: inv.room, secret: inv.secret }, { name: 'Joiner', platform: 'android' }, undefined, { roster: join.log, counts: o.counts ?? { chats: 212, projects: 4 } });
  const eventsOf = (): readonly string[] => E.events;
  const pipe = (decideHost: boolean | null = true, joinYes: boolean | null = true, mangle?: (t: string, b: Buffer) => Buffer | null): void => {
    const tOf = (b: Uint8Array): string => String((decode(b) as { t: string }).t);
    const toN = (bs: Buffer[]): Buffer[] => bs.flatMap((b) => { const m = mangle ? mangle(tOf(b), b) : b; return m ? N.onMessage(m) : []; });
    let toE: Buffer[] = [N.start()];
    run.sent.push(toE[0]);
    for (let i = 0; i < 40; i++) {
      const toNow: Buffer[] = [];
      for (const m of toE) toNow.push(...E.onMessage('c', m));
      toE = toN(toNow);
      run.sent.push(...toE);
      if (decideHost !== null && prompts.length > 0 && !toE.length && !E.events.includes('offer-sent') && !E.events.includes('welcome-sent') && !E.events.includes('declined-sent')) {
        toE.push(...toN(E.decide('c', decideHost)));
        if (!decideHost) return;
      }
      if (N.offer && joinYes !== null) { const a = N.agree(joinYes); joinYes = null; if (a[0]) run.agreeMsg = a[0]; toE.push(...a); }
      if (!toE.length && !toNow.length) break;
    }
  };
  const run: Run = { sent: [], agreeMsg: null, E, N, prompts, added, eventsOf, pipe, njoin };
  return run;
}

describe('two people must both say yes', () => {
  it('the host\'s person is told which of their devices this join removes (the joining set removed them)', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(1, 'Y');
    Y.log.push(makeAddEntry(Y.ids[0], { name: 'X1', platform: 'linux', signKey: X.ids[1].signKey, agreeKey: X.ids[1].agreeKey }, seenForNextEntry(Y.log, Y.ids[0].deviceId), 20));
    Y.log.push(makeRemoveEntry(Y.ids[0], X.ids[1].deviceId, seenForNextEntry(Y.log, Y.ids[0].deviceId), 21));
    const r = setup(X, Y);
    r.pipe();
    expect(r.prompts[0].joining!.willRemove.map((d) => d.name)).toEqual(['X1']);
  });


  it('yes and yes: the host admits the joiner and the welcome arrives; the prompt listed the joining set\'s devices and counts, the offer listed the host\'s', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(3, 'Y');
    const r = setup(X, Y);
    r.pipe();
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0].joining!.devices.map((d) => d.name).sort()).toEqual(['Y0', 'Y1', 'Y2']);
    expect(r.prompts[0].joining!.counts).toEqual({ chats: 212, projects: 4 });
    expect(r.N.result && r.N.result.ok).toBe(true);
    expect(r.added).toHaveLength(1);
    const ok = r.N.result as Extract<typeof r.N.result, { ok: true }>;
    expect(verifyRosterLog(ok.roster).active().length).toBe(3); // X's two plus the joiner (which adds its own set's devices afterwards)
  });

  it('the host says no: the joiner is never offered anything, nothing is added', () => {
    const r = setup(makeSet(1, 'X'), makeSet(2, 'Y'));
    r.pipe(false);
    expect(r.N.offer).toBeUndefined();
    expect(r.added).toHaveLength(0);
    expect(r.N.result && !r.N.result.ok).toBe(true);
  });

  it('the host says yes and the JOINER says no: nothing is added, no welcome (so no secret) ever leaves the host', () => {
    const r = setup(makeSet(1, 'X'), makeSet(2, 'Y'));
    r.pipe(true, false);
    expect(r.eventsOf()).toContain('offer-sent');
    expect(r.eventsOf()).toContain('joiner-declined');
    expect(r.eventsOf()).not.toContain('welcome-sent');
    expect(r.added).toHaveLength(0);
    expect(r.N.result && !r.N.result.ok).toBe(true);
  });

  it('a joiner that answers yes before the host did gets nothing: the host builds no welcome without its own yes', () => {
    const r = setup(makeSet(1, 'X'), makeSet(1, 'Y'));
    r.pipe(null, true); // the host never decides
    expect(r.prompts).toHaveLength(1);
    expect(r.N.agree(true)).toEqual([]); // not offered yet: nothing to agree to
    expect(r.eventsOf()).not.toContain('welcome-sent');
    expect(r.added).toHaveLength(0);
  });

  it('the joiner\'s yes cannot be forged by the pipe: a copy of an agree from another session is ignored', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(1, 'Y');
    const first = setup(X, Y);
    first.pipe();
    expect(first.agreeMsg).not.toBeNull();
    const second = setup(X, Y);
    // the second session reaches the offer; the pipe slips in the FIRST session's agree (sealed under that session's keys)
    second.pipe(true, null);
    expect(second.N.offer).toBeDefined();
    second.E.onMessage('c', first.agreeMsg as Buffer);
    expect(second.eventsOf()).not.toContain('welcome-sent');
    expect(second.added).toHaveLength(0);
  });
});

describe('replaying an old join', () => {
  it('every message of a finished join, sent again at a new invitation of the same host, adds nobody and raises no prompt', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(2, 'Y');
    const first = setup(X, Y);
    first.pipe();
    expect(first.added).toHaveLength(1);
    const again = setup(X, Y); // a new invitation (new code, new room) of the same host and the same two sets
    for (const m of first.sent) again.E.onMessage('c', m);
    expect(again.prompts).toHaveLength(0);
    expect(again.added).toHaveLength(0);
    expect(again.eventsOf()).not.toContain('welcome-sent');
  });
});

describe('a join that cannot work is refused by name before anyone is asked', () => {
  it('too many devices: 14 + 3 would be 17', () => {
    const r = setup(makeSet(14, 'X'), makeSet(3, 'Y'));
    r.pipe();
    expect(r.prompts).toHaveLength(0);
    expect(r.eventsOf()).toContain('refused:too-many-devices');
    expect(r.N.refusal).toEqual({ why: 'too-many-devices', have: 14, joining: 3 });
    expect(r.added).toHaveLength(0);
  });
  it('exactly 16 is allowed: 13 + 3', () => {
    const r = setup(makeSet(13, 'X'), makeSet(3, 'Y'), { host: 12 }); // (the host is a device that has admitted nobody yet)
    r.pipe();
    expect(r.prompts).toHaveLength(1);
    expect(r.N.result && r.N.result.ok).toBe(true);
  });
  it('a set of six joins: every other device comes along (one device may add as many as the set holds)', () => {
    const r = setup(makeSet(1, 'X'), makeSet(6, 'Y'));
    r.pipe();
    expect(r.N.refusal).toBeFalsy();
    expect(r.N.result && r.N.result.ok).toBe(true);
  });
  it('a device both sets list, or one this set removed, is no reason to refuse (a removed one simply stays removed)', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(2, 'Y');
    X.log.push(makeAddEntry(X.ids[0], { name: 'Y1', platform: 'linux', signKey: Y.ids[1].signKey, agreeKey: Y.ids[1].agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 50));
    X.log.push(makeRemoveEntry(X.ids[0], Y.ids[1].deviceId, seenForNextEntry(X.log, X.ids[0].deviceId), 51));
    const r = setup(X, Y);
    r.pipe();
    expect(r.N.result && r.N.result.ok).toBe(true);
  });

  it('a joiner this set has removed is refused', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(1, 'Y');
    const j = Y.ids[0];
    X.log.push(makeAddEntry(X.ids[0], { name: 'Old', platform: 'linux', signKey: j.signKey, agreeKey: j.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 50));
    X.log.push(makeRemoveEntry(X.ids[0], j.deviceId, seenForNextEntry(X.log, X.ids[0].deviceId), 51));
    const r = setup(X, Y);
    r.pipe();
    expect(r.N.refusal?.why).toBe('removed-device');
    expect(r.added).toHaveLength(0);
  });
  it('the same set cannot be joined to itself', () => {
    const X = makeSet(2, 'X');
    const r = setup(X, { ...X }, { joiner: 1 });
    r.pipe();
    expect(r.N.refusal?.why).toBe('same-set');
  });
  it('a roster the joiner sends that does not verify, or does not list the joiner, is refused', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(2, 'Y'); const other = makeSet(1, 'Z');
    const r = setup(X, Y, { joiner: 1 });
    r.pipe();
    expect(r.prompts).toHaveLength(1); // a genuine member of its set: fine
    const r2 = setup(X, { ...other, log: Y.log }); // the roster is Y's, the device is Z's
    r2.pipe();
    expect(r2.N.refusal?.why).toBe('not-in-own-set');
  });
});

describe('the limit on devices a set can ever know, removed ones included', () => {
  /** A set of one that has had `old` further devices and removed them all. */
  function worn(old: number): Set {
    const X = makeSet(1, 'X');
    for (let i = 0; i < old; i++) {
      const d = generateIdentity();
      X.log.push(makeAddEntry(X.ids[0], { name: `Old${i}`, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 100 + i * 2));
      X.log.push(makeRemoveEntry(X.ids[0], d.deviceId, seenForNextEntry(X.log, X.ids[0].deviceId), 101 + i * 2));
    }
    return X;
  }
  function newDevice(X: Set): { events: readonly string[]; prompts: AddPromptInfo[]; why: string | undefined } {
    const prompts: AddPromptInfo[] = [];
    const E = new Existing(X.ids[0], { setId: X.setId, secrets: new Map([[1, X.secret]]), roster: [...X.log] }, { onAddPrompt: (i) => { prompts.push(i); return undefined; } });
    const inv = E.openInvite();
    const N = new NewDevice(generateIdentity(), { room: inv.room, secret: inv.secret }, { name: 'New', platform: 'linux' });
    let toE = [N.start()];
    for (let i = 0; i < 20 && toE.length; i++) toE = toE.flatMap((m) => E.onMessage('c', m)).flatMap((m) => N.onMessage(m));
    return { events: E.events, prompts, why: N.refusal?.why };
  }
  it('the last place is still given: one person adding and removing every other device stays well inside what one device may write, and a secret can list them all', () => {
    const X = worn(MAX_KNOWN_KEYS - 2);
    const v = verifyRosterLog(X.log);
    expect(v.knownDeviceIds()).toHaveLength(MAX_KNOWN_KEYS - 1);
    expect(X.log.length).toBeLessThanOrEqual(MAX_ENTRIES_PER_DEVICE);
    const stmt = signStatement(X.ids[0], { set: X.setId, removed: [...v.removed].sort().map((h) => Buffer.from(h, 'hex')), members: [X.ids[0].deviceId], secret: newSetSecret() });
    expect(parseStatement(encodeStatement(stmt)).removed).toHaveLength(MAX_KNOWN_KEYS - 2);
    expect(newDevice(X).prompts).toHaveLength(1);
  }, 60_000);
  it('one past it is refused by name before anyone is asked, and both sides are told it is that limit', () => {
    const r = newDevice(worn(MAX_KNOWN_KEYS - 1));
    expect(r.events.filter((e) => e.startsWith('refused:'))).toEqual(['refused:too-many-keys']);
    expect(r.prompts).toEqual([]);
    expect(r.why).toBe('too-many-keys');
  }, 60_000);
});

describe('what one person agreed to is what is delivered', () => {
  it('a host whose welcome holds other devices than its offer listed (a third set spliced in) is refused by the joiner, which stores nothing', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(1, 'Y'); const Z = makeSet(2, 'Z');
    const lie = verifyRosterLog(Z.log).active().map((d) => ({ id: toHex(d.deviceId), name: d.name, platform: d.platform, fingerprint: 'deadbeef' }));
    const r = setup(X, Y, { hostOpts: { testHooks: { lieInOffer: lie } } });
    r.pipe();
    expect(r.N.result && !r.N.result.ok && r.N.result.why).toBe('welcome does not match offer');
  });
  it('a byte changed anywhere in the welcome in transit: the joiner never completes', () => {
    const r = setup(makeSet(1, 'X'), makeSet(1, 'Y'));
    r.pipe(true, true, (t, b) => { if (t !== 'welcome') return b; const c = Buffer.from(b); c[c.length - 3] ^= 1; return c; });
    expect(r.N.result === null || !r.N.result.ok).toBe(true);
  });
});


// ---------------------------------------------------------------- what one set writes into the other, and the note
/** X with the joiner (Y's first device) already admitted by X's first device: what the welcome carries. */
function welcomed(X: Set, J: DeviceIdentity): SignedEntry[] {
  return [...X.log, makeAddEntry(X.ids[0], { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 100)];
}
const remove = (s: Set, by: number, target: number): void => { s.log.push(makeRemoveEntry(s.ids[by], s.ids[target].deviceId, seenForNextEntry(s.log, s.ids[by].deviceId), 60)); };
const activeNames = (log: SignedEntry[]): string[] => verifyRosterLog(log).active().map((d) => d.name).sort();
function noteFrom(Y: Set, X: Set, o: { by?: number } = {}): { entry: SignedEntry; roster: SignedEntry[] } {
  const me = Y.ids[o.by ?? 0];
  const c = carryOver({ me, old: Y.log, into: welcomed(X, me), now: 200 });
  const devices = verifyRosterLog(Y.log).active().filter((d) => !d.deviceId.equals(me.deviceId));
  const body = movedBody({ me, to: X.setId, roster: c.roster, devices, secrets: new Map([[1, X.secret]]), stmts: new Map() });
  return { entry: makeMovedEntry(me, body, seenForNextEntry(Y.log, me.deviceId), 201), roster: c.roster };
}
const readBy = (Y: Set, i: number, entry: SignedEntry): ReturnType<typeof readNote> => readNote({ entry, me: Y.ids[i], v: verifyRosterLog([...Y.log, entry]) });

describe('what the joining device writes into the other set', () => {
  it('every device of its set, every removal it knows of, and one merge naming its set; only what the relay knows of is for the relay', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(4, 'Y');
    remove(Y, 0, 3);
    const c = carryOver({ me: Y.ids[0], old: Y.log, into: welcomed(X, Y.ids[0]), now: 200 });
    expect(activeNames(c.roster)).toEqual(['J', 'X0', 'X1', 'Y1', 'Y2']);
    const v = verifyRosterLog(c.roster);
    expect(v.removed.has(toHex(Y.ids[3].deviceId))).toBe(true);
    expect(legacySetIds(c.roster, v)).toEqual([Y.setId]);
    expect(c.added.map((d) => d.name).sort()).toEqual(['Y1', 'Y2']);
    expect(c.tellRelay).toHaveLength(2); // the two adds; never anything about the device the surviving set had not heard of
    // writing it again (a follower of the same note) changes nothing
    const again = carryOver({ me: Y.ids[1], old: Y.log, into: c.roster, now: 300 });
    expect(again.roster).toHaveLength(c.roster.length);
  });

  it('a device one side removed does not come back through the other: listed there it is removed, and removed there it is not added', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(3, 'Y');
    const asX = (i: number, name: string): void => { X.log.push(makeAddEntry(X.ids[0], { name, platform: 'linux', signKey: Y.ids[i].signKey, agreeKey: Y.ids[i].agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 50)); };
    asX(1, 'Y1'); asX(2, 'Y2');
    X.log.push(makeRemoveEntry(X.ids[0], Y.ids[2].deviceId, seenForNextEntry(X.log, X.ids[0].deviceId), 51));
    remove(Y, 0, 1);
    const c = carryOver({ me: Y.ids[0], old: Y.log, into: welcomed(X, Y.ids[0]), now: 200 });
    expect(activeNames(c.roster)).toEqual(['J', 'X0']);
    expect(c.added).toHaveLength(0);
    expect(c.tellRelay).toHaveLength(1); // the removal of Y1, which the relay of the surviving set knows
  });

  it('more than 16 devices is refused by name, and the same set cannot be moved into itself', () => {
    const X = makeSet(10, 'X'); const Y = makeSet(8, 'Y');
    expect(() => carryOver({ me: Y.ids[0], old: Y.log, into: welcomed(X, Y.ids[0]), now: 200 })).toThrow(JoinRefused);
    expect(() => carryOver({ me: X.ids[0], old: X.log, into: X.log, now: 200 })).toThrow(/same-set/);
  });
});

describe('a device reads a note', () => {
  it('follows with the secrets sealed to it; another device\'s are not readable to it', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(3, 'Y');
    const { entry } = noteFrom(Y, X);
    const got = readBy(Y, 1, entry);
    expect(got && got !== 'missed' && got.secrets.get(1)!.equals(X.secret)).toBe(true);
    expect(encodeEntry(entry).includes(X.secret)).toBe(false);
    expect(readNote({ entry, me: generateIdentity(), v: verifyRosterLog([...Y.log, entry]) })).toBeNull();
  });
  it('a device the note was not written for is told apart from a bad note', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(2, 'Y');
    const { entry } = noteFrom(Y, X);
    const late = generateIdentity();
    Y.log.push(makeAddEntry(Y.ids[0], { name: 'late', platform: 'linux', signKey: late.signKey, agreeKey: late.agreeKey }, seenForNextEntry(Y.log, Y.ids[0].deviceId), 250));
    expect(readNote({ entry, me: late, v: verifyRosterLog([...Y.log, entry]) })).toBe('missed');
  });
  it('a note whose writer has been removed here, or read by a device removed here, moves nobody', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(3, 'Y');
    const { entry } = noteFrom(Y, X);
    Y.log.push(entry);
    remove(Y, 1, 0);
    expect(readNote({ entry, me: Y.ids[1], v: verifyRosterLog(Y.log) })).toBeNull();
    const Z = makeSet(3, 'Z');
    const n = noteFrom(Z, X);
    Z.log.push(n.entry);
    remove(Z, 1, 2);
    expect(readNote({ entry: n.entry, me: Z.ids[2], v: verifyRosterLog(Z.log) })).toBeNull();
  });
  it('a list that does not hold the writer\'s merge of this set moves nobody', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(2, 'Y');
    const me = Y.ids[0];
    const plain = welcomed(X, me); // no merge entry
    const body = movedBody({ me, to: X.setId, roster: plain, devices: [verifyRosterLog(Y.log).devices.get(toHex(Y.ids[1].deviceId))!], secrets: new Map([[1, X.secret]]), stmts: new Map() });
    expect(readBy(Y, 1, makeMovedEntry(me, body, seenForNextEntry(Y.log, me.deviceId), 201))).toBeNull();
  });
});

describe('the absorbed set ids', () => {
  it('a merge entry stays effective when its signer is removed afterwards', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(1, 'Y');
    const c = carryOver({ me: Y.ids[0], old: Y.log, into: welcomed(X, Y.ids[0]), now: 200 });
    const log = [...c.roster, makeRemoveEntry(X.ids[0], Y.ids[0].deviceId, seenForNextEntry(c.roster, X.ids[0].deviceId), 300)];
    expect(legacySetIds(log, verifyRosterLog(log))).toEqual([Y.setId]);
  });
});
