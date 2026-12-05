// The pairing exchange when the joining device already has a set (design 2.4 "Both devices ask this", threat model P-7): both people must say yes before anything is
// added or sent, a join that cannot work is refused by name before any person is asked, and what one side agreed to is what the other side delivers.
// Pure crypto level (no files, no relay): a hostile in-memory pipe, like crypto/pairing.test.ts.
import { describe, expect, it } from 'vitest';
import { decode } from '../../src/main/mesh/crypto/cbor';
import { Existing, NewDevice, type AddPromptInfo, type ExistingOptions, type ExistingState, type MergeDeclaration } from '../../src/main/mesh/crypto/pairing';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, makeRemoveEntry, seenForNextEntry, verifyRosterLog, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { toHex } from '../../src/main/mesh/crypto/bytes';
import { JoinRefused, makeMovedEntry, movedBody, planJoin, readMoved, removalsToReissue } from '../../src/main/mesh/join-sets';
import { RosterVerifier } from '../../src/main/mesh/crypto/roster';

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
  const inv = E.openInvite('code');
  const njoin = join.ids[o.joiner ?? 0];
  const N = new NewDevice(njoin, { room: inv.room, secret: inv.secret }, 'code', { name: 'Joiner', platform: 'android' }, undefined, { roster: join.log, counts: o.counts ?? { chats: 212, projects: 4 } });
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
    expect(verifyRosterLog(ok.roster).active().length).toBe(3); // X's two plus the joiner (its companions come later, signed by itself)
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
  it('more companions than one device may admit (4): refused by name', () => {
    const r = setup(makeSet(1, 'X'), makeSet(6, 'Y'));
    r.pipe();
    expect(r.N.refusal?.why).toBe('too-many-companions');
    expect(r.prompts).toHaveLength(0);
  });
  it('a companion this set already knows (even a removed one) is refused: a removed device cannot come back through someone else\'s set', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(2, 'Y');
    // X added Y1's key at some time and removed it
    const gone = Y.ids[1];
    X.log.push(makeAddEntry(X.ids[0], { name: 'Gone', platform: 'linux', signKey: gone.signKey, agreeKey: gone.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 50));
    X.log.push(makeRemoveEntry(X.ids[0], gone.deviceId, seenForNextEntry(X.log, X.ids[0].deviceId), 51));
    const r = setup(X, Y, { joiner: 0 });
    r.pipe();
    expect(r.N.refusal?.why).toBe('device-known');
    expect(r.prompts).toHaveLength(0);
    expect(r.added).toHaveLength(0);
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

describe('planning the merged roster', () => {
  it('signs one add per companion and one merge entry, and the whole log verifies', () => {
    const X = makeSet(2, 'X'); const Y = makeSet(3, 'Y');
    const me = Y.ids[1];
    const welcome = [...X.log, makeAddEntry(X.ids[0], { name: 'J', platform: 'linux', signKey: me.signKey, agreeKey: me.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 60)];
    const plan = planJoin({ me, oldRoster: Y.log, welcomeRoster: welcome, secrets: new Map([[1, X.secret]]), stmts: new Map(), now: 70 });
    expect(plan.companions.map((c) => c.name).sort()).toEqual(['Y0', 'Y2']);
    expect(plan.legacy.map((s) => s.toString('hex'))).toEqual([Y.setId.toString('hex')]);
    const v = verifyRosterLog(plan.roster);
    expect(v.active().length).toBe(5);
    expect(v.voided.size).toBe(0);
    expect(() => planJoin({ me, oldRoster: Y.log, welcomeRoster: Y.log, secrets: new Map(), stmts: new Map(), now: 1 })).toThrow(JoinRefused);
  });
});

describe('a companion that finds a `moved` entry in its own set (stale members are led only by members they already trusted)', () => {
  /** Y = three devices, J (index 1) joins X; returns what a companion's roster would hold. */
  function world() {
    const X = makeSet(2, 'X'); const Y = makeSet(3, 'Y');
    const J = Y.ids[1];
    const welcome = [...X.log, makeAddEntry(X.ids[0], { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(X.log, X.ids[0].deviceId), 60)];
    const plan = planJoin({ me: J, oldRoster: Y.log, welcomeRoster: welcome, secrets: new Map([[1, X.secret]]), stmts: new Map(), now: 70 });
    const oldActive = verifyRosterLog(Y.log).active();
    const moved = makeMovedEntry(J, movedBody({ me: J, plan, oldActive }), seenForNextEntry(Y.log, J.deviceId), 80);
    const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
    return { X, Y, J, plan, moved, v, C: Y.ids[2], D: Y.ids[0] };
  }
  it('follows a genuine one: the secrets open and the new roster lists the companion', () => {
    const w = world();
    const offer = readMoved({ entry: w.moved, me: w.C, v: w.v });
    expect(offer).not.toBeNull();
    expect(offer!.toSetId.equals(w.X.setId)).toBe(true);
    expect(offer!.secrets.get(1)!.equals(w.X.secret)).toBe(true);
    expect(offer!.devices.map((d) => d.name).sort()).toEqual(['J', 'X0', 'X1', 'Y0', 'Y2']);
  });
  it('an entry signed by an outsider cannot even join the roster (so it can lead nobody anywhere)', () => {
    const w = world(); const stranger = generateIdentity();
    const forged = makeMovedEntry(stranger, movedBody({ me: stranger, plan: w.plan, oldActive: verifyRosterLog(w.Y.log).active() }), seenForNextEntry(w.Y.log, stranger.deviceId), 90);
    const v = new RosterVerifier(); for (const e of w.Y.log) v.add(e);
    expect(() => v.add(forged)).toThrow();
  });
  it('an entry from a member that was REMOVED is ignored (a removed device cannot move anybody)', () => {
    const w = world();
    const rm = makeRemoveEntry(w.D, w.J.deviceId, seenForNextEntry(w.Y.log, w.D.deviceId), 75);
    const v = new RosterVerifier(); for (const e of [...w.Y.log, rm, w.moved]) v.add(e);
    expect(readMoved({ entry: w.moved, me: w.C, v })).toBeNull();
  });
  it('it is not an invitation to a device it was not sealed for, to the signer itself, or to a device that is no longer a member', () => {
    const w = world();
    expect(readMoved({ entry: w.moved, me: generateIdentity(), v: w.v })).toBeNull();
    expect(readMoved({ entry: w.moved, me: w.J, v: w.v })).toBeNull();
    const rmC = makeRemoveEntry(w.D, w.C.deviceId, seenForNextEntry(w.Y.log, w.D.deviceId), 75);
    const v = new RosterVerifier(); for (const e of [...w.Y.log, rmC, w.moved]) v.add(e);
    expect(readMoved({ entry: w.moved, me: w.C, v })).toBeNull();
  });
  it('an entry whose roster does not name the set it says, or names another device\'s keys for this one, is ignored', () => {
    const w = world();
    const Z = makeSet(1, 'Z');
    const badPlan = { ...w.plan, toSetId: Z.setId };
    const m = makeMovedEntry(w.J, movedBody({ me: w.J, plan: badPlan, oldActive: verifyRosterLog(w.Y.log).active() }), seenForNextEntry(w.Y.log, w.J.deviceId), 81);
    const v = new RosterVerifier(); for (const e of [...w.Y.log, m]) v.add(e);
    expect(readMoved({ entry: m, me: w.C, v })).toBeNull();
  });
  it('removals a device signed in its old set are repeated in the new one (only for devices that are members of the new one)', () => {
    const w = world();
    const rm = makeRemoveEntry(w.D, w.C.deviceId, seenForNextEntry(w.Y.log, w.D.deviceId), 75);
    const oldLog = [...w.Y.log, rm];
    expect(removalsToReissue({ me: w.D, oldRoster: oldLog, newRoster: w.plan.roster })).toEqual([toHex(w.C.deviceId)]);
    expect(removalsToReissue({ me: w.J, oldRoster: oldLog, newRoster: w.plan.roster })).toEqual([]);
  });
});
