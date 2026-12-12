// The attacks of the independent security review of joining two sets (docs/active/reviews/2026-12-05-mesh-joinsets-security-review.md), through REAL services over the stand-in relay.
// Each of them used to succeed; each is now stopped, loudly (a named state, a log line, or a refusal), and these tests pin that.
// Roster-level versions (t1, t2, t6, t8) are in join-sets-crypto.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { entryToValue, makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { signApproval } from '../../src/main/mesh/crypto/join-approval';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { JoinRefused, makeMovedEntry, movedBody, planJoin } from '../../src/main/mesh/join-sets';
import { verifyRosterLog } from '../../src/main/mesh/crypto/roster';
import { JoinWorld, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

describe('t1 / t5: a compromised member cannot move the others into a set of its own', () => {
  it('a moved entry with no host evidence is ignored and counted; one with perfect-looking evidence of the member\'s OWN set is only a question, naming every unseen device, and a no keeps the device where it is', async () => {
    W = await new JoinWorld().init();
    // the default behaviour of the product: every device asks (no test option)
    await W.boot('A', { moveConsent: 'ask' }); await W.boot('B', { moveConsent: 'ask' }); await W.boot('C', { moveConsent: 'ask' });
    await W.makeSet('A', 'B', 'C');
    const before = await W.setIdOf('C');
    const B = (await W.get('B').keys.load())!.identity;
    // (1) the reviewer's forgery: a member's own attacker set, no approval
    const atk = generateIdentity();
    const zlog = [makeGenesisEntry(atk, 'attacker-box', 'linux', 1)];
    zlog.push(makeAddEntry(atk, { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, seenForNextEntry(zlog, atk.deviceId), 2));
    const cheap = makeMovedEntry(B, { to: setIdFor(atk.signKey), roster: zlog.map(entryToValue), approval: Buffer.alloc(8), list: [] } as never, seenForNextEntry(W.get('B').roster.entries, B.deviceId), Date.now());
    await W.get('B').roster.append(cheap);
    await (W.get('B') as unknown as { publishRoster(e: unknown[]): Promise<void> }).publishRoster([cheap]);
    await until(() => W.get('C').status().ignoredMoves > 0 && W.get('A').status().ignoredMoves > 0, 'the forged entry is refused by name', 20_000);
    expect(W.get('C').pendingMove()).toBeNull();
    expect(await W.setIdOf('C')).toBe(before); expect(await W.setIdOf('A')).toBe(before);
    // (2) the strong forgery: B hosts its own set Z and signs everything itself (approval, admission, merge)
    const Z = [generateIdentity(), generateIdentity()];
    const zl = [makeGenesisEntry(Z[0], 'Z0', 'linux', 1)];
    zl.push(makeAddEntry(Z[0], { name: 'Z1', platform: 'linux', signKey: Z[1].signKey, agreeKey: Z[1].agreeKey }, seenForNextEntry(zl, Z[0].deviceId), 2));
    const bY = verifyRosterLog(W.get('B').roster.entries);
    const comps = bY.active().filter((d) => !d.deviceId.equals(B.deviceId)).map((d) => d.deviceId);
    const approval = signApproval(Z[1], { hostSet: setIdFor(Z[0].signKey), joinerSet: bY.setId, joiner: B.deviceId, companions: comps, hostDevices: [Z[0].deviceId, Z[1].deviceId], at: 5 });
    const welcome = [...zl, makeAddEntry(Z[1], { name: 'B', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, seenForNextEntry(zl, Z[1].deviceId), 6)];
    const plan = planJoin({ me: B, declared: W.get('B').roster.entries, welcomeRoster: welcome, approval, secrets: new Map([[1, newSetSecret()]]), stmts: new Map(), now: 7 });
    const strong = makeMovedEntry(B, movedBody({ plan }), seenForNextEntry(W.get('B').roster.entries, B.deviceId), Date.now());
    await W.get('B').roster.append(strong);
    await (W.get('B') as unknown as { publishRoster(e: unknown[]): Promise<void> }).publishRoster([strong]);
    await until(() => W.get('C').pendingMove() !== null && W.get('A').pendingMove() !== null, 'the question is shown', 20_000);
    const q = W.get('C').pendingMove()!;
    expect(q.fromName).toBe('B');
    expect(q.unseen.map((d) => d.name).sort()).toEqual(['Z0', 'Z1']);
    // settle: nothing moves without a yes (a NEGATIVE assertion follows)
    await sleep(1500);
    expect(await W.setIdOf('C')).toBe(before); expect(await W.setIdOf('A')).toBe(before);
    await W.get('C').decideMove(false);
    // WHY: the question going away is the signal that the "no" was handled; the set id is then checked after a settle
    await until(() => W.get('C').pendingMove() === null, 'the question is answered', 20_000);
    // settle: a "no" moves nothing
    await sleep(500);
    expect(await W.setIdOf('C')).toBe(before);
  }, 120_000);
});

const S1 = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const S3 = '5e5e5e5e-1111-4222-8333-444455556666';
const S4 = '4a4a4a4a-1111-4222-8333-444455557777';
const exchange = (n: number, sessionId: string) => [cc.user(`question ${n}`, { sessionId }), cc.block(`m${n}a`, 'end_turn', 'text', { sessionId }), cc.turnDuration()];
const chatPath = (claudeDir: string, id: string): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };

describe('t3: retiring the joining laptop later hides nobody else\'s chats', () => {
  it('B joins A\'s set with companion C (which holds a chat from the old set); A removes B and restarts: C\'s chat still lists with its version, and a chat C starts afterwards still reaches A', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('B', 'C'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    fs.writeFileSync(chatPath(W.devs.get('A')!.claudeDir, S1), Buffer.concat(exchange(1, S1)));
    fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S3), Buffer.concat(exchange(1, S3)));
    await W.get('A').chatFeedPoke(); await W.get('C').chatFeedPoke();
    await W.pair('A', 'B');
    await W.settle(['A', 'B', 'C'], 60_000);
    const holds = async (n: string, chat: string): Promise<number> => ((await W.get(n).chats()).find((c) => c.chatId === `claude-code:${chat}`)?.versions.filter((v) => v.lines > 0).length) ?? 0;
    await until(async () => (await holds('A', S3)) === 1, 'A holds C\'s chat', 60_000);
    await W.get('A').removeDevice(W.deviceId('B'));
    await sleep(2000);
    await W.stop('A'); await W.boot('A'); await W.ready('A');
    // WHY a wait on the state itself: after the restart the chat list is rebuilt from disk, which takes longer on a busy machine than any fixed sleep
    await until(async () => (await holds('A', S3)) === 1, 'A holds C\'s chat again after the restart', 60_000);
    expect(await holds('A', S3)).toBe(1); // C was never removed: its chat is still there, with its version
    expect(W.get('A').status().activeDevices).toContain(W.deviceId('C'));
    fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S4), Buffer.concat(exchange(1, S4)));
    await W.get('C').chatFeedPoke();
    await until(async () => (await holds('A', S4)) === 1, 'a chat C starts after B was removed still reaches A', 60_000);
  }, 240_000);
});

describe('t10: crossing joins', () => {
  it('two devices that each opened an invitation for the other cannot both start joining: each says so by name, nothing is added anywhere, and closing one invitation lets the join go through', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay(); await W.ready('A'); await W.ready('B');
    const setA = await W.setIdOf('A'); const setB = await W.setIdOf('B');
    const A = W.get('A'); const B = W.get('B');
    const [ia, ib] = await Promise.all([A.openPairingViaRelay(), B.openPairingViaRelay()]);
    const r = await Promise.allSettled([B.joinWithCode(ia.code), A.joinWithCode(ib.code)]);
    for (const x of r) { expect(x.status).toBe('rejected'); expect(((x as PromiseRejectedResult).reason as JoinRefused).why).toBe('hosting-invite'); }
    expect(A.status().rosterCount).toBe(1); expect(B.status().rosterCount).toBe(1); // nothing was added on either side
    expect(await W.setIdOf('A')).toBe(setA); expect(await W.setIdOf('B')).toBe(setB);
    // the person closes B's invitation and joins A instead
    B.closeInvite();
    await W.pair('A', 'B');
    await W.settle(['A', 'B']);
    expect(await W.setIdOf('B')).toBe(setA);
  }, 120_000);
  it('a device that is joining does not take in a join at the same time', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay(); await W.get('C').createSet(); await W.get('C').openRelay(); await W.ready('A'); await W.ready('B'); await W.ready('C');
    const { code } = await W.get('A').openPairingViaRelay();
    await W.get('B').joinWithCode(code);
    await expect(W.get('B').openPairingViaRelay()).rejects.toBeInstanceOf(JoinRefused);
  }, 60_000);
});
