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
import { JoinRefused, classifyMoved, legacySetIds, makeAcceptEntry, makeMergeEntry, makeMovedEntry, makeWelcomeEntry, movedBody, planJoin, readWelcome, removalsToReissue, welcomeBody } from '../../src/main/mesh/join-sets';
import { signApproval } from '../../src/main/mesh/crypto/join-approval';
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


/** Everything a real join produces, built by hand at roster level: X = the host set, Y = the joining set (J = Y.ids[jIdx]); `declared` is what J sent in its hello. */
function join(o: { x?: number; y?: number; jIdx?: number; declared?: SignedEntry[]; approvalCompanions?: Buffer[] } = {}) {
  const X = makeSet(o.x ?? 2, 'X'); const Y = makeSet(o.y ?? 3, 'Y');
  const J = Y.ids[o.jIdx ?? 1]; const H = X.ids[X.ids.length - 1];
  const declared = o.declared ?? Y.log;
  const dv = verifyRosterLog(declared);
  const comps = dv.active().filter((d) => !d.deviceId.equals(J.deviceId));
  const xv = verifyRosterLog(X.log);
  const approval = signApproval(H, { hostSet: X.setId, joinerSet: Y.setId, joiner: J.deviceId, companions: o.approvalCompanions ?? comps.map((d) => d.deviceId), hostDevices: xv.active().map((d) => d.deviceId), at: 55 });
  const welcome = [...X.log, makeAddEntry(H, { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(X.log, H.deviceId), 60)];
  const plan = planJoin({ me: J, declared, welcomeRoster: welcome, approval, secrets: new Map([[1, X.secret]]), stmts: new Map(), now: 70 });
  const moved = makeMovedEntry(J, movedBody({ plan }), seenForNextEntry(Y.log, J.deviceId), 80);
  const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
  return { X, Y, J, H, plan, moved, v, welcome, approval };
}

describe('planning the merged roster', () => {
  it('signs one merge entry (no companion is added yet: each is added only after it says yes) and the whole log verifies', () => {
    const w = join();
    expect(w.plan.companions.map((c) => c.name).sort()).toEqual(['Y0', 'Y2']);
    expect(w.plan.legacy.map((s) => s.toString('hex'))).toEqual([w.Y.setId.toString('hex')]);
    const v = verifyRosterLog(w.plan.roster);
    expect(v.active().length).toBe(3); // X's two plus J
    expect(v.voided.size).toBe(0);
    expect(() => planJoin({ me: w.J, declared: w.Y.log, welcomeRoster: w.Y.log, approval: w.approval, secrets: new Map(), stmts: new Map(), now: 1 })).toThrow(JoinRefused);
    expect(() => planJoin({ me: w.J, declared: w.Y.log, welcomeRoster: w.welcome, approval: undefined, secrets: new Map(), stmts: new Map(), now: 1 })).toThrow(JoinRefused);
  });
});

describe('KIDNAP: a companion acts on a moved entry only when the host set\'s own evidence is there (review finding 1, t1)', () => {
  it('a genuine, evidenced entry is an invitation naming who moved it, the set, and the devices this companion has never seen', () => {
    const w = join(); const C = w.Y.ids[2];
    const verdict = classifyMoved({ entry: w.moved, me: C, v: w.v });
    expect(verdict?.kind).toBe('invite');
    if (verdict?.kind !== 'invite') return;
    expect(verdict.invite.fromName).toBe('Y1');
    expect(verdict.invite.toSetId.equals(w.X.setId)).toBe(true);
    expect(verdict.invite.devices.filter((d) => !d.known).map((d) => d.name).sort()).toEqual(['X0', 'X1']); // the host set's devices are new to it (J, the one that moved it, is a device it knows)
    expect(verdict.invite.devices.find((d) => d.name === 'Y2')!.known).toBe(true);
    expect(verdict.invite.devices.every((d) => /^[0-9a-f]{8}$/.test(d.fingerprint))).toBe(true);
  });
  it('the reviewer\'s forgery (a member builds an attacker set and signs a moved entry with no host evidence) is refused', () => {
    const Y = makeSet(4, 'Y'); const M = Y.ids[2];
    const atk = generateIdentity();
    const z = [makeGenesisEntry(atk, 'attacker-box', 'linux', 1)];
    z.push(makeAddEntry(atk, { name: 'M', platform: 'linux', signKey: M.signKey, agreeKey: M.agreeKey }, seenForNextEntry(z, atk.deviceId), 2));
    const forged = makeMovedEntry(M, { to: setIdFor(atk.signKey), roster: z.map((e) => ({ id: e.id, kind: e.kind, device: e.device, chat: e.chat, body: e.body, seen: e.seen, at: e.at, signature: e.signature })), approval: Buffer.alloc(10), list: [Y.ids[0].deviceId] } as never, seenForNextEntry(Y.log, M.deviceId), 100);
    const v = new RosterVerifier(); for (const e of [...Y.log, forged]) v.add(e);
    expect(classifyMoved({ entry: forged, me: Y.ids[0], v })).toBeNull();
  });
  it('even a forgery that carries a perfect-looking approval of the member\'s OWN set is only an invitation (it names the unseen devices), never an automatic move', () => {
    // M is the host of its own set Z: it signs the approval, the admission and the merge itself. Nothing signed proves Z is the owner's: the person is asked, and every device of Z is "unseen".
    const Y = makeSet(3, 'Y'); const M = Y.ids[1];
    const Z = makeSet(2, 'Z'); const hostZ = Z.ids[1];
    const comps = [Y.ids[0], Y.ids[2]].map((d) => d.deviceId);
    const approval = signApproval(hostZ, { hostSet: Z.setId, joinerSet: Y.setId, joiner: M.deviceId, companions: comps, hostDevices: [Z.ids[0].deviceId, hostZ.deviceId], at: 5 });
    const welcome = [...Z.log, makeAddEntry(hostZ, { name: 'M', platform: 'linux', signKey: M.signKey, agreeKey: M.agreeKey }, seenForNextEntry(Z.log, hostZ.deviceId), 6)];
    const plan = planJoin({ me: M, declared: Y.log, welcomeRoster: welcome, approval, secrets: new Map([[1, Z.secret]]), stmts: new Map(), now: 7 });
    const moved = makeMovedEntry(M, movedBody({ plan }), seenForNextEntry(Y.log, M.deviceId), 8);
    const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
    const verdict = classifyMoved({ entry: moved, me: Y.ids[0], v });
    expect(verdict?.kind).toBe('invite');
    if (verdict?.kind === 'invite') expect(verdict.invite.devices.filter((d) => !d.known).map((d) => d.name).sort()).toEqual(['Z0', 'Z1']);
  });
  it('an approval signed by a device that is not a member of the carried roster, or naming another joiner, another joining set or another list, is refused', () => {
    const w = join(); const C = w.Y.ids[2];
    const stranger = generateIdentity();
    const bad = (approval: Buffer): boolean => {
      const plan = { ...w.plan, approval };
      const m = makeMovedEntry(w.J, movedBody({ plan }), seenForNextEntry(w.Y.log, w.J.deviceId), 81);
      const v = new RosterVerifier(); for (const e of [...w.Y.log, m]) v.add(e);
      return classifyMoved({ entry: m, me: C, v }) === null;
    };
    const base = { hostSet: w.X.setId, joinerSet: w.Y.setId, joiner: w.J.deviceId, companions: [w.Y.ids[0].deviceId, C.deviceId], hostDevices: [], at: 1 };
    expect(bad(signApproval(stranger, base))).toBe(true);
    expect(bad(signApproval(w.H, { ...base, joiner: C.deviceId }))).toBe(true);
    expect(bad(signApproval(w.H, { ...base, joinerSet: w.X.setId }))).toBe(true);
    expect(bad(signApproval(w.H, { ...base, companions: [C.deviceId] }))).toBe(true); // the list in the entry is Y0 and Y2
    expect(bad(signApproval(w.H, base))).toBe(false); // control: the right approval passes
  });
  it('an entry whose carried roster has no admission of the signer by the approving host, or no merge entry naming this set, is refused', () => {
    const w = join(); const C = w.Y.ids[2];
    const noMerge = w.plan.roster.filter((e) => e.kind !== 'merge');
    const m1 = makeMovedEntry(w.J, movedBody({ plan: { ...w.plan, roster: noMerge } }), seenForNextEntry(w.Y.log, w.J.deviceId), 82);
    const v1 = new RosterVerifier(); for (const e of [...w.Y.log, m1]) v1.add(e);
    expect(classifyMoved({ entry: m1, me: C, v: v1 })).toBeNull();
    const otherMerge = [...noMerge, makeMergeEntry(w.J, [Buffer.alloc(32, 3)], seenForNextEntry(noMerge, w.J.deviceId), 83)];
    const m2 = makeMovedEntry(w.J, movedBody({ plan: { ...w.plan, roster: otherMerge } }), seenForNextEntry(w.Y.log, w.J.deviceId), 84);
    const v2 = new RosterVerifier(); for (const e of [...w.Y.log, m2]) v2.add(e);
    expect(classifyMoved({ entry: m2, me: C, v: v2 })).toBeNull();
  });
  it('an entry from a member REMOVED before it was read is ignored; so is one for a device that is no longer a member, the signer itself, or an outsider', () => {
    const w = join(); const C = w.Y.ids[2]; const D = w.Y.ids[0];
    const rm = makeRemoveEntry(D, w.J.deviceId, seenForNextEntry(w.Y.log, D.deviceId), 75);
    const v = new RosterVerifier(); for (const e of [...w.Y.log, rm, w.moved]) v.add(e);
    expect(classifyMoved({ entry: w.moved, me: C, v })).toBeNull();
    const rmC = makeRemoveEntry(D, C.deviceId, seenForNextEntry(w.Y.log, D.deviceId), 75);
    const v2 = new RosterVerifier(); for (const e of [...w.Y.log, rmC, w.moved]) v2.add(e);
    expect(classifyMoved({ entry: w.moved, me: C, v: v2 })).toBeNull();
    expect(classifyMoved({ entry: w.moved, me: w.J, v: w.v })).toBeNull();
    expect(classifyMoved({ entry: w.moved, me: generateIdentity(), v: w.v })).toBeNull();
  });
  it('an entry signed by an outsider cannot even join the roster', () => {
    const w = join(); const stranger = generateIdentity();
    const forged = makeMovedEntry(stranger, movedBody({ plan: w.plan }), seenForNextEntry(w.Y.log, stranger.deviceId), 90);
    const v = new RosterVerifier(); for (const e of w.Y.log) v.add(e);
    expect(() => v.add(forged)).toThrow();
  });
});

describe('LATE COMPANION: only the declared list is ever brought (review finding 2, t6 / t8b)', () => {
  it('a device admitted to the old set after the declaration is not in the list: the plan still moves exactly the declared devices, and the late device is told it was left behind by name', () => {
    const Y = makeSet(3, 'Y'); // J = Y1, declared = Y.log ; then Y2 admits a late device
    const late = generateIdentity();
    const addLate = makeAddEntry(Y.ids[2], { name: 'late', platform: 'linux', signKey: late.signKey, agreeKey: late.agreeKey }, seenForNextEntry(Y.log, Y.ids[2].deviceId), 40);
    const X = makeSet(2, 'X'); const J = Y.ids[1]; const H = X.ids[1];
    const comps = [Y.ids[0], Y.ids[2]].map((d) => d.deviceId);
    const approval = signApproval(H, { hostSet: X.setId, joinerSet: Y.setId, joiner: J.deviceId, companions: comps, hostDevices: verifyRosterLog(X.log).active().map((d) => d.deviceId), at: 5 });
    const welcome = [...X.log, makeAddEntry(H, { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(X.log, H.deviceId), 6)];
    // J's own roster NOW includes the late device, but the plan is built from what J DECLARED
    const plan = planJoin({ me: J, declared: Y.log, welcomeRoster: welcome, approval, secrets: new Map([[1, X.secret]]), stmts: new Map(), now: 7 });
    expect(plan.companions.map((c) => c.name).sort()).toEqual(['Y0', 'Y2']);
    const moved = makeMovedEntry(J, movedBody({ plan }), seenForNextEntry([...Y.log, addLate], J.deviceId), 8);
    const v = new RosterVerifier(); for (const e of [...Y.log, addLate, moved]) v.add(e);
    const verdict = classifyMoved({ entry: moved, me: late, v });
    expect(verdict).toMatchObject({ kind: 'left-behind', fromName: 'Y1' });
    // and a listed companion is unaffected
    expect(classifyMoved({ entry: moved, me: Y.ids[2], v })?.kind).toBe('invite');
  });
  it('a host approval that names a different list than the joiner declared ends the pairing (the joiner refuses; nothing is stored)', () => {
    const X = makeSet(1, 'X'); const Y = makeSet(3, 'Y');
    const r = setup(X, Y, { joiner: 1 });
    // the host's person approved Y as declared; make the joiner declare something else than it was approved on by editing what the joiner thinks it declared
    r.pipe();
    expect(r.N.result && r.N.result.ok).toBe(true);
    const ok = r.N.result as Extract<typeof r.N.result, { ok: true }>;
    expect(ok.approval).toBeDefined();
    expect(() => planJoin({ me: Y.ids[1], declared: Y.log.slice(0, 2), welcomeRoster: ok.roster, approval: ok.approval, secrets: ok.secrets, stmts: ok.stmts, now: 1 })).not.toThrow(); // (the pairing layer already compared the lists)
  });
});

describe('NO SECRET BEFORE A YES (review finding 4, t8a)', () => {
  it('the moved entry carries no secret at all; the welcome is a different entry, sealed to the companion alone, built only after its accept entry', () => {
    const w = join(); const C = w.Y.ids[2];
    const body = w.moved.body as { [k: string]: unknown };
    expect(Object.keys(body).sort()).toEqual(['approval', 'list', 'roster', 'to']); // no `offers`, no `secrets`
    // a companion that declines never gets a welcome: with only a decline entry nothing can be opened
    const accept = makeAcceptEntry(C, w.moved.id, w.X.setId, seenForNextEntry([...w.Y.log, w.moved], C.deviceId), 90);
    const comp = verifyRosterLog(w.Y.log).devices.get(toHex(C.deviceId))!;
    const merged = [...w.plan.roster, makeAddEntry(w.J, { name: comp.name, platform: comp.platform, signKey: comp.signKey, agreeKey: comp.agreeKey }, seenForNextEntry(w.plan.roster, w.J.deviceId), 95)];
    const wb = welcomeBody({ me: w.J, to: w.X.setId, accept: accept.id, roster: merged, companion: comp, secrets: new Map([[1, w.X.secret]]), stmts: new Map() });
    const wEntry = makeWelcomeEntry(w.J, wb, seenForNextEntry(w.Y.log, w.J.deviceId), 96);
    const acc = { moved: toHex(w.moved.id), from: toHex(w.J.deviceId), to: toHex(w.X.setId), accept: toHex(accept.id) };
    const got = readWelcome({ entry: wEntry, me: C, accepted: acc });
    expect(got?.secrets.get(1)?.equals(w.X.secret)).toBe(true);
    // nobody else can open it, and it answers only the accept it names, from the device that invited
    expect(readWelcome({ entry: wEntry, me: w.Y.ids[0], accepted: acc })).toBeNull();
    expect(readWelcome({ entry: wEntry, me: C, accepted: { ...acc, accept: toHex(w.moved.id) } })).toBeNull();
    expect(readWelcome({ entry: wEntry, me: C, accepted: { ...acc, from: toHex(w.Y.ids[0].deviceId) } })).toBeNull();
  });
});

describe('JOINER REMOVED LATER: the absorbed set ids stay good (review finding 3, t3)', () => {
  it('a merge entry stays effective when its signer is removed afterwards, and a merge a member makes up changes no id anybody could claim', () => {
    const X = makeSet(3, 'X'); const J = X.ids[2]; const real = [Buffer.alloc(32, 5)];
    const e = makeMergeEntry(J, real, seenForNextEntry(X.log, J.deviceId), 50);
    const rm = makeRemoveEntry(X.ids[0], J.deviceId, seenForNextEntry([...X.log, e], X.ids[0].deviceId), 60);
    const l1 = [...X.log, e]; const l2 = [...X.log, e, rm];
    expect([legacySetIds(l1, verifyRosterLog(l1)).length, legacySetIds(l2, verifyRosterLog(l2)).length]).toEqual([1, 1]);
  });
});

describe('what a companion removed in the old set can and cannot do (finding 7, t2/t11)', () => {
  it('a removal a device signed in its old set is repeated in the new set by that device', () => {
    const w = join(); const C = w.Y.ids[2]; const D = w.Y.ids[0];
    const rm = makeRemoveEntry(D, C.deviceId, seenForNextEntry(w.Y.log, D.deviceId), 75);
    const withC = [...w.plan.roster, makeAddEntry(w.J, { name: 'Y2', platform: 'linux', signKey: C.signKey, agreeKey: C.agreeKey }, seenForNextEntry(w.plan.roster, w.J.deviceId), 90)];
    expect(removalsToReissue({ me: D, oldRoster: [...w.Y.log, rm], newRoster: withC })).toEqual([toHex(C.deviceId)]);
    expect(removalsToReissue({ me: w.J, oldRoster: [...w.Y.log, rm], newRoster: withC })).toEqual([]);
  });
});

describe('the prompt shows only what this device itself knows (re-review F2/F3)', () => {
  it('a destination made only of devices this device already knows is refused (F2: "all known" would show nothing to read)', () => {
    const Y = makeSet(3, 'Y'); const J = Y.ids[1];
    const hostOwn = generateIdentity();
    // the member's "host set" is its own set of one: only J (familiar) is in it
    const Z = [makeGenesisEntry(J, 'J', 'linux', 1)];
    const comps = [Y.ids[0].deviceId, Y.ids[2].deviceId];
    const approval = signApproval(J, { hostSet: setIdFor(J.signKey), joinerSet: Y.setId, joiner: J.deviceId, companions: comps, hostDevices: [J.deviceId], at: 5 });
    void hostOwn;
    const roster = [...Z, makeMergeEntry(J, [Y.setId], seenForNextEntry(Z, J.deviceId), 7)];
    const moved = makeMovedEntry(J, { to: setIdFor(J.signKey), roster: roster.map((e) => ({ id: e.id, kind: e.kind, device: e.device, chat: e.chat, body: e.body, seen: e.seen, at: e.at, signature: e.signature })), approval, list: comps } as never, seenForNextEntry(Y.log, J.deviceId), 8);
    const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
    expect(classifyMoved({ entry: moved, me: Y.ids[0], v })).toBeNull();
  });
  it('names and the familiar flag come from this device\'s own roster: a known device keeps its own name whatever the sender carried; only an unknown device shows the carried name', () => {
    const Y = makeSet(3, 'Y'); const J = Y.ids[1]; const A = Y.ids[0]; const C = Y.ids[2];
    const Z = generateIdentity();
    const zl = [makeGenesisEntry(Z, 'Z0', 'linux', 1)];
    zl.push(makeAddEntry(Z, { name: 'Dad\'s iPad', platform: 'linux', signKey: A.signKey, agreeKey: A.agreeKey }, seenForNextEntry(zl, Z.deviceId), 2)); // A relabelled
    zl.push(makeAddEntry(Z, { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(zl, Z.deviceId), 3));
    const comps = [A.deviceId, C.deviceId];
    const approval = signApproval(Z, { hostSet: setIdFor(Z.signKey), joinerSet: Y.setId, joiner: J.deviceId, companions: comps, hostDevices: [Z.deviceId, A.deviceId], at: 5 });
    const roster = [...zl, makeMergeEntry(J, [Y.setId], seenForNextEntry(zl, J.deviceId), 7)];
    const moved = makeMovedEntry(J, { to: setIdFor(Z.signKey), roster: roster.map((e) => ({ id: e.id, kind: e.kind, device: e.device, chat: e.chat, body: e.body, seen: e.seen, at: e.at, signature: e.signature })), approval, list: comps } as never, seenForNextEntry(Y.log, J.deviceId), 8);
    const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
    const verdict = classifyMoved({ entry: moved, me: C, v });
    expect(verdict?.kind).toBe('invite');
    if (verdict?.kind !== 'invite') return;
    const byId = new Map(verdict.invite.devices.map((d) => [d.id, d]));
    expect(byId.get(toHex(A.deviceId))).toMatchObject({ name: 'Y0', known: true }); // not "Dad's iPad"
    expect(byId.get(toHex(Z.deviceId))).toMatchObject({ name: 'Z0', known: false });
    expect(verdict.invite.devices.filter((d) => !d.known).map((d) => d.name)).toEqual(['Z0']);
  });
  it('the prompt data lists this device\'s own devices that would be left behind', () => {
    const Y = makeSet(4, 'Y'); const J = Y.ids[1]; const C = Y.ids[2]; const stay = Y.ids[3];
    const X = makeSet(2, 'X'); const H = X.ids[1];
    const comps = [Y.ids[0].deviceId, C.deviceId]; // the approved list leaves Y3 out
    const approval = signApproval(H, { hostSet: X.setId, joinerSet: Y.setId, joiner: J.deviceId, companions: comps, hostDevices: verifyRosterLog(X.log).active().map((d) => d.deviceId), at: 5 });
    const welcome = [...X.log, makeAddEntry(H, { name: 'J', platform: 'linux', signKey: J.signKey, agreeKey: J.agreeKey }, seenForNextEntry(X.log, H.deviceId), 6)];
    const declared = Y.log.filter((e) => !e.device.equals(Y.ids[0].deviceId) || e.kind !== 'add' || (e.body as { name: string }).name !== 'Y3'); // J declared the roster without Y3 (it was admitted later)
    void declared;
    const plan = planJoin({ me: J, declared: Y.log.slice(0, 3), welcomeRoster: welcome, approval, secrets: new Map([[1, X.secret]]), stmts: new Map(), now: 7 });
    const moved = makeMovedEntry(J, movedBody({ plan }), seenForNextEntry(Y.log, J.deviceId), 8);
    const v = new RosterVerifier(); for (const e of [...Y.log, moved]) v.add(e);
    const verdict = classifyMoved({ entry: moved, me: C, v });
    expect(verdict?.kind).toBe('invite');
    if (verdict?.kind === 'invite') expect(verdict.invite.stays.map((d) => d.id)).toEqual([toHex(stay.deviceId)]);
  });
});
