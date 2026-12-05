// The chat list hides an absorbed copy ONLY on content this device holds itself (chat-read.ts `confirmedAbsorbed`). These are the independent review's
// findings (2026-12-06) as directed tests, on the real HostChange duties + decide + chat-read over in-memory copies (see combine-kit/).
// Every "listed" test asserts the one thing that matters: the copy holding lines no other listed copy holds is LISTED (an extra visible version is fine; a hidden line never is).
import { describe, it, expect } from 'vitest';
import { SimNet, SimDev, hiddenOnly, claimBody, combineOfLines, rawHashAt, CHAT, type NewEntry } from './combine-kit/kit';
import { L } from './combine-kit/lines';

const u1 = L.user('plan the trip'); const a1 = L.assistantText('here is a plan'); const u2 = L.user('and the hotel'); const a2 = L.assistantText('book the central one', 'msg_9');
const claimNow = async (d: SimDev, ran = false) => d.write(CHAT, await claimBody(d.id, CHAT, d.own!.lines, ran), []);
const listedWriters = async (d: SimDev) => (await d.list())[0].versions.map((v: { writer: string }) => v.writer);

describe('hiding needs content held here', () => {
  it('control: an honest prefix copy is still hidden (one chat, nothing lost), and a repeat list reads no lines again', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    for (const d of n.devs) { expect(await listedWriters(d)).toEqual([A.hex]); expect((await hiddenOnly(d)).counted).toEqual([]); }
    // the second list answers from memory: no line body is read again
    const deps = B.listDeps as { store: { read: (...a: unknown[]) => Promise<unknown> } }; const real = deps.store.read; let reads = 0;
    deps.store.read = (...a: unknown[]) => { reads++; return real(...a); };
    expect(await listedWriters(B)).toEqual([A.hex]);
    expect(reads).toBe(0);
  });

  it('N1 the absorbed device\'s file is rewritten (new generation, no more lines than it claimed): the new copy is LISTED', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    expect(await listedWriters(B)).toEqual([A.hex]);
    B.setOwn([L.user('after a rewrite: new first message'), L.assistantText('new reply')], 1);
    n.syncAll();
    for (const d of n.devs) { expect((await listedWriters(d)).includes(B.hex)).toBe(true); expect((await hiddenOnly(d)).counted).toEqual([]); }
  });

  it('N1b a rewrite that happens to have the SAME number of lines as the claim is listed too (the claim\'s hash is of the old generation)', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    B.setOwn([L.user('new 1'), L.user('new 2'), L.user('new 3')], 1); n.syncAll();
    expect((await listedWriters(A)).includes(B.hex)).toBe(true);
    expect((await hiddenOnly(A)).counted).toEqual([]);
  });

  it('N2 the host\'s copy is rolled back below what it absorbed: the absorbed copy is LISTED again, and the host says what it holds now', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    A.own!.lines.splice(1); A.restart();
    const claimsBefore = [...A.entries.values()].filter((e) => e.body?.kind === 'claim' && e.entry.device.equals(A.id.deviceId)).length;
    n.syncAll();                                                         // B's replica of A is the shorter copy now
    B.held.set(`${A.idx}:0`, { writer: A.idx, gen: 0, lines: [...A.own!.lines] });
    expect((await listedWriters(B)).includes(B.hex)).toBe(true);        // listed before anyone writes anything
    expect((await hiddenOnly(B)).counted).toEqual([]);
    await A.duties();
    const claimsAfter = [...A.entries.values()].filter((e) => e.body?.kind === 'claim' && e.entry.device.equals(A.id.deviceId)).length;
    expect(claimsAfter).toBe(claimsBefore + 1);                          // the fresh, shorter claim (secondary: other devices' hints stay current)
    await A.duties(); expect([...A.entries.values()].filter((e) => e.body?.kind === 'claim' && e.entry.device.equals(A.id.deviceId))).toHaveLength(claimsAfter);   // once
    n.syncEntries(A, B); await n.dutiesAll();
    for (const d of n.devs) expect((await hiddenOnly(d)).counted).toEqual([]);
  });

  it('N2b a copy that only GROWS does not make its device write a new claim', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    const count = () => [...A.entries.values()].filter((e) => e.body?.kind === 'claim').length;
    const before = count(); A.append([L.user('later')]); await A.duties(); expect(count()).toBe(before);
  });

  it('N3a equal length: a host whose claimed hash was forged to equal B\'s copy does not get B to claim "identical" (B reads the host\'s HELD lines)', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, L.assistantText('A real content')]); B.setOwn([u1, a1]);
    const forged = await combineOfLines(CHAT, B.own!.lines);
    A.write(CHAT, { kind: 'claim', host: A.id.deviceId, ranHere: A.id.deviceId, head: { segment: 0, lines: 2, hash: rawHashAt(A.own!.lines, 2)! }, combine: forged }, []);
    n.syncAll();
    expect(await B.hc.claimOwnCopy(CHAT)).toBe('skipped');
  });

  it('N3b B signs a claim of a prefix of the host that its own copy does not have: B\'s copy is LISTED', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([L.user('SOMETHING ELSE'), L.assistantText('completely different')]);
    await claimNow(A, true);
    B.write(CHAT, { kind: 'claim', host: B.id.deviceId, ranHere: null, head: { segment: 0, lines: 2, hash: rawHashAt([u1, a1], 2)! }, combine: await combineOfLines(CHAT, [u1, a1]) }, []);
    n.syncAll(); await n.dutiesAll();
    expect((await listedWriters(A)).includes(B.hex)).toBe(true);
    expect((await hiddenOnly(A)).counted).toEqual([]);
  });

  it('N3c a "prefix: true" combine relation with different counts is not taken on the claims\' word: the copy that is not a prefix is LISTED', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([L.user('B private'), L.assistantText('B reply')]);
    const ca = await claimNow(A, true); const cb = B.write(CHAT, await claimBody(B.id, CHAT, B.own!.lines), []);
    n.syncAll();
    A.write(CHAT, { kind: 'relation', a: cb.idHex, b: ca.idHex, prefix: true, basis: 'combine' });   // the longer's host says "prefix" though it is not
    n.syncAll();
    expect(Object.values((await A.decision()).status)).toContain('loser');    // the hint says absorbed ...
    expect((await listedWriters(A)).includes(B.hex)).toBe(true);              // ... the list does not hide it
    expect((await hiddenOnly(A)).counted).toEqual([]);
  });

  it('X1 a third device forges a raw relation over A and B: whatever decide makes of it, B is LISTED', async () => {
    const n = new SimNet(3); const [A, B, C] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([L.user('B private'), L.assistantText('B reply')]);
    const raw = (d: SimDev): NewEntry => ({ kind: 'claim', host: d.id.deviceId, ranHere: null, head: { segment: 0, lines: d.own!.lines.length, hash: rawHashAt(d.own!.lines, d.own!.lines.length)! } });
    const ca = A.write(CHAT, raw(A), []); const cb = B.write(CHAT, await claimBody(B.id, CHAT, B.own!.lines), []);
    n.syncAll();
    C.write(CHAT, { kind: 'relation', a: ca.idHex, b: cb.idHex, prefix: true });
    n.syncAll();
    expect((await listedWriters(A)).includes(B.hex)).toBe(true);
    expect((await hiddenOnly(A)).counted).toEqual([]);
  });

  it('X3 a hostile device signs a LONGER fake claim and the relation itself: the victim\'s real copy is LISTED', async () => {
    const n = new SimNet(2); const [V, H] = n.devs;
    V.setOwn([u1, a1, u2, a2]); H.setOwn([L.user('H own thing')]);
    const cv = await claimNow(V);
    const fake = H.write(CHAT, { kind: 'claim', host: H.id.deviceId, ranHere: H.id.deviceId, head: { segment: 0, lines: 99, hash: 'ab'.repeat(32) }, combine: { rule: 1, lines: 99, hash: 'cd'.repeat(32) } }, []);
    n.syncEntries(V, H);
    H.write(CHAT, { kind: 'relation', a: cv.idHex, b: fake.idHex, prefix: true, basis: 'combine' }); n.syncAll();
    expect((await listedWriters(V)).includes(V.hex)).toBe(true);
    expect((await hiddenOnly(V)).counted).toEqual([]);
  });
});

describe('a claim waits for the host\'s lines instead of judging a half-arrived copy', () => {
  it('identical copy, the host\'s copy has only partly reached this device: waiting (and remembered for a retry), then claimed once it is all here', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2, a2]);
    await claimNow(A, true); n.syncEntries(A, B);
    B.held.set(`${A.idx}:0`, { writer: A.idx, gen: 0, lines: [u1, a1] });          // only half of A's copy has arrived
    expect(await B.hc.claimOwnCopy(CHAT)).toBe('waiting');
    expect(B.hc.waitingChats()).toEqual([CHAT]);
    n.replicate(A, B);
    expect(await B.hc.claimOwnCopy(CHAT)).toBe('claimed');
    expect(B.hc.waitingChats()).toEqual([]);
  });
});

// ---------------------------------------------------------------- evicted absorbed copies (the "recent" storage setting lets bodies go)
import fs from 'node:fs';
import path from 'node:path';
import { ConfirmedPairs } from '../../src/main/mesh/confirmed-pairs';

describe('an absorbed copy this device confirmed by content stays one chat after its bodies are let go', () => {
  /** B holds a prefix of A's chat; the list at B has been looked at once (so the pair was compared and remembered). */
  async function confirmed() {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    expect(await listedWriters(B)).toEqual([A.hex]);                     // compared here, recorded
    return { n, A, B };
  }
  const reload = async (d: SimDev): Promise<void> => { d.confirmed = new ConfirmedPairs(d.dir); await d.confirmed.start(); d.restart(); };

  it('confirm -> evict -> still hidden (also after the app restarts), no duplicate row', async () => {
    const { A, B } = await confirmed();
    B.evict(B.own!);
    expect(await listedWriters(B)).toEqual([A.hex]);
    expect((await B.list())[0].versions).toHaveLength(1);
    await reload(B);
    expect((await B.list())[0].versions).toHaveLength(1);
    expect((await hiddenOnly(B)).counted).toEqual([]);
  });

  it('confirm -> evict -> the absorbed copy\'s head changes (it grew, or a new generation starts): LISTED', async () => {
    const { n, A, B } = await confirmed();
    B.evict(B.own!); B.append([L.user('typed later on the phone')]);
    expect((await listedWriters(B)).includes(B.hex)).toBe(true);
    const n2 = await confirmed(); n2.B.evict(n2.B.own!); n2.B.setOwn([L.user('new generation')], 1);
    expect((await listedWriters(n2.B)).includes(n2.B.hex)).toBe(true);
    expect((await hiddenOnly(n2.B)).counted).toEqual([]); void n; void A;
  });

  it('confirm -> evict -> the winner is rolled back below what was compared: LISTED', async () => {
    const { A, B } = await confirmed();
    B.evict(B.own!);
    B.held.set(`${A.idx}:0`, { writer: A.idx, gen: 0, lines: [u1] });         // the replica of the host copy is now a short one
    expect((await listedWriters(B)).includes(B.hex)).toBe(true);
  });

  it('crash between confirming and saving: after the restart the pair is judged again from its lines (still held) and never wrongly hidden once they are not', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    B.confirmed = new ConfirmedPairs(B.dir, async () => { throw new Error('power cut before the write'); }); B.restart();
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    expect(await listedWriters(B)).toEqual([A.hex]);                        // the comparison was real: hidden now
    await reload(B);                                                          // restart: the record never reached the disk
    expect(fs.existsSync(path.join(B.dir, 'confirmed-pairs.json'))).toBe(false);
    expect(await listedWriters(B)).toEqual([A.hex]);                        // bodies held: judged again, hidden again
    const rec = path.join(B.dir, 'confirmed-pairs.json'); expect(fs.existsSync(rec)).toBe(true);   // and remembered this time
    // the same crash, then the bodies are let go before anyone looked again: no record, no bodies: listed
    const m = new SimNet(2); const [A2, B2] = m.devs;
    B2.confirmed = new ConfirmedPairs(B2.dir, async () => { throw new Error('power cut'); }); B2.restart();
    A2.setOwn([u1, a1, u2, a2]); B2.setOwn([u1, a1, u2]);
    await claimNow(A2, true); m.syncAll(); await m.dutiesAll(); await B2.list();
    await reload(B2); B2.evict(B2.own!);
    expect((await listedWriters(B2)).includes(B2.hex)).toBe(true);
  });

  it('a corrupt or absent record means listed', async () => {
    for (const how of ['garbage', 'wrong-shape', 'bad-hash', 'absent'] as const) {
      const { B } = await confirmed();
      const rec = path.join(B.dir, 'confirmed-pairs.json'); expect(fs.existsSync(rec)).toBe(true);
      if (how === 'garbage') fs.writeFileSync(rec, 'not json at all {');
      else if (how === 'wrong-shape') fs.writeFileSync(rec, JSON.stringify({ v: 9, pairs: 'x' }));
      else if (how === 'bad-hash') fs.writeFileSync(rec, JSON.stringify({ v: 1, pairs: JSON.parse(fs.readFileSync(rec, 'utf8')).pairs.map((p: Record<string, unknown>) => ({ ...p, xHash: 'zz' })) }));
      else fs.rmSync(rec);
      B.evict(B.own!); await reload(B);
      expect((await listedWriters(B)).includes(B.hex), how).toBe(true);
    }
  });

  it('never from a claim: an evicted copy that was never compared here is LISTED even with a perfect verdict', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2]); B.setOwn([u1, a1, u2]);
    B.evict(B.own!);                                                          // let go before any list looked at it
    await claimNow(A, true); n.syncAll(); await n.dutiesAll();
    expect((await listedWriters(B)).includes(B.hex)).toBe(true);
  });
});
