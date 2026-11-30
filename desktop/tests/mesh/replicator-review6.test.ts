// Review 6 findings, one directed test each (the reviewer's repros d1..d11 re-built on the project's own world). Every test here failed on 289b05eb7.
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, type World } from './replicator-world';
import { StoreError, deriveForkId } from '../../src/main/mesh/store';
import { GROUP_LIVE, KIND_WANT, wantBodyOf } from '../../src/main/mesh/replicator/wire';
import { unhex } from '../../src/main/mesh/store/chain';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); world.devs[n].link.stop(); await world.devs[n].store.close(); };
const textOf = async (world: World, n: string, v: Buffer): Promise<string[]> => (await world.readAll(n, v)).map((l) => l.toString());
const recoveredOf = (world: World, n: string): Buffer[] => world.devs[n].rep.versions().filter((x) => (world.devs[n].rep.describe(x)?.token ?? '').includes(':recovered:'));
const listedLines = async (world: World, n: string): Promise<Set<string>> => { const out = new Set<string>(); for (const v of world.devs[n].rep.versions()) for (const l of await world.readAll(n, v).catch(() => [])) out.add(l.toString()); return out; };
const wipeReplicator = async (world: World, n: string, parts: string[] = ['']): Promise<void> => { await down(world, n); for (const p of parts) fs.rmSync(nodePath.join(world.dirs[n], 'replicator', p), { recursive: true, force: true }); await world.restart(n); };

describe('a chat whose announcement exists on no device (every replicator folder lost)', () => {
  it('the acknowledged lines are listed again, on every device, as a chat recovered by the device that holds them', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-root'); const acked: string[] = [];
    await world.create('A', V); const ls = lineSet(6, 'rootline'); await world.append('A', V, ls); acked.push(...ls.map(String)); await world.settle();
    await wipeReplicator(world, 'A'); await wipeReplicator(world, 'B');
    await world.elapse(600_000, 10_000, true);
    for (const n of ['A', 'B']) { const have = await listedLines(world, n); for (const l of acked) expect(have.has(l), `${n} lists ${l.slice(0, 40)}`).toBe(true); }
    for (const n of ['A', 'B']) expect(recoveredOf(world, n).length, `${n} lists one recovered chat per holder at most (two holders, no folder survived)`).toBeLessThanOrEqual(2);
  }, 900_000);
});

describe('a recovered chat carries its mark', () => {
  const orphanScenario = async (keep: string[]): Promise<{ world: World; V: Buffer }> => {
    // A writes 6 lines; B keeps its replicator folder only as far as `keep` says (heads kept: the signed points survive, intro gone), then both lose what the rest holds
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-mark');
    await world.create('A', V); await world.append('A', V, lineSet(6, 'mk')); await world.settle();
    for (const n of ['A', 'B']) { await down(world, n); for (const f of fs.readdirSync(nodePath.join(world.dirs[n], 'replicator'))) if (!keep.includes(f)) fs.rmSync(nodePath.join(world.dirs[n], 'replicator', f), { recursive: true, force: true }); await world.restart(n); }
    await world.elapse(600_000, 10_000, true);
    return { world, V };
  };
  it('no saved signed point survives: every device lists the recovered chat as written by the recovering device with origin `unverified`', async () => {
    const { world } = await orphanScenario([]);
    for (const n of ['A', 'B']) {
      const rec = world.devs[n].rep.recoveredVersions(); expect(rec.length).toBeGreaterThanOrEqual(1);
      for (const r of rec) { expect(r.origin).toBe('unverified'); expect([world.ids.A.deviceId.toString('hex'), world.ids.B.deviceId.toString('hex')]).toContain(r.by); const st = await world.devs[n].rep.status(r.version); expect(st.recovered).toEqual({ by: r.by, origin: 'unverified' }); }
    }
  }, 900_000);
  it('the writer\'s signed points for the copy survive: the recovered chat says `writer-verified`', async () => {
    const { world } = await orphanScenario(['heads']);
    const rec = world.devs.B.rep.recoveredVersions(); expect(rec.length).toBeGreaterThanOrEqual(1);
    expect(rec.some((r) => r.origin === 'writer-verified')).toBe(true);
  }, 900_000);
  it('identical copies are one chat: whatever order the store lists them in, one version is recovered per distinct content', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-identical');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const lost = lineSet(2, 'lost', 3);
    for (let i = 0; i < 3; i++) { const X = randomBytes(32); await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, lost); }
    await dev.rep.start(); await world.elapse(300_000, 10_000, true);
    expect(recoveredOf(world, 'B').length, 'one recovered version for three identical copies').toBe(1);
  }, 900_000);
});

describe('a copy the store quarantined', () => {
  it('is reported once and its verdict kept: the next start does not retry it, count it as unlisted or hold it against anyone\'s allowance', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-quarantine');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const X = randomBytes(32);
    await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, lineSet(2, 'lost', 3)); await dev.store.setAsideDamaged(X);
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    expect(world.devs.B.rep.counters()['orphan-quarantined'] ?? 0, 'reported once at the first start').toBe(1);
    expect(world.devs.B.rep.counters()['orphan-recovery-failed'] ?? 0, 'never retried as a recovery').toBe(0);
    await down(world, 'B'); await world.restart('B'); await world.elapse(60_000, 10_000, true);
    expect(world.devs.B.rep.counters()['orphan-quarantined'] ?? 0, 'not reported again').toBe(0);
    expect(world.devs.B.rep.counters()['orphan-recovery-failed'] ?? 0).toBe(0);
    expect((await world.devs.B.rep.status(V)).unlistedCopies, 'not an unlisted copy').toBeUndefined();
  }, 900_000);
});

describe('recovery is the same chat every time', () => {
  it('after the recovered chat\'s own announcement is lost too, the next start recovers the SAME version, whatever the folder ids of the copies are', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-same-id');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const X = Buffer.alloc(32, 0xff);        // the largest possible folder id: after the first recovery its own copy has a smaller one
    await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, lineSet(2, 'lost', 3));
    await dev.rep.start(); await world.elapse(300_000, 10_000, true);
    const first = recoveredOf(world, 'B'); expect(first.length).toBe(1);
    // the recovered chat's announcement is lost on both devices (the chat's own announcement is not): nobody can teach B its announcement back
    for (const n of ['A', 'B']) { await down(world, n); for (const f of ['intro', 'intro-copy']) fs.rmSync(nodePath.join(world.dirs[n], 'replicator', f, first[0].toString('hex')), { recursive: true, force: true }); await world.restart(n); }
    await world.elapse(600_000, 10_000, true);
    const second = recoveredOf(world, 'B').filter((v) => world.devs.B.rep.describe(v)?.parent?.equals(V));
    expect(second.some((v) => v.equals(first[0])), 'the same version id again').toBe(true);
    expect(second.length, 'and no second one').toBe(1);
  }, 900_000);
});

describe('a status is never built from a read that failed', () => {
  it('when the store cannot read the copy at the moment of the question, the answer names that (stuck) instead of reading zero lines and carrying on', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-status-race');
    await world.create('A', V); await world.append('A', V, lineSet(2, 'q')); await world.settle();
    expect((await world.devs.B.rep.status(V)).state).toBe('in-sync');
    const st = world.devs.B.store; const orig = st.head.bind(st); const vLocal = (await world.localOf('B', V)) as Buffer;
    // the id map's probe reads the copy first (and sees it live); the SECOND read of the same status call is the one that fails: a copy retired between the two reads
    let reads = 0;
    st.head = (async (v: Buffer) => { if (v.equals(vLocal) && ++reads === 2) throw new StoreError('damaged', 'retired between the two reads (test)'); return orig(v); }) as typeof st.head;
    const answer = await world.devs.B.rep.status(V);
    expect(answer.state, 'not calm while the copy cannot be read').not.toBe('in-sync');
    expect(answer.reason ?? '').toMatch(/store-read-failed/);
  }, 120_000);
});

describe('a writer whose own record is ahead of its restored store', () => {
  const KS = ['store', 'replicator', 'witness'];
  const snap = (world: World, n: string, to: string, parts = KS): void => { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(to, { recursive: true }); for (const k of parts) if (fs.existsSync(nodePath.join(world.dirs[n], k))) fs.cpSync(nodePath.join(world.dirs[n], k), nodePath.join(to, k), { recursive: true }); };
  const restore = (world: World, n: string, from: string, parts = KS): void => { for (const k of parts) { fs.rmSync(nodePath.join(world.dirs[n], k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(from, k))) fs.cpSync(nodePath.join(from, k), nodePath.join(world.dirs[n], k), { recursive: true }); } const lp = nodePath.join(world.dirs[n], 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' })); };
  const build = async (bOnline: boolean): Promise<{ world: World; V: Buffer }> => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-own-ahead');
    await world.create('A', V); await world.append('A', V, lineSet(3, 'k')); await world.settle();
    const sA = nodePath.join(world.dirs.A, '..', 'r6-own-sA'); const sB = nodePath.join(world.dirs.A, '..', 'r6-own-sB'); snap(world, 'A', sA, ['store']); snap(world, 'B', sB);
    await world.append('A', V, lineSet(2, 'k', 3)); await world.settle();                         // five lines: A's own record says five, the store of A and the whole of B will say three
    await down(world, 'B'); restore(world, 'B', sB); await down(world, 'A'); restore(world, 'A', sA, ['store']);
    if (!bOnline) world.devs.B.carrier.setOnline(false);
    await world.restart('B'); if (!bOnline) world.devs.B.carrier.setOnline(false); await world.restart('A');
    await world.elapse(300_000, 10_000, true);
    return { world, V };
  };
  it('once every reachable paired device has answered that it holds none of the missing lines, the status says so by name (stuck), not `refilling`', async () => {
    const { world, V } = await build(true);
    const st = await world.devs.A.rep.status(V);
    expect(st.state, 'it is not refilling: nothing is coming').toBe('stuck');
    expect(st.reason ?? '').toMatch(/own-newer-lines-missing/);
    await expect(world.append('A', V, lineSet(1, 'z', 3))).rejects.toThrow(/writer-behind-own-signed-head/);   // writes stay refused by name: the exit is the owner's decision
  }, 900_000);
  it('while a paired device has not answered, the status says `refilling` and names it', async () => {
    const { world, V } = await build(false);
    const st = await world.devs.A.rep.status(V);
    expect(st.state).toBe('refilling');
    expect(st.reason ?? '').toMatch(/behind-own-signed-head.*not (yet )?(answered|heard)/);
  }, 900_000);
});

describe('catching up on many small versions', () => {
  const KS = ['store', 'replicator', 'witness'];
  const forks = async (world: World, V: Buffer, n: number): Promise<Buffer[]> => {
    const local = (await world.localOf('A', V)) as Buffer; const hp = (await world.devs.A.store.hashAt(local, 0, 2)) as string; const out: Buffer[] = [];
    for (let i = 0; i < n; i++) {
      const token = `${world.ids.A.deviceId.toString('hex')}:f${i}`; const F = deriveForkId(V, 2, hp, token);
      await world.devs.A.rep.createVersion({ version: F, chatId: 'synthetic:chat-1', runtime: 'claude-code', parent: V, forkLine: 2, forkHash: Buffer.from(hp, 'hex'), token });
      await world.append('A', F, lineSet(2, `v${i}`, 2)); out.push(F);
      if (i % 40 === 39) await world.settle(20_000, 4, 2);
    }
    return out;
  };
  const caughtUp = async (world: World, dev: string, vs: Buffer[]): Promise<number> => { let ok = 0; for (const v of vs) { const a = await world.heads('A', v); const c = await world.heads(dev, v); if (a.lines > 0 && c.lines === a.lines) ok++; } return ok; };
  it('a device that lost its store catches up on 200 small versions in a few virtual minutes with few refusals, and no version is called stuck for a peer that was merely busy', async () => {
    w = await repWorld(['A', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-catchup');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'base')); await world.settle();
    const sC = nodePath.join(world.dirs.C, '..', 'r6-catchup-sC'); fs.rmSync(sC, { recursive: true, force: true }); fs.mkdirSync(sC, { recursive: true }); for (const k of ['store', 'witness']) if (fs.existsSync(nodePath.join(world.dirs.C, k))) fs.cpSync(nodePath.join(world.dirs.C, k), nodePath.join(sC, k), { recursive: true });
    const vs = [V, ...await forks(world, V, 200)]; await world.elapse(120_000, 20_000, true);
    expect(await caughtUp(world, 'C', vs)).toBe(vs.length);
    await down(world, 'C'); for (const k of ['store', 'witness']) { fs.rmSync(nodePath.join(world.dirs.C, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(sC, k))) fs.cpSync(nodePath.join(sC, k), nodePath.join(world.dirs.C, k), { recursive: true }); }
    const lp = nodePath.join(world.dirs.C, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    await world.restart('C');
    // WHY 8 virtual minutes: with four serve slots and a 20-second retry the reviewer measured 12 versions a minute (200 versions: 17 minutes); the bound is generous for the queue
    for (let t = 0; t < 480 && (await caughtUp(world, 'C', vs)) < vs.length; t += 30) await world.elapse(30_000, 10_000, true);
    expect(await caughtUp(world, 'C', vs), 'versions C holds after 8 virtual minutes').toBe(vs.length);
    expect(world.devs.A.rep.counters()['serve-session-limit'] ?? 0, 'asks refused for lack of a slot').toBeLessThan(40);
    for (const v of vs) expect((await world.devs.C.rep.status(v)).reason ?? '').not.toMatch(/no-peer-can-serve/);
  }, 1_700_000);
  it('two roster devices that ask continuously and never acknowledge cannot keep an honest device from catching up', async () => {
    w = await repWorld(['A', 'B', 'H', 'I'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r6-starve');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'base')); await world.settle();
    const sB = nodePath.join(world.dirs.B, '..', 'r6-starve-sB'); fs.rmSync(sB, { recursive: true, force: true }); fs.mkdirSync(sB, { recursive: true }); for (const k of ['store', 'witness']) if (fs.existsSync(nodePath.join(world.dirs.B, k))) fs.cpSync(nodePath.join(world.dirs.B, k), nodePath.join(sB, k), { recursive: true });
    const vs = [V, ...await forks(world, V, 30)]; await world.elapse(120_000, 20_000, true);
    for (const n of ['H', 'I']) world.devs[n].rep.stop();                                  // H and I turn hostile: raw asks, no acknowledgement
    const zero = unhex((await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 0)) as string); const aId = world.ids.A.deviceId;
    const flood = (): void => { for (const n of ['H', 'I']) for (const v of vs.slice(0, 2)) world.devs[n].link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: aId, body: wantBodyOf({ version: v, haveLines: 0, haveHash: zero, through: null, intro: false, round: 0, cover: null }) }); };
    await down(world, 'B'); for (const k of ['store', 'witness']) { fs.rmSync(nodePath.join(world.dirs.B, k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(sB, k))) fs.cpSync(nodePath.join(sB, k), nodePath.join(world.dirs.B, k), { recursive: true }); }
    const lp = nodePath.join(world.dirs.B, 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
    flood(); await world.restart('B');
    for (let t = 0; t < 600 && (await caughtUp(world, 'B', vs)) < vs.length; t += 5) { flood(); await world.elapse(5_000, 5_000, true); }
    expect(await caughtUp(world, 'B', vs), 'versions the honest device holds after 10 virtual minutes of two devices asking continuously').toBe(vs.length);
  }, 1_700_000);
});

describe('the byte budget for what another device writes here', () => {
  it('survives a restart: a device that filled its budget gets no fresh one when this device restarts', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, writerBytesBudget: 6_000 }); const world = w; const V = wireId('r6-budget');
    await world.create('A', V); await world.append('A', V, lineSet(15, 'x'.repeat(300))); await world.elapse(60_000, 10_000, true);
    await world.append('A', V, lineSet(15, 'y'.repeat(300), 15)); await world.elapse(120_000, 10_000, true);
    const held = (await world.heads('B', V)).lines; expect(held, 'the second batch went over the budget and was refused').toBe(15);
    await down(world, 'B'); await world.restart('B');
    await world.append('A', V, lineSet(1, 'more', 30)); await world.elapse(300_000, 10_000, true);   // new news from A makes B ask again
    const dbg = JSON.stringify(world.devs.B.rep.counters()) + JSON.stringify(await world.devs.B.rep.status(V));
    expect((await world.heads('B', V)).lines, 'no fresh budget after the restart ' + dbg).toBe(held);
  }, 900_000);
});

describe('how much a start recovers', () => {
  const orphans = async (world: World, n: number, empty = false): Promise<void> => {
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    for (let i = 0; i < n; i++) {
      const X = Buffer.alloc(32, 0x10 + i); await dev.store.registerVersion(X, { chatId: `synthetic:orphan-${i}`, runtime: 'claude-code', parent: null });
      if (!empty) await dev.store.append(X, 0, 0, lineSet(2 + i, `orph${i}`));      // a different number of lines each: five distinct contents
    }
    await dev.rep.start(); await world.elapse(120_000, 10_000, true);
  };
  it('recovers at most the configured number of chat copies in one start, and the rest wait for a later start', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, maxRecoverPerStart: 2 }); const world = w;
    await orphans(world, 5);
    expect(recoveredOf(world, 'B').length, 'copies recovered at the first start: at most the cap').toBe(2);
  }, 600_000);
  it('does not announce an empty copy as a chat', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    await orphans(world, 3, true);
    expect(recoveredOf(world, 'B').length, 'an empty copy (an empty copy lists as an empty chat)').toBe(0);
    expect(world.devs.B.rep.counters()['orphan-empty-skipped'] ?? 0).toBe(3);
  }, 600_000);
});
