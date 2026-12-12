// The four problems an independent re-review found in joining two sets (the findings are named in each title), through REAL services over the stand-in relay.
// Roster-level tests for the prompt data (F2/F3) are in join-sets-crypto.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { entryToValue, makeGenesisEntry, seenForNextEntry, verifyRosterLog, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { signApproval } from '../../src/main/mesh/crypto/join-approval';
import { makeMergeEntry, makeMovedEntry } from '../../src/main/mesh/join-sets';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { JoinWorld, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { vi.restoreAllMocks(); await W?.close(); });

const DAY = 24 * 3_600_000;

describe('F2: a destination of only familiar devices is refused (r01 F2)', () => {
  it('B signs a moved for a set that is ONLY B: C and A show no question, say so by count, and a would-be yes cannot move anybody', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n, { moveConsent: 'ask' });
    await W.makeSet('A', 'B', 'C');
    const before = await W.setIdOf('C');
    const B = (await W.get('B').keys.load())!.identity;
    const welcome = [makeGenesisEntry(B, 'B', 'linux', 1)];
    const y = verifyRosterLog(W.get('B').roster.entries);
    const comps = y.active().filter((d) => !d.deviceId.equals(B.deviceId)).map((d) => d.deviceId);
    const to = verifyRosterLog(welcome).setId;
    const approval = signApproval(B, { hostSet: to, joinerSet: y.setId, joiner: B.deviceId, companions: comps, hostDevices: [B.deviceId], at: 5 });
    const roster = [...welcome, makeMergeEntry(B, [y.setId], seenForNextEntry(welcome, B.deviceId), 7)];
    const moved = makeMovedEntry(B, { to, roster: roster.map(entryToValue), approval, list: comps } as never, seenForNextEntry(W.get('B').roster.entries, B.deviceId), Date.now());
    await W.get('B').roster.append(moved);
    await (W.get('B') as unknown as { publishRoster(e: unknown[]): Promise<void> }).publishRoster([moved]);
    await until(() => W.get('C').status().ignoredMoves > 0 && W.get('A').status().ignoredMoves > 0, 'refused by count', 20_000);
    expect(W.get('C').pendingMove()).toBeNull();
    expect(await W.decideMoveSafe('C', true)).toBe(false); // nothing to say yes to
    await sleep(1500); // settle: nothing may move
    expect(await W.setIdOf('C')).toBe(before); expect(await W.setIdOf('A')).toBe(before);
  }, 120_000);
});

describe('F2 (r04 w3): a yes that was saved but never written to the log is asked again', () => {
  it('C is killed after saving its yes and before the entry reached its log; after the restart it is asked again (not skipped as answered), and a yes then gets it welcomed', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n, { moveConsent: 'ask' });
    await W.makeSet('B', 'C'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    const X = await W.setIdOf('A');
    await W.pair('A', 'B', { waitDone: false });
    await until(() => !!W.get('C').pendingMove(), 'C asked', 40_000);
    const orig = RosterStore.prototype.append; let killed = false;
    const cdir = W.devs.get('C')!.dir;
    vi.spyOn(RosterStore.prototype, 'append').mockImplementation(function (this: { file: string }, e: SignedEntry, o?: never) { if (!killed && e.kind === 'moved-accept' && String(this.file).includes(cdir)) { killed = true; return Promise.reject(new Error('injected kill')); } return orig.call(this as never, e, o); } as never);
    await W.get('C').decideMove(true).catch(() => undefined);
    expect(killed).toBe(true);
    vi.restoreAllMocks();
    await W.stop('C'); await W.boot('C', { moveConsent: 'ask' });
    await until(() => !!W.get('C').pendingMove(), 'C is asked again after the restart', 40_000);
    await W.get('C').decideMove(true);
    await until(async () => (await W.setIdOf('C')) === X, 'C welcomed', 60_000);
  }, 200_000);
});

describe('F3: two different pairs crossing at once (t10 b)', () => {
  /** X={A,A2}, Y={B,B2}; A hosts B's join while B2 hosts A2's join; `gapMs` between the two joins starting; everyone says yes to everything. */
  async function cross(gapMs: number, crashHostA: boolean): Promise<void> {
    W = await new JoinWorld().init();
    for (const n of ['A', 'A2', 'B', 'B2']) await W.boot(n, { moveConsent: 'auto' });
    await W.makeSet('A', 'A2'); await W.makeSet('B', 'B2');
    const X = await W.setIdOf('A'); const Y = await W.setIdOf('B');
    const start = async (host: string, joiner: string): Promise<void> => {
      const { code } = await W.get(host).openPairingViaRelay();
      await W.get(joiner).joinWithCode(code);
      await until(() => !!W.get(host).pairingPrompt() || !!W.get(joiner).joinStatus().failed, 'host prompt', 30_000);
      const p = W.get(host).pairingPrompt();
      if (!p) return;
      await W.get(host).hostPairingDecide(p.conn, true).catch(() => undefined);
      await until(() => !!W.get(joiner).joinPrompt() || !!W.get(joiner).joinStatus().failed, 'joiner prompt', 30_000).catch(() => undefined);
      if (W.get(joiner).joinPrompt()) W.get(joiner).joinDecide(true);
    };
    const j1 = start('A', 'B');
    if (gapMs > 0) await sleep(gapMs);
    const j2 = start('B2', 'A2');
    await Promise.allSettled([j1, j2]);
    if (crashHostA) { await sleep(300); await W.stop('A'); await W.boot('A', { moveConsent: 'auto' }); }
    await sleep(12_000);
    const where: Record<string, string> = {};
    for (const n of ['A', 'A2', 'B', 'B2']) { const s = await W.setIdOf(n); where[n] = s === X ? 'X' : s === Y ? 'Y' : s.slice(0, 6); }
    const one = new Set(Object.values(where)).size === 1;
    const intact = where.A === 'X' && where.A2 === 'X' && where.B === 'Y' && where.B2 === 'Y';
    // never swapped: either everyone is in one set, or both original sets are whole (a join refused loudly, retryable)
    expect(one || intact, `final sets ${JSON.stringify(where)}`).toBe(true);
    if (intact) {
      const refused = ['A2', 'B'].filter((n) => (W.get(n).joinStatus().failed ?? '').startsWith('join-refused'));
      expect(refused.length, 'at least one join said so by name').toBeGreaterThan(0);
      // the original rosters still list only their own devices as members who have joined (a joiner whose join was refused shows as "has not joined yet" on the host)
      for (const n of ['A', 'A2']) expect(W.get(n).status().activeDevices.length - W.get(n).status().pendingDevices.length).toBe(2);
    }
  }
  for (const gap of [0, 400, 1200, 2600]) {
    it(`gap ${gap} ms between the two joins: one set, or both original sets whole with a loud refusal`, async () => { await cross(gap, false); }, 240_000);
  }
  it('with the first host killed and restarted right after approving', async () => { await cross(0, true); }, 240_000);
});

describe('r06: the joining device is removed from the old set while a companion waits', () => {
  it('C\'s question is withdrawn and the existing left-in-old-set notice appears; the gateway stops and says why; a later yes changes nothing', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'M']) await W.boot(n, { moveConsent: n === 'C' ? 'ask' : 'auto' });
    await W.makeSet('B', 'C', 'M'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    const X = await W.setIdOf('A'); const Y = await W.setIdOf('C');
    await W.pair('A', 'B', { waitDone: false });
    await until(() => !!W.get('C').pendingMove(), 'C asked', 40_000);
    await until(async () => (await W.setIdOf('B')) === X, 'B in X', 40_000);
    await W.get('M').removeDevice(W.deviceId('B'));
    await until(() => W.get('C').pendingMove() === null && W.get('C').status().leftInOldSet !== null, 'the question is withdrawn and the notice raised', 60_000);
    expect(W.get('C').status().leftInOldSet!.by).toBe('B');
    await until(() => W.get('B').status().gatewayEnded.includes('removed-from-old-set'), 'the gateway stops and says why', 60_000);
    expect(await W.decideMoveSafe('C', true)).toBe(false);
    await sleep(1500); // settle: nothing moves
    expect(await W.setIdOf('C')).toBe(Y);
    expect(W.get('A').status().activeDevices).not.toContain(W.deviceId('C'));
  }, 240_000);
});

describe('the gateway has an end: 400 days (injected clock)', () => {
  it('a companion that never answers: after 400 days the gateway closes (saying so) and the companion shows the left-in-old-set notice', async () => {
    W = await new JoinWorld().init();
    const off = { ms: 0 };
    const now = (): number => Date.now() + off.ms;
    await W.boot('A'); await W.boot('B', { moveConsent: 'auto', now }); await W.boot('C', { moveConsent: 'ask', now });
    await W.makeSet('B', 'C'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    await W.pair('A', 'B', { waitDone: false });
    await until(() => !!W.get('C').pendingMove(), 'C asked', 40_000);
    await until(() => W.get('B').joinStatus().done, 'B finished', 40_000);
    expect(W.get('B').status().gatewayEnded).toEqual([]);
    off.ms = 401 * DAY;
    await until(() => W.get('B').status().gatewayEnded.includes('expired'), 'the gateway ends after 400 days', 60_000);
    await until(() => W.get('C').pendingMove() === null && W.get('C').status().leftInOldSet !== null, 'C is told', 60_000);
  }, 240_000);
});

describe('r07: a kill before the switch was prepared', () => {
  it('the host shows the joiner as "has not joined yet" (pending), not as a joined device, and the join can be done again', async () => {
    W = await new JoinWorld().init();
    let hit = false;
    const crash = (s: string): void => { if (!hit && s === 'feed-base') { hit = true; throw new Error('injected kill'); } };
    await W.boot('A'); await W.makeSet('A');
    await W.boot('B', { joinCrash: crash as never }); await W.boot('C'); await W.makeSet('B', 'C');
    const aSet = await W.setIdOf('A');
    await W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
    await until(() => hit, 'kill', 40_000);
    await W.stop('B'); await W.boot('B', { joinCrash: undefined as never }); await W.ready('B');
    const b = W.deviceId('B');
    expect(W.get('A').status().pendingDevices).toContain(b);
    expect(await W.setIdOf('B')).not.toBe(aSet);
    await W.pair('A', 'B');
    await until(async () => (await W.setIdOf('C')) === aSet, 'the second try goes through', 60_000);
    expect(W.get('A').status().pendingDevices).not.toContain(b);
  }, 200_000);
});
