// A store copy that no announcement explains is only LISTED ON THE HOLDING DEVICE (review 7): nothing is announced, signed, minted or pushed, and `verified` is computed locally from the parent chat's writer.
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, wireId, lineSet, CHAT, type World } from './replicator-world';
import { headMessage, introBodyOf, introMessage, KIND_INTRO, GROUP_LIVE } from '../../src/main/mesh/replicator/wire';
import { chainStep } from '../../src/main/mesh/store/chain';
import { defaultChainSeeds, deriveForkId } from '../../src/main/mesh/store';
import { SignedHeads } from '../../src/main/mesh/replicator/signed-heads';
import { realFs } from '../../src/main/mesh/store/fsio';
import { signWith } from '../../src/main/mesh/crypto/identity';
import { incarnationId } from '../../src/main/mesh/replicator/idmap';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const seed0 = (): Buffer => defaultChainSeeds({ chatId: CHAT, version: new Uint8Array(), segment: 0 }).raw;
const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); world.devs[n].link.stop(); await world.devs[n].store.close(); };
const wipeReplicator = async (world: World, n: string, parts: string[] = ['']): Promise<void> => { await down(world, n); for (const p of parts) fs.rmSync(nodePath.join(world.dirs[n], 'replicator', p), { recursive: true, force: true }); await world.restart(n); };
const chainOf = (ls: Buffer[]): Buffer => ls.reduce((c, l) => chainStep(c, l), seed0());
const listed = (world: World, n: string): number => world.devs[n].rep.versions().length;

/** B's store holds a fork copy of V (parting at line 3, two lines of its own) that no announcement explains; the replicator of B is started afterwards. Optionally a signed point for the copy's lost wire id is saved first. */
async function lostFork(world: World, V: Buffer, point?: { signer: string; lines?: number; hash?: Buffer; badSig?: boolean }): Promise<{ X: Buffer; W: Buffer; all: Buffer[] }> {
  await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
  const W = wireId('r7-lost-wire'); const X = incarnationId(W, 0); const vl = (await world.localOf('B', V)) as Buffer; const own = lineSet(2, 'lost', 3);
  const common = (await world.readAll('B', V)).slice(0, 3); const all = [...common, ...own];
  await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, own);
  if (point) {
    const lines = point.lines ?? all.length; const hash = point.hash ?? chainOf(all);
    const sig = point.badSig ? Buffer.alloc(64) : signWith(world.ids[point.signer], headMessage(W, lines, hash));
    await new SignedHeads(realFs, nodePath.join(world.dirs.B, 'replicator')).add(W, { lines, hash, sig, spanBytes: 100 });
  }
  await dev.rep.start(); await world.elapse(120_000, 10_000, true);
  return { X, W, all };
}
const viewOf = async (world: World, n: string): Promise<Awaited<ReturnType<World['devs'][string]['rep']['unlistedView']>>> => world.devs[n].rep.unlistedView();

describe('a store copy that no announcement explains', () => {
  it('is listed on the holding device only, readable there, with its parent and parting point, and nothing is announced: no device lists a new version', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-fork');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    const before = [listed(world, 'A'), listed(world, 'B'), listed(world, 'C')];
    const { X } = await lostFork(world, V);
    await world.elapse(600_000, 10_000, true);
    const view = await viewOf(world, 'B');
    expect(view.length).toBe(1);
    expect(view[0]).toMatchObject({ copies: [X.toString('hex')], heldBy: world.ids.B.deviceId.toString('hex'), parent: V.toString('hex'), partingPoint: 3, lines: 5, verified: 'unverified' });
    expect([listed(world, 'A'), listed(world, 'B'), listed(world, 'C')], 'versions listed before and after: nothing was announced').toEqual(before);
    expect(await viewOf(world, 'A'), 'other devices have nothing unlisted').toEqual([]);
    expect(world.devs.B.rep.counters()['orphan-store-versions']).toBe(1);
    const st = await world.devs.B.rep.status(V); expect(st.unlistedCopies, 'the chat says a copy of it is not listed').toBe(1);
  }, 900_000);

  it('after restarts it is still only a view: no version appears, no id is minted', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-restarts');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await lostFork(world, V); const count = (): number[] => [listed(world, 'A'), listed(world, 'B')]; const before = count();
    for (const n of ['B', 'A', 'B']) { await down(world, n); await world.restart(n); await world.elapse(120_000, 10_000, true); }
    expect(count()).toEqual(before); expect((await viewOf(world, 'B')).length).toBe(1);
  }, 900_000);

  it('a copy whose parent is also an unlisted copy is one entry (the shorter one adds nothing), carrying all the lines', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-chain');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const X1 = Buffer.alloc(32, 1); const X2 = Buffer.alloc(32, 2);
    await dev.store.forkVersion(vl, 3, X1); await dev.store.append(X1, 0, 3, lineSet(2, 'first', 3));
    await dev.store.forkVersion(X1, 5, X2); await dev.store.append(X2, 0, 5, lineSet(2, 'second', 5));
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    const view = await viewOf(world, 'B'); expect(view.length, 'one entry: the longer copy').toBe(1);
    expect(view[0].lines).toBe(7); expect(view[0].copies).toEqual([X2.toString('hex')]);
  }, 900_000);

  it('identical copies are one entry', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-identical');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer;
    for (let i = 1; i <= 3; i++) { const X = Buffer.alloc(32, i); await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, lineSet(2, 'lost', 3)); }
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    const view = await viewOf(world, 'B'); expect(view.length).toBe(1); expect(view[0].copies.length).toBe(3);
  }, 900_000);

  it('is not shown when it is a prefix of, or equal to, a version this device lists; it is shown when it holds even one line the listed version does not', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-prefix');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer;
    const P = Buffer.alloc(32, 7); await dev.store.forkVersion(vl, 3, P);                    // a strict prefix (3 of 5 lines)
    const E = Buffer.alloc(32, 8); await dev.store.forkVersion(vl, 5, E);                    // equal (5 of 5)
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    expect(await viewOf(world, 'B'), 'prefix and equal copies add nothing').toEqual([]);
    expect((await world.devs.B.rep.status(V)).unlistedCopies, 'and the chat does not count them').toBeUndefined();
    await down(world, 'B'); const dev2 = await world.restart('B', { graceful: true, start: false });
    const D = Buffer.alloc(32, 9); await dev2.store.forkVersion(vl, 5, D); await dev2.store.append(D, 0, 5, lineSet(1, 'extra', 5));
    await dev2.rep.start(); await world.elapse(60_000, 10_000, true);
    expect((await viewOf(world, 'B')).map((x) => x.lines)).toEqual([6]);
  }, 900_000);
});

describe('what happens when the announcement comes back', () => {
  it('a device that loses only its replicator folder gets its chat re-taught: every device lists the ONE chat, in-sync, and the copy leaves the view with no residue', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 20_000 }); const world = w; const V = wireId('r7-reteach');
    await world.create('A', V); await world.append('A', V, lineSet(6, 'rootline')); await world.settle();
    await wipeReplicator(world, 'B'); await world.elapse(300_000, 10_000, true);
    await world.append('A', V, lineSet(2, 'more', 6)); await world.elapse(120_000, 10_000, true);
    for (const n of ['A', 'B', 'C']) { expect(listed(world, n), `${n} lists one chat`).toBe(1); expect((await world.devs[n].rep.status(V)).state, `${n}`).toBe('in-sync'); expect(await viewOf(world, n), `${n} has no unlisted copy left`).toEqual([]); }
    expect((await world.readAll('B', V)).length).toBe(8);
    expect((await world.devs.B.rep.status(V)).unlistedCopies).toBeUndefined();
  }, 900_000);

  it('when every device lost every replicator folder, no device lists the chat and none makes a duplicate: each holder keeps its copies in its own view', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 20_000 }); const world = w; const V = wireId('r7-allgone');
    await world.create('A', V); await world.append('A', V, lineSet(4, 'x')); await world.settle();
    const sB = nodePath.join(world.dirs.B, '..', 'r7-allgone-sB'); fs.rmSync(sB, { recursive: true, force: true }); fs.cpSync(nodePath.join(world.dirs.B, 'store'), nodePath.join(sB, 'store'), { recursive: true });
    await world.append('A', V, lineSet(2, 'x', 4)); await world.settle();
    for (const n of ['A', 'B', 'C']) await down(world, n);                                    // all three stopped first: nobody is left to teach the others
    for (const n of ['A', 'B', 'C']) fs.rmSync(nodePath.join(world.dirs[n], 'replicator'), { recursive: true, force: true });
    for (const n of ['A', 'B', 'C']) await world.restart(n);
    await world.elapse(600_000, 10_000, true);
    for (const n of ['A', 'B', 'C']) { expect(listed(world, n), `${n} lists nothing ${JSON.stringify(world.devs[n].rep.counters())}`).toBe(0); expect((await viewOf(world, n)).length, `${n} has its copies in its view`).toBeGreaterThanOrEqual(1); }
    const lens = (await viewOf(world, 'A')).map((x) => x.lines); expect(lens, 'A: one root copy of 6 lines').toEqual([6]);
    expect((await viewOf(world, 'A'))[0], 'a root has no known writer').toMatchObject({ parent: null, partingPoint: null, verified: 'unverified' });
  }, 900_000);
});

describe('`verified` is computed here, from the parent chat\'s writer, each time', () => {
  const run = async (point: Parameters<typeof lostFork>[2]): Promise<'unverified' | 'writer-verified'> => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-verify');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await lostFork(world, V, point); const view = await viewOf(world, 'B'); expect(view.length).toBe(1); const out = view[0].verified; await world.stopAll(); world.cleanup(); w = null; return out;
  };
  it('writer-verified: a saved point at exactly the copy\'s end, same count and chain value, signed by the PARENT CHAT\'S writer', async () => { expect(await run({ signer: 'A' })).toBe('writer-verified'); });
  it('not verified when the point is signed by another roster device, however valid its signature', async () => { expect(await run({ signer: 'C' })).toBe('unverified'); });
  it('not verified when the point\'s line count is not the copy\'s (even with the right chain value and a valid signature)', async () => {
    const all = [...lineSet(3, 'old'), ...lineSet(2, 'lost', 3)];
    expect(await run({ signer: 'A', lines: 4, hash: chainOf(all) })).toBe('unverified');
  });
  it('not verified when the point\'s chain value is not the copy\'s', async () => { expect(await run({ signer: 'A', hash: Buffer.alloc(32, 5) })).toBe('unverified'); });
  it('not verified when the signature does not check', async () => { expect(await run({ signer: 'A', badSig: true })).toBe('unverified'); });
  it('a root copy has no known writer: always unverified, even with a valid point by a roster device', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const W = wireId('r7-root-wire'); const X = incarnationId(W, 0); const ls = lineSet(4, 'rootcopy');
    await dev.store.registerVersion(X, { chatId: CHAT, runtime: 'claude-code', parent: null }); await dev.store.append(X, 0, 0, ls);
    await new SignedHeads(realFs, nodePath.join(world.dirs.B, 'replicator')).add(W, { lines: 4, hash: chainOf(ls), sig: signWith(world.ids.A, headMessage(W, 4, chainOf(ls))), spanBytes: 100 });
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    const view = await viewOf(world, 'B'); expect(view.length).toBe(1); expect(view[0].verified).toBe('unverified');
  });
});

describe('a mark from the wire', () => {
  it('shows nowhere: a hostile device\'s root announcement with a recovered-style token is refused, and the same text on a fork is an ordinary token that no device reads as a mark', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-wire-mark');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    const C = world.devs.C; const cid = world.ids.C.deviceId; const mark = `${cid.toString('hex')}:recovered:writer-verified:abcdef01`;
    // (a) a root carrying the token
    const R = wireId('r7-forged-root'); const rd = { version: R, chatId: 'forged-root', runtime: 'claude-code' as const, parent: null, forkLine: null, forkHash: null, token: mark, writer: cid, nonce: null };
    C.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: introBodyOf({ ...rd, sig: signWith(world.ids.C, introMessage(rd)) }) });
    // (b) a fork carrying it
    const h3 = (await world.devs.A.store.hashAt((await world.localOf('A', V)) as Buffer, 0, 3)) as string; const F = deriveForkId(V, 3, h3, mark);
    const fd = { version: F, chatId: CHAT, runtime: 'claude-code' as const, parent: V, forkLine: 3, forkHash: Buffer.from(h3, 'hex'), token: mark, writer: cid, nonce: null };
    C.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: introBodyOf({ ...fd, sig: signWith(world.ids.C, introMessage(fd)) }) });
    await world.elapse(120_000, 10_000, true);
    expect(Object.keys(world.devs.A.rep.counters()).some((k) => k.startsWith('frame-') || k === 'handler-error'), 'the refused root leaves a counter in the replicator\'s own counters').toBe(true);
    expect(world.devs.A.rep.describe(F)?.token, 'the fork with the same text is an ordinary fork, token and all').toBe(mark);
    for (const n of ['A', 'B']) {
      expect(world.devs[n].rep.describe(R), `${n}: the root with a token is not listed`).toBeFalsy();
      for (const v of world.devs[n].rep.versions()) { const st = await world.devs[n].rep.status(v); expect(Object.keys(st), `${n}: no mark field in any status`).not.toContain('recovered'); }
      expect(await viewOf(world, n), `${n}: nothing unlisted from the wire`).toEqual([]);
    }
  }, 900_000);
});

describe('a copy the store quarantined', () => {
  it('is reported once and its verdict kept: the next start does not count it as unlisted or hold it against anyone\'s allowance', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r7-quarantine');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const X = Buffer.alloc(32, 0x33);
    await dev.store.forkVersion(vl, 3, X); await dev.store.append(X, 0, 3, lineSet(2, 'lost', 3)); await dev.store.setAsideDamaged(X);
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    expect(world.devs.B.rep.counters()['orphan-quarantined'] ?? 0, 'reported once at the first start').toBe(1);
    expect(Object.keys(world.devs.B.rep.counters()).some((k) => k.startsWith('failure:a-chat-copy-in-the-store-is-quarantined')), 'a failure reported to the log also leaves a counter').toBe(true);
    await down(world, 'B'); await world.restart('B'); await world.elapse(60_000, 10_000, true);
    expect(world.devs.B.rep.counters()['orphan-quarantined'] ?? 0, 'not reported again').toBe(0);
    expect((await world.devs.B.rep.status(V)).unlistedCopies, 'not an unlisted copy').toBeUndefined();
    expect(await viewOf(world, 'B'), 'and not in the view').toEqual([]);
  }, 900_000);
});
