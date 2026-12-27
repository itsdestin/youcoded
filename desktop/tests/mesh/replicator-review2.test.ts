// Independent review 2 (2026-11-26): every repro that can be written against the reviewed API is here first, and fails on dac35c342.
// (The tests of the NEW API surface, such as expected-head appends and rooted ids, are added further down this file with the fixes.)
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { dropLockAsIfProcessDied } from '../../src/main/mesh/store/lock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repWorld, wireId, lineSet, CHAT, type World } from './replicator-world';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const st = async (world: World, n: string, v: Buffer): Promise<string> => { const s = await world.devs[n].rep.status(v); return `${s.state}${s.reason ? `(${s.reason})` : ''}`; };
const headOf = async (world: World, n: string, v: Buffer) => world.devs[n].store.head(await world.local(n, v));
/** Copy folders of one device (`store`, `replicator`, `witness`) aside, and put them back later. */
const snap = (world: World, n: string, ks: string[], to: string): void => { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(to, { recursive: true }); for (const k of ks) if (fs.existsSync(nodePath.join(world.dirs[n], k))) fs.cpSync(nodePath.join(world.dirs[n], k), nodePath.join(to, k), { recursive: true }); };
const restore = (world: World, n: string, ks: string[], from: string): void => {
  for (const k of ks) { fs.rmSync(nodePath.join(world.dirs[n], k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(from, k))) fs.cpSync(nodePath.join(from, k), nodePath.join(world.dirs[n], k), { recursive: true }); }
  dropLockAsIfProcessDied(nodePath.join(world.dirs[n], 'store'));
};
const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); await world.devs[n].link.stop(); await world.devs[n].store.close(); };

/** A writes 5, backs up its folders, writes 5 more (B holds 10), then A goes down and `what` is put back from the backup; B is unreachable while A comes back and appends at once. */
async function restoredWriter(what: string[], tweak?: (world: World) => void): Promise<{ world: World; V: Buffer; result: string }> {
  const world = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); w = world;
  const V = wireId(`r2-${what.join('+')}-${Math.random()}`);
  await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
  snap(world, 'A', ['store', 'replicator', 'witness'], nodePath.join(world.dirs.A, '..', `bk-${nodePath.basename(world.dirs.A)}`));
  await world.append('A', V, lineSet(5, 'mid', 5)); await world.settle();
  await down(world, 'A');
  restore(world, 'A', what, nodePath.join(world.dirs.A, '..', `bk-${nodePath.basename(world.dirs.A)}`)); tweak?.(world);
  world.devs.B.carrier.passFilter = () => 'drop';
  await world.restart('A', { graceful: false });
  const result = await world.append('A', V, lineSet(1, 'NEW', 5)).then((x) => `accepted ${x.lines}`, (e) => `refused ${String(e)}`);
  world.devs.B.carrier.passFilter = null;
  return { world, V, result };
}

describe('the writer never says "saved" for an append past a lost tail', () => {
  it('store AND replicator folder both put back (a restore of the mesh data), the peer unreachable: refused by name, nothing forks', async () => {
    const { world, V, result } = await restoredWriter(['store', 'replicator']);
    expect(result).toMatch(/refused .*writer-behind-own-signed-head/);
    await world.elapse(120_000, 10_000);
    expect((await headOf(world, 'B', V)).lines).toBe(10);
    expect(await st(world, 'A', V)).not.toMatch(/^faulted/);
    expect(await st(world, 'B', V)).not.toMatch(/^faulted/);
  });
  it('the own record cut short by rot while the store is rolled back: refused by name, never read as "no record"', async () => {
    const { result } = await restoredWriter(['store'], (world) => { const d = nodePath.join(world.dirs.A, 'replicator', 'own'); for (const f of fs.readdirSync(d)) { const p = nodePath.join(d, f); fs.writeFileSync(p, fs.readFileSync(p).subarray(0, 39)); } });
    expect(result).toMatch(/refused .*writer-/);
  });
  it('both own records damaged, the store intact: the writer runs on the store head plus the peer gate, counted and named, and its records are rewritten (never a permanent refusal)', async () => {
    w = await repWorld(['A'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r2-trunc-both');
    await world.create('A', V); await world.append('A', V, lineSet(4)); await down(world, 'A');
    for (const d of [nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')]) for (const f of fs.readdirSync(d)) { const p2 = nodePath.join(d, f); fs.writeFileSync(p2, fs.readFileSync(p2).subarray(0, 39)); }
    await world.restart('A');
    const r = await world.append('A', V, lineSet(1, 'n', 4));
    expect(r).toMatchObject({ lines: 5, result: 'saved' });
    expect(world.devs.A.rep.counters()['writer-own-records-unusable']).toBeGreaterThanOrEqual(1);
    const { OwnRecords } = await import('../../src/main/mesh/replicator/own-record');
    const ev = await new OwnRecords(realFs, nodePath.join(world.dirs.A, 'replicator', 'own'), nodePath.join(world.dirs.A, 'witness')).read(V, false);
    expect(ev.effective?.lines).toBe(5); // both records were rewritten from the store head
  });
  it('everything on the writer put back (store, replicator and witness) while a peer is reachable: the first seconds are a named wait, then a named refusal, then the lines come back and writing resumes', async () => {
    const world = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); w = world; const V = wireId('r2-whole');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    const bk = nodePath.join(world.dirs.A, '..', 'bk-whole'); snap(world, 'A', ['store', 'replicator', 'witness'], bk);
    const ten = [...lineSet(5, 'old'), ...lineSet(5, 'mid', 5)]; void ten;
    await world.append('A', V, lineSet(5, 'mid', 5)); await world.settle();
    const keep = await world.readAll('B', V);
    await down(world, 'A'); restore(world, 'A', ['store', 'replicator', 'witness'], bk);
    await world.restart('A', { graceful: false });
    const first = await world.append('A', V, lineSet(1, 'NEW', 5)).then(() => 'accepted', (e) => String(e));
    expect(first).toMatch(/writer-waiting-for-peers|writer-behind/);
    await world.settle();
    await world.elapse(60_000, 10_000);
    expect(await world.readAll('A', V)).toEqual(keep); // the lines came back from the peer first
    await world.append('A', V, lineSet(1, 'NEW', 10));
    await world.elapse(30_000, 10_000);
    expect((await headOf(world, 'B', V)).lines).toBe(11);
    expect(await st(world, 'B', V)).not.toMatch(/^faulted/);
  });
});

describe('a device that knows its copy is damaged acknowledges only what it can vouch for', () => {
  it('B rotted in the middle, then the writer pushes 5 lines: B\'s first acknowledgement vouches for less than its head', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, stallMs: 600_000 }); const world = w; const V = wireId('r2-ack');
    await world.create('A', V); await world.append('A', V, lineSet(40, 'base')); await world.settle();
    const bl = await world.local('B', V);
    await down(world, 'B');
    const body = nodePath.join(world.dirs.B, 'store', 'versions', bl.toString('hex'), 'body-0000000000000000.bin');
    const raw = fs.readFileSync(body); raw[Math.floor(raw.length / 2)] ^= 0xff; fs.writeFileSync(body, raw);
    await world.restart('B');
    world.devs.B.carrier.passFilter = () => 'drop'; // nothing B says reaches A, so B cannot ask for a repair: what B SENDS is captured before it is encrypted
    await world.devs.B.rep.reportCorrupt(V);
    await vi.waitFor(async () => expect((await world.devs.B.store.head(bl)).damagedFromLine).not.toBeNull()); // B has found its damage before the push comes
    const sent: number[] = []; const link = world.devs.B.link; const orig = link.sendLive.bind(link);
    link.sendLive = ((f: Parameters<typeof orig>[0]) => { if (f.kind === KIND_ACK) sent.push((f.body as { lines: number }).lines); return orig(f); }) as typeof orig;
    await world.append('A', V, lineSet(5, 'push', 40)); await world.settle();
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0)); // B did answer the push
    // the FIRST answer, given while B's copy is still damaged, vouches for less than 40 (B's head is 40 lines but its bytes are damaged from the middle). Later answers, after B has recopied the chain, may rightly say 45.
    expect(sent[0]).toBeLessThan(40);
    world.ids.B.deviceId.toString('hex');
  });
});

describe('lines a device holds but cannot sign for are recoverable and never a calm picture', () => {
  it('the writer and C lose lines 15..22, A holds them but its signed points are older: the writer takes its own lines back from A', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 30_000 }); const world = w; const V = wireId('r2-strand');
    await world.create('B', V); await world.append('B', V, lineSet(15, 'a')); await world.settle(); await world.elapse(40_000, 10_000);
    for (const n of ['A', 'B', 'C']) snap(world, n, ['store', 'replicator', 'witness'], nodePath.join(world.dirs[n], '..', `bk-${nodePath.basename(world.dirs[n])}`));
    await world.append('B', V, lineSet(7, 'b', 15)); await world.settle(); await world.elapse(40_000, 10_000);
    const all = await world.readAll('A', V);
    for (const n of ['A', 'B', 'C']) await down(world, n);
    const bk = (n: string): string => nodePath.join(world.dirs[n], '..', `bk-${nodePath.basename(world.dirs[n])}`);
    restore(world, 'A', ['replicator'], bk('A'));
    restore(world, 'B', ['store'], bk('B'));
    restore(world, 'C', ['store', 'replicator'], bk('C'));
    for (const n of ['A', 'B', 'C']) await world.restart(n, { graceful: false });
    await world.elapse(400_000, 10_000);
    expect(await world.readAll('B', V)).toEqual(all);
    expect(await world.readAll('C', V)).toEqual(all);
  });
  it('a puller whose only candidate keeps answering "unavailable" ends in stuck(no-peer-can-serve), not in a calm comparing', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 30_000, stallMs: 5_000 }); const world = w; const V = wireId('r2-stuck');
    await world.create('B', V); await world.append('B', V, lineSet(6)); await world.settle(); await world.elapse(40_000, 10_000);
    const bkA = nodePath.join(world.dirs.A, '..', 'bk-stuckA'); snap(world, 'A', ['replicator'], nodePath.join(bkA));
    await world.append('B', V, lineSet(4, 'b', 6)); await world.settle(); await world.elapse(40_000, 10_000);
    // C forgets everything; A keeps the lines but loses its newer signed points; the writer B is gone: A is the only device C can ask
    await down(world, 'A'); await down(world, 'C'); await down(world, 'B');
    restore(world, 'A', ['replicator'], bkA);
    fs.rmSync(nodePath.join(world.dirs.C, 'store'), { recursive: true, force: true }); fs.rmSync(nodePath.join(world.dirs.C, 'replicator'), { recursive: true, force: true });
    await world.restart('A', { graceful: false }); await world.restart('C', { graceful: false });
    world.devs.B.carrier.setOnline(false);
    await world.elapse(300_000, 10_000);
    await vi.waitFor(async () => expect(await st(world, 'C', V)).toBe('stuck(no-peer-can-serve)'));
  });
});

describe('a replicator folder older than the store never lets a peer replace an endorsed copy', () => {
  it('B keeps its endorsed 6 lines when its replicator folder is put back and a contradicting writer-signed history arrives (and is taken off the fault once the writer, which holds exactly those lines, says so)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r2-endorse');
    await world.create('A', V); await world.settle();
    const bk = nodePath.join(world.dirs.B, '..', 'bk-endorse'); snap(world, 'B', ['replicator'], bk);
    await world.append('A', V, lineSet(6, 'old')); await world.settle();
    const keep = await world.readAll('B', V);
    await down(world, 'B'); restore(world, 'B', ['replicator'], bk); await world.restart('B', { graceful: false });
    // the writer's key signs another history for the same id (it forked itself); delivered to B straight away
    const { headMessage, linesBody, KIND_LINES } = await import('../../src/main/mesh/replicator/wire');
    const { chainStep, defaultChainSeeds } = await import('../../src/main/mesh/store');
    const { signWith } = await import('../../src/main/mesh/crypto/identity');
    const { chatGroup } = await import('../../src/main/mesh/replicator/ctx');
    const other = lineSet(7, 'FORK'); const seed = defaultChainSeeds({ chatId: CHAT, version: new Uint8Array(), segment: 0 }).raw;
    const ch = other.reduce((h, l) => chainStep(h, l), seed);
    await world.devs.A.link.sendDurable({ group: chatGroup(world.setId, CHAT), kind: KIND_LINES, line: true, to: world.ids.B.deviceId, body: linesBody({ version: V, from: 0, lines: other, head: { lines: 7, hash: ch, sig: signWith(world.ids.A, headMessage(V, 7, ch)) } }) });
    await world.elapse(30_000, 10_000);
    expect(await world.readAll('B', V)).toEqual(keep);
    expect(await st(world, 'B', V)).not.toMatch(/faulted/); // (its lines are untouched; the fault was stale because the writer's current history IS this copy)
  });
});

// ---------------------------------------------------------------- the new API surface (written with the fixes)
import { randomBytes } from 'node:crypto';
import { realFs } from '../../src/main/mesh/store/fsio';
import { deriveRootId } from '../../src/main/mesh/replicator/directory';
import { GROUP_LIVE, headsBodyOf, introBodyOf, introMessage, KIND_ACK, KIND_HEADS, KIND_INTRO } from '../../src/main/mesh/replicator/wire';
import { signWith } from '../../src/main/mesh/crypto/identity';

describe('a root version id is bound to its writer', () => {
  it('a paired device announcing someone else\'s id as its own is dropped on its face: no conflict, no fault, the writer keeps writing, and every honest device agrees', async () => {
    w = await repWorld(['A', 'B', 'C'], { bound: true, discoveryMs: 600_000 }); const world = w;
    const nonce = randomBytes(16); const V = deriveRootId(world.setId, CHAT, world.ids.A.deviceId, nonce);
    await world.devs.A.rep.createVersion({ version: V, chatId: CHAT, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, nonce });
    await world.settle();
    // B names itself the writer of A's id
    const evil = { version: V, chatId: CHAT, runtime: 'claude-code' as const, parent: null, forkLine: null, forkHash: null, token: null, writer: world.ids.B.deviceId, nonce: randomBytes(16) };
    const sig = signWith(world.ids.B, introMessage(evil));
    world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: introBodyOf({ ...evil, sig }) });
    await world.settle();
    for (const n of ['A', 'C']) { expect(world.devs[n].rep.counters()['intro-bad-root-id']).toBeGreaterThanOrEqual(1); expect(await st(world, n, V)).not.toMatch(/^faulted/); }
    await world.append('A', V, lineSet(3)); await world.settle();
    expect((await headOf(world, 'C', V)).lines).toBe(3);
  });
  it('a root id that does not match its writer and nonce is never accepted, even with no earlier announcement (the id cannot be chosen freely)', async () => {
    w = await repWorld(['A', 'B'], { bound: true, discoveryMs: 600_000 }); const world = w;
    const V = wireId('free-choice'); const nonce = randomBytes(16);
    const d = { version: V, chatId: CHAT, runtime: 'claude-code' as const, parent: null, forkLine: null, forkHash: null, token: null, writer: world.ids.B.deviceId, nonce };
    world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: introBodyOf({ ...d, sig: signWith(world.ids.B, introMessage(d)) }) });
    await world.settle();
    expect(world.devs.A.rep.counters()['intro-bad-root-id']).toBeGreaterThanOrEqual(1);
    expect(world.devs.A.rep.versions().some((x) => x.equals(V))).toBe(false);
  });
  it('a bound root works end to end, and a takeover child still forks from it', async () => {
    w = await repWorld(['A', 'B'], { bound: true, discoveryMs: 600_000 }); const world = w;
    const nonce = randomBytes(16); const V = deriveRootId(world.setId, CHAT, world.ids.A.deviceId, nonce);
    await world.devs.A.rep.createVersion({ version: V, chatId: CHAT, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, nonce });
    await world.append('A', V, lineSet(4)); await world.settle();
    expect((await headOf(world, 'B', V)).lines).toBe(4);
  });
});

describe('appendLocal after a failure that left the lines durable', () => {
  it('an expected head makes a retry safe: the same lines are never appended twice, a moved head is refused by name', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r2-exp');
    await world.create('A', V); const first = await world.append('A', V, lineSet(3));
    const again = await world.append('A', V, lineSet(2, 'x', 3), { lines: first.lines, hash: first.hash });
    expect(again.result).toBe('saved');
    const retry = await world.append('A', V, lineSet(2, 'x', 3), { lines: first.lines, hash: first.hash }); // the caller never heard the answer and asks again
    expect(retry).toMatchObject({ lines: 5, result: 'already-saved' });
    expect((await headOf(world, 'A', V)).lines).toBe(5);
    await expect(world.append('A', V, lineSet(2, 'y', 3), { lines: first.lines, hash: first.hash })).rejects.toThrow(/writer-head-moved/);
    await expect(world.append('A', V, lineSet(1, 'z', 5), { lines: 5, hash: 'ab'.repeat(32) })).rejects.toThrow(/writer-head-moved/);
  });
  it('lines durable but the own record could not be written to both places: a distinct named result, nothing announced, a named status, and the retry saves it without a second copy', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r2-pending');
    await world.create('A', V); const first = await world.append('A', V, lineSet(2));
    await world.settle();
    fs.rmSync(nodePath.join(world.dirs.A, 'witness'), { recursive: true, force: true }); fs.writeFileSync(nodePath.join(world.dirs.A, 'witness'), 'in the way'); // the witness folder cannot be made
    const r = await world.append('A', V, lineSet(2, 'p', 2), { lines: first.lines, hash: first.hash });
    expect(r.result).toBe('durable-not-recorded');
    expect(await st(world, 'A', V)).toBe('stuck(own-record-not-saved)');
    await world.elapse(5_000, 1_000);
    expect((await headOf(world, 'B', V)).lines).toBe(2); // nothing was announced
    fs.rmSync(nodePath.join(world.dirs.A, 'witness'), { force: true });
    const ok = await world.append('A', V, lineSet(2, 'p', 2), { lines: first.lines, hash: first.hash });
    expect(ok).toMatchObject({ lines: 4, result: 'already-saved' });
    await world.settle();
    expect((await headOf(world, 'B', V)).lines).toBe(4);
    expect((await headOf(world, 'A', V)).lines).toBe(4);
  });
  it('a store step that gave up (store-call-blocked) is cleared and shows the true count once the store answers', async () => {
    w = await repWorld(['A'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r2-late');
    await world.create('A', V); await world.append('A', V, lineSet(3));
    // WHY the ceiling is made tiny only after the setup, not when the world is built: the setup steps (create, append, the restarts) are ordinary steps, and on a busy machine they outlast a tiny ceiling and are refused as `store-call-blocked` before the test has begun (a full-suite run failed exactly so). Only the held step may meet the tiny ceiling.
    await world.devs.A.rep.idle(); world.setStepLimit(150);
    const real = world.devs.A.store.head.bind(world.devs.A.store); const holds: Array<() => void> = []; const h3 = await real(await world.local('A', V)); // (an append is a step that is given up at the ceiling; a repair step is waited for, review 4)
    world.devs.A.store.head = (async (id: Buffer) => { await new Promise<void>((r) => { holds.push(r); }); return real(id); }) as typeof world.devs.A.store.head;
    await expect(world.devs.A.rep.appendLocal(V, lineSet(1, 'x', 3), { lines: 3, hash: h3.hash })).rejects.toThrow(/store-call-blocked/);
    expect(await st(world, 'A', V)).toBe('stuck(store-call-blocked)'); world.setStepLimit(undefined);
    world.devs.A.store.head = real; for (const r of holds) r();
    await vi.waitFor(async () => expect(await st(world, 'A', V)).not.toMatch(/^stuck/));
    expect((await world.devs.A.rep.status(V)).lines).toBe(4); // the append that was given up at the ceiling finished once the store answered: the true count
  });
});

describe('claims of a peer that cannot be backed', () => {
  async function liar(): Promise<{ world: World; V: Buffer; say: (lines: number) => void }> {
    const world = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); w = world; const V = wireId('r2-liar');
    await world.create('A', V); await world.append('A', V, lineSet(3)); await world.settle();
    world.devs.B.rep.stop(); // only the lies of B's link now
    const say = (lines: number): void => { world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines, hash: Buffer.alloc(32, 7), conversationHash: Buffer.alloc(32), stamp: 1, state: 'ok' }] }) }); };
    return { world, V, say };
  }
  it('a claim of more lines shows a named reason that names the device, not a calm pulling', async () => {
    const { world, V, say } = await liar(); say(50); await world.settle();
    await expect(world.append('A', V, lineSet(1, 'n', 3))).rejects.toThrow(/writer-behind-peer-holds-more|writer-diverged/);
    expect(await st(world, 'A', V)).toMatch(/peer-claims-more [0-9a-f]{8}/);
  });
  it('a claim that is refreshed for ten minutes and never backed by a batch stops blocking the writer, counted and named', async () => {
    const { world, V, say } = await liar();
    for (let i = 0; i < 14; i++) { say(50 + i); await world.elapse(60_000, 20_000); }
    await world.append('A', V, lineSet(1, 'n', 3));
    expect(world.devs.A.rep.counters()['claim-discounted']).toBeGreaterThanOrEqual(1);
    expect(await st(world, 'A', V)).toMatch(/peer-claim-discounted/);
  });
  const claimer = async (name: string): Promise<{ world: World; V: Buffer; claim: () => void }> => {
    const world = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); w = world; const V = wireId(name);
    await world.create('A', V); await world.append('A', V, lineSet(3)); await world.settle();
    world.devs.A.rep.stop();   // (on the connection, saying it has more, and never sending or refusing)
    return { world, V, claim: () => { world.devs.A.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 9, hash: Buffer.alloc(32, 7), conversationHash: Buffer.alloc(32), stamp: 1, state: 'ok' }] }) }); } };
  };
  it('a device that is on, claims lines and never sends them stops being waited for after ten minutes', async () => {
    const { world, V, claim } = await claimer('r2-faulty');
    for (let i = 0; i < 8; i++) { claim(); await world.elapse(60_000, 20_000); }
    expect(await st(world, 'B', V)).toMatch(/^pulling/);
    for (let i = 0; i < 5; i++) { claim(); await world.elapse(60_000, 20_000); }
    expect(await st(world, 'B', V)).toMatch(/^stuck\(claimed-lines-never-sent/);
  }, 120_000);
  it('a device back after half an hour is waited for afresh', async () => {
    const { world, V, claim } = await claimer('r2-back');
    claim(); await world.elapse(30 * 60_000, 60_000, true);
    claim(); await world.elapse(5_000, 1_000, true);
    expect(await st(world, 'B', V)).toMatch(/^pulling/);
  }, 120_000);
  it('a chat still waiting its turn here after ten minutes is being fetched, not stopped', async () => {
    const { world, V, claim } = await claimer('r2-queued');
    vi.spyOn(world.devs.B.link.budget, 'hasMessageRoom').mockReturnValue(false);
    for (let i = 0; i < 13; i++) { claim(); await world.elapse(60_000, 20_000); }
    expect(await st(world, 'B', V)).toBe('pulling');
  }, 120_000);
  it('a device that comes and goes, claiming the same lines, stops blocking the writer after ten minutes all the same', async () => {
    const { world, V, say } = await liar(); say(50); await world.settle();
    const b = world.devs.B.carrier; const there = async (on: boolean) => { b.setOnline(on); b.announcePresence(); await world.settle(); };
    for (let i = 0; i < 4; i++) { await there(false); await world.elapse(3 * 60_000, 60_000); await there(true); say(50); await world.settle(); }
    await world.append('A', V, lineSet(1, 'n', 3));
    expect(world.devs.A.rep.counters()['claim-discounted']).toBeGreaterThanOrEqual(1);
  });
  it('a list with more unknown chats than can be asked about at once has the rest asked for at a later list (none is marked as asked when its ask was held back)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 6_000_000 }); const world = w;
    world.devs.B.rep.stop();
    const heads = Array.from({ length: 90 }, () => ({ version: randomBytes(32), lines: 1, hash: randomBytes(32), conversationHash: Buffer.alloc(32), stamp: 1, state: 'ok' as const }));
    const list = (): void => { world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, body: headsBodyOf({ page: 0, of: 1, ask: false, heads }) }); };
    list(); await world.settle();
    const first = world.devs.A.rep.stateSizes().introAsked;
    expect(first).toBeLessThan(90);
    for (let i = 0; i < 2; i++) { await world.elapse(61_000, 61_000); list(); await world.settle(); }
    expect(world.devs.A.rep.stateSizes().introAsked).toBe(90);
  }, 600_000);
});

describe('setting up many versions lists the store once', () => {
  it('the whole-store listing runs once for the first touch of every registered version, not once per version (1,000 versions took 96 s when it was once per version, 0.7 s now)', async () => {
    w = await repWorld(['A'], { discoveryMs: 600_000 }); const world = w; const vs: Buffer[] = [];
    for (let i = 0; i < 40; i++) { const v = randomBytes(32); vs.push(v); await world.devs.A.rep.createVersion({ version: v, chatId: `claude-code:chat-${i}`, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null }); }
    await down(world, 'A'); await world.restart('A', { start: false }); // the replicator is made but not started: its start-up adopts every version, and that is part of what is counted
    const real = world.devs.A.store.listVersions.bind(world.devs.A.store); let calls = 0;
    world.devs.A.store.listVersions = (async () => { calls++; return real(); }) as typeof world.devs.A.store.listVersions;
    await world.devs.A.rep.start(); await world.devs.A.rep.idle();
    for (const v of vs) await world.devs.A.rep.localId(v);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(1);
  });
});

it('a chat still waiting its turn to be asked for is being fetched, not kept up', async () => {
  w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
  const all = Array.from({ length: 120 }, (_, i) => wireId(`r2-queue-${i}`));
  for (const v of all) await world.create('A', v);
  await world.settle();
  world.devs.B.carrier.setOnline(false); world.hub.holdFilter = () => 'drop';   // (only the lists travel: every line must be asked for)
  for (const v of all) await world.append('A', v, lineSet(3));
  world.devs.B.carrier.setOnline(true); world.devs.A.rep.hello(); world.devs.B.rep.hello();
  const wrong: string[] = [];
  for (let i = 0; i < 100; i++) {
    await world.elapse(200, 100, true);
    for (const v of all) {
      const claimed = Math.max(0, ...world.devs.B.rep.peerView(v).map((p) => p.lines));
      const s = await world.devs.B.rep.status(v);
      if (claimed > s.lines && (s.state === 'comparing' || s.state === 'in-sync')) wrong.push(s.state);
    }
  }
  expect(wrong).toEqual([]);
}, 170_000);
