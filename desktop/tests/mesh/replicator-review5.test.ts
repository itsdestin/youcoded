// Review 5 findings, one directed test each (reviewer's repros d1..d5 re-built on the project's own world). Every test here failed on d13a17f85.
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repWorld, wireId, lineSet, line, CHAT, type World } from './replicator-world';
import { KIND_INTRO, KIND_LINES, KIND_NAK, KIND_WANT, KIND_HEADS, GROUP_LIVE, headMessage, headsBodyOf, introBodyOf, introMessage, linesBody, nakBodyOf, parseWantBody, wantBodyOf } from '../../src/main/mesh/replicator/wire';
import { chainStep, unhex } from '../../src/main/mesh/store/chain';
import { defaultChainSeeds } from '../../src/main/mesh/store';
import { SignedHeads } from '../../src/main/mesh/replicator/signed-heads';
import { realFs } from '../../src/main/mesh/store/fsio';
import { signWith } from '../../src/main/mesh/crypto/identity';
import { StoreError } from '../../src/main/mesh/store';
import { incarnationId } from '../../src/main/mesh/replicator/idmap';
import { chatGroup } from '../../src/main/mesh/replicator/ctx';
import { deriveRootId } from '../../src/main/mesh/replicator/directory';
import { MAX_ANNOUNCED_PER_DEVICE } from '../../src/main/mesh/replicator/budget';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w?.cleanup(); w = null; });

const down = async (world: World, n: string): Promise<void> => { await world.devs[n].rep.idle(); world.devs[n].rep.stop(); world.devs[n].link.stop(); await world.devs[n].store.close(); };
const KS = ['store', 'replicator', 'witness'];
const snap = (world: World, n: string, to: string): void => { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(to, { recursive: true }); for (const k of KS) if (fs.existsSync(nodePath.join(world.dirs[n], k))) fs.cpSync(nodePath.join(world.dirs[n], k), nodePath.join(to, k), { recursive: true }); };
const restore = (world: World, n: string, from: string, parts: string[] = KS): void => {
  for (const k of parts) { fs.rmSync(nodePath.join(world.dirs[n], k), { recursive: true, force: true }); if (fs.existsSync(nodePath.join(from, k))) fs.cpSync(nodePath.join(from, k), nodePath.join(world.dirs[n], k), { recursive: true }); }
  // (a put-back store carries the lock of the process that was running when it was copied: make it a dead one's, as a real restore after a crash would)
  const lp = nodePath.join(world.dirs[n], 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
};
export const textOf = async (world: World, n: string, v: Buffer): Promise<string[]> => (await world.readAll(n, v)).map((l) => l.toString());

const seed0 = (): Buffer => defaultChainSeeds({ chatId: CHAT, version: new Uint8Array(), segment: 0 }).raw;

/** Every line of every version a device lists, as text. */
const listedLines = async (world: World, n: string): Promise<Set<string>> => { const out = new Set<string>(); for (const v of world.devs[n].rep.versions()) for (const l of await world.readAll(n, v).catch(() => [])) out.add(l.toString()); return out; };

describe('a second version whose announcement every holder lost is recovered, not only counted', () => {
  // The reviewer's deterministic repro: A writes, B's replicator folder and A's profile are snapshotted, A writes more, A goes back and writes 4 NEW lines alone, A and B meet (the self-fork moves the NEW lines to
  // a second version both hold), then B's replicator folder is put back (the announcement gone there) and A's whole profile is put back (the second version gone there): B's store alone holds the 4 lines.
  const build = async (): Promise<{ world: World; V: Buffer; acked: string[] }> => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-orphan'); const acked: string[] = [];
    const say = async (ls: Buffer[]): Promise<void> => { const r = await world.append('A', V, ls); expect(['saved', 'already-saved']).toContain(r.result); acked.push(...ls.map(String)); };
    await world.create('A', V); await say(lineSet(5, 'old')); await world.settle();
    const sA = nodePath.join(world.dirs.A, '..', 'r5-orphan-sA'); const sB = nodePath.join(world.dirs.B, '..', 'r5-orphan-sB'); snap(world, 'A', sA); snap(world, 'B', sB);
    await say(lineSet(3, 'mid', 5)); await world.settle();
    world.devs.B.carrier.setOnline(false);
    await down(world, 'A'); restore(world, 'A', sA); await world.restart('A'); await world.elapse(8_000, 1_000, true);
    await say(lineSet(4, 'NEW', 5));
    world.devs.B.carrier.setOnline(true); await world.elapse(300_000, 10_000, true);
    await down(world, 'B'); restore(world, 'B', sB, ['replicator']); await world.restart('B');
    await down(world, 'A'); restore(world, 'A', sA); await world.restart('A');
    return { world, V, acked };
  };

  it('the four lines the user was told were saved are listed again, by both devices, as a second version labelled as recovered by the device that held them', async () => {
    const { world, V, acked } = await build();
    await world.elapse(600_000, 10_000, true);
    const newLines = acked.filter((l) => /NEW \d/.test(l));
    for (const n of ['A', 'B']) { const have = await listedLines(world, n); for (const l of newLines) expect(have.has(l), `${n} lists ${l.slice(0, 40)}`).toBe(true); }
    const rec = world.devs.B.rep.versions().filter((x) => { const d = world.devs.B.rep.describe(x); return !!d?.token && d.token.startsWith(`${world.ids.B.deviceId.toString('hex')}:recovered:`); });
    expect(rec.length, 'one recovered version, made by B').toBe(1);
    expect(world.devs.B.rep.describe(rec[0])?.parent?.equals(V)).toBe(true);
    expect(world.devs.A.rep.describe(rec[0])?.writer.equals(world.ids.B.deviceId), 'A lists it as written by B').toBe(true);
  }, 900_000);

  it('another restart of the holder, and of the other device, makes no further version', async () => {
    const { world } = await build();
    await world.elapse(600_000, 10_000, true);
    const count = (n: string): number => world.devs[n].rep.versions().length;
    const before = [count('A'), count('B')];
    for (const n of ['B', 'A', 'B']) { await down(world, n); await world.restart(n); await world.elapse(120_000, 10_000, true); }
    expect([count('A'), count('B')], 'versions listed before and after three more restarts').toEqual(before);
    const c = world.devs.B.rep.counters();
    expect(c['orphan-represented'] ?? 0, 'the copy is recognised as already listed').toBeGreaterThanOrEqual(1);
    expect(c['orphan-recovered'] ?? 0, 'and not recovered again').toBe(0);
  }, 900_000);

  it('a recovered version left half copied by an interrupted start is finished into the SAME version at the next start, not duplicated', async () => {
    const { world, V } = await build();
    await world.elapse(120_000, 10_000, true);
    // put B back to the half-way state: the recovered version announced and made, only its fork prefix copied
    const recAll = world.devs.B.rep.versions().filter((x) => (world.devs.B.rep.describe(x)?.token ?? '').includes(':recovered:'));
    expect(recAll.length).toBe(1);
    const d = world.devs.B.rep.describe(recAll[0]); const tokenRec = d?.token as string; const p = d?.forkLine as number;
    await down(world, 'B');
    const wLocal = (await import('../../src/main/mesh/replicator/idmap')).incarnationId(recAll[0], 0).toString('hex'); fs.rmSync(nodePath.join(world.dirs.B, 'store', 'versions', wLocal), { recursive: true, force: true });   // its copy gone (the announcement stays, so the start makes a new, empty-past-the-prefix copy: the state an interrupted copy leaves)
    await world.restart('B');
    await world.elapse(300_000, 10_000, true);
    const rec = world.devs.B.rep.versions().filter((x) => (world.devs.B.rep.describe(x)?.token ?? '').includes(':recovered:'));
    expect(rec.length, 'still one recovered version after the start that had to redo it').toBe(1);
    expect(world.devs.B.rep.describe(rec[0])?.token).toBe(tokenRec);
    expect(p).toBeGreaterThan(0); void V;
  }, 900_000);

  it('a lost copy whose own parent is also a lost copy is attached to the nearest listed chat, carrying all its lines', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-orphan-chain');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    await down(world, 'B');
    const dev = await world.restart('B', { graceful: true, start: false });
    const vl = (await world.localOf('B', V)) as Buffer; const X1 = randomBytes(32); const X2 = randomBytes(32);
    await dev.store.forkVersion(vl, 3, X1); await dev.store.append(X1, 0, 3, lineSet(2, 'first', 3));
    await dev.store.forkVersion(X1, 5, X2); await dev.store.append(X2, 0, 5, lineSet(2, 'second', 5));
    await dev.rep.start(); await world.elapse(300_000, 10_000, true);
    const rec = world.devs.B.rep.versions().filter((x) => (world.devs.B.rep.describe(x)?.token ?? '').includes(':recovered:'));
    expect(rec.length, 'the deepest copy is recovered (it carries the lines of the one above it)').toBeGreaterThanOrEqual(1);
    const texts = await Promise.all(rec.map((x) => textOf(world, 'B', x)));
    expect(texts.some((t) => t.some((l) => /second 6/.test(l)) && t.some((l) => /first 3/.test(l)))).toBe(true);
    expect((await listedLines(world, 'A')).size).toBeGreaterThan(0); void down;
  }, 900_000);

  it('until it is recovered the chat\'s own status says that a copy of it is not listed', async () => {
    const { world, V } = await build();
    const st = await world.devs.B.rep.status(V); const done = world.devs.B.rep.counters()['orphan-recovered'] ?? 0;
    expect(world.devs.B.rep.counters()['orphan-store-versions'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(st.unlistedCopies !== undefined || done > 0, 'the status carries the count of unlisted copies, or the copy is already recovered').toBe(true);
  }, 900_000);
});

describe('what a hostile device may cost this device in disk', () => {
  it('the allowance of announced versions per device does not start again from nothing when the replicator folder is wiped: the copies it left in the store are held against the allowance', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    const sent: Array<ReturnType<typeof introBodyOf>> = [];
    const flood = async (from: number, n: number, tag: string, again?: typeof sent): Promise<void> => {
      if (again) { for (let i = 0; i < again.length; i++) { world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: again[i] }); if (i % 100 === 99) await world.settle(60_000); } await world.settle(60_000); return; }
      for (let i = from; i < from + n; i++) {
        const d = { version: deriveRootId(world.setId, `${tag}-${i}`, world.ids.B.deviceId, randomBytes(16)), chatId: `${tag}-${i}`, runtime: 'claude-code' as const, parent: null, forkLine: null, forkHash: null, token: null, writer: world.ids.B.deviceId };
        const body = introBodyOf({ ...d, sig: signWith(world.ids.B, introMessage(d)) }); if (tag === 'one') sent.push(body);
        world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body });
        if (i % 100 === 99) await world.settle(60_000);
      }
      await world.settle(60_000);
    };
    await flood(0, MAX_ANNOUNCED_PER_DEVICE, 'one');
    expect(world.devs.A.rep.versions().length).toBe(MAX_ANNOUNCED_PER_DEVICE);
    await down(world, 'A'); fs.rmSync(nodePath.join(world.dirs.A, 'replicator'), { recursive: true, force: true });       // the folder is wiped, the store keeps what the device wrote there
    const dev = await world.restart('A'); void dev;
    expect((await world.devs.A.store.listVersions()).length, 'the store still holds the copies').toBeGreaterThan(MAX_ANNOUNCED_PER_DEVICE / 2);
    await flood(MAX_ANNOUNCED_PER_DEVICE, 200, 'two');
    expect(world.devs.A.rep.versions().length, 'announced versions known after the wipe and a second flood').toBeLessThan(100);
    expect(world.devs.A.rep.counters()['intro-over-budget'] ?? 0).toBeGreaterThanOrEqual(100);
    // the announcements the device made BEFORE the wipe, taught again (as honest peers do), are taken: their folders are already on this disk and cost nothing new
    await flood(0, 0, 'one', sent);
    expect(world.devs.A.rep.versions().length, 'the old announcements are known again').toBeGreaterThanOrEqual(MAX_ANNOUNCED_PER_DEVICE * 0.9);
  }, 900_000);
});

describe('copies the device itself wrote, taught again after a wipe', () => {
  it('stop being held against the allowance once taught: room is left for new announcements', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w;
    const mk = (tag: string, i: number): ReturnType<typeof introBodyOf> => { const d = { version: deriveRootId(world.setId, `${tag}-${i}`, world.ids.B.deviceId, randomBytes(16)), chatId: `${tag}-${i}`, runtime: 'claude-code' as const, parent: null, forkLine: null, forkHash: null, token: null, writer: world.ids.B.deviceId }; return introBodyOf({ ...d, sig: signWith(world.ids.B, introMessage(d)) }); };
    const send = async (bodies: Array<ReturnType<typeof introBodyOf>>): Promise<void> => { for (let i = 0; i < bodies.length; i++) { world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_INTRO, body: bodies[i] }); if (i % 100 === 99) await world.settle(60_000); } await world.settle(60_000); };
    const first = Array.from({ length: 600 }, (_, i) => mk('one', i)); await send(first);
    expect(world.devs.A.rep.versions().length).toBe(600);
    await down(world, 'A'); fs.rmSync(nodePath.join(world.dirs.A, 'replicator'), { recursive: true, force: true }); await world.restart('A');
    await send(first);                                                                       // taught again, all of them
    const before = world.devs.A.rep.versions().length; expect(before).toBeGreaterThanOrEqual(570);
    await send(Array.from({ length: 300 }, (_, i) => mk('two', i)));
    expect(world.devs.A.rep.versions().length - before, 'new announcements taken after the re-teaching (400 places remain)').toBeGreaterThanOrEqual(250);
  }, 900_000);
});

describe('the writer gate and the acknowledgement keep two guards no other test pinned', () => {
  it('a writer whose chat is under a sticky fault refuses writes by name, so the sticky fault refuses it', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-writer-fault');
    await world.create('A', V); await world.append('A', V, lineSet(2, 'k')); await world.settle();
    // (the only way to put a writer's own chat under a sticky fault from outside is the replicator's own recording of one; a test names it directly)
    await (world.devs.A.rep as unknown as { recordFault(v: Buffer, why: string): Promise<void> }).recordFault(V, 'writer-signed-two-histories');
    await expect(world.append('A', V, lineSet(1, 'k', 2))).rejects.toThrow(/writer-faulted|faulted/);
  }, 120_000);

  it('a copy that holds lines no signature covers answers a request for confirmation quietly when the store has no chain value at the count it may vouch for (no error out of the handler)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-ack-null');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'k')); await world.settle();
    await down(world, 'B'); fs.rmSync(nodePath.join(world.dirs.B, 'replicator', 'heads'), { recursive: true, force: true }); const dev = await world.restart('B');
    const st = dev.store; const orig = st.hashAt.bind(st); st.hashAt = (async (local: Buffer, seg: number, n: number) => (n === 0 ? null : orig(local, seg, n))) as typeof st.hashAt;
    await world.devs.A.rep.solicitAcks(V); await world.elapse(30_000, 5_000, true);
    expect(world.devs.B.rep.counters()['handler-error'] ?? 0, 'errors out of the frame handler on B').toBe(0);
  }, 120_000);
});

describe('an ask that must be made once is not lost behind another ask', () => {
  it('a copy under a stale fault asks the writer for its signed head even when an ordinary ask to the same writer went out a moment before (the spacing never swallows an ask that is made once per hello)', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-stale-after-ask');
    await world.create('A', V); await world.append('A', V, lineSet(6)); await world.settle();
    world.devs.A.rep.stop(); const keep = await textOf(world, 'B', V);
    const other = lineSet(5, 'FORK'); const ch = other.reduce((h, l) => chainStep(h, l), seed0());
    await world.devs.A.link.sendDurable({ group: chatGroup(world.setId, CHAT), kind: KIND_LINES, line: true, to: world.ids.B.deviceId, body: linesBody({ version: V, from: 0, lines: other, head: { lines: 5, hash: ch, sig: signWith(world.ids.A, headMessage(V, 5, ch)) } }) });
    await vi.waitFor(async () => expect((await world.devs.B.rep.status(V)).state, 'B is faulted by the writer\'s other history').toMatch(/diverged|faulted/));
    await world.devs.B.rep.askNow(V, world.ids.A.deviceId);          // an ordinary ask, made a moment before the writer comes back
    await world.restart('A'); await world.elapse(120_000, 10_000, true);
    expect((await world.devs.B.rep.status(V)).reason ?? '').not.toMatch(/writer-two-histories/);
    expect(await textOf(world, 'B', V)).toEqual(keep);
  }, 300_000);
});

describe('a stale fault and a writer that is briefly behind', () => {
  it('the copy asks the writer for its signed head again by itself after half a minute when the first answer was `gap` (the writer was behind it), so it is taken off the fault without waiting for the next hello', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-stale-gap');
    await world.create('A', V); await world.append('A', V, lineSet(6)); await world.settle();
    world.devs.A.rep.stop(); const keep = await textOf(world, 'B', V); const mine = await world.readAll('B', V);
    const other = lineSet(5, 'FORK'); const ch = other.reduce((h, l) => chainStep(h, l), seed0());
    await world.devs.A.link.sendDurable({ group: chatGroup(world.setId, CHAT), kind: KIND_LINES, line: true, to: world.ids.B.deviceId, body: linesBody({ version: V, from: 0, lines: other, head: { lines: 5, hash: ch, sig: signWith(world.ids.A, headMessage(V, 5, ch)) } }) });
    await new Promise((r) => setTimeout(r, 500));  // settle: real time only, so that anything that is going to arrive has arrived; what is checked next is what did NOT happen
    const chain6 = mine.reduce((h, l) => chainStep(h, l), seed0()); const bId = world.ids.B.deviceId; let asks = 0;
    const claim = (): boolean => world.devs.A.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: bId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 6, hash: chain6, conversationHash: Buffer.alloc(32), stamp: 0, state: 'ok' }] }) });
    world.devs.A.rep.onFrame = async (f) => {                       // A is scripted: its first answer says it is behind (`gap`), every later one is the signed head
      if (f.header.kind !== KIND_WANT) return; const wb = parseWantBody(f.body); if (wb.intro || !wb.version.equals(V)) return; asks++;
      if (asks === 1) { world.devs.A.link.sendLive({ group: GROUP_LIVE, kind: KIND_NAK, to: bId, body: nakBodyOf({ version: V, at: 5, why: 'gap', hashAtYourCount: null }) }); return; }
      world.devs.A.link.sendLive({ group: GROUP_LIVE, kind: KIND_LINES, to: bId, body: linesBody({ version: V, from: wb.haveLines, lines: mine.slice(wb.haveLines), head: { lines: 6, hash: chain6, sig: signWith(world.ids.A, headMessage(V, 6, chain6)) } }) });
    };
    claim(); await world.elapse(5_000, 1_000, true);
    expect((await world.devs.B.rep.status(V)).reason ?? '', 'still faulted after the first, unhelpful answer').toMatch(/writer-two-histories/);
    await world.elapse(60_000, 5_000, true);                        // the writer says nothing more: the copy itself looks again after half a minute
    expect((await world.devs.B.rep.status(V)).reason ?? '').not.toMatch(/writer-two-histories/);
    expect(await textOf(world, 'B', V)).toEqual(keep);
  }, 300_000);
});

describe('a chat copy set aside as many times as the store allows', () => {
  it('says by name that it cannot be copied again (stuck, too many set-aside copies) instead of throwing from every call', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-incarnations');
    await world.create('A', V); await world.append('A', V, lineSet(3, 'q')); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: true, start: false });
    // every id the chat may use here is already set aside (33 of them, the limit): the state a copy that was found damaged again and again reaches
    for (let n = 0; n <= 32; n++) { const id = incarnationId(V, n); await dev.store.registerVersion(id, { chatId: CHAT, runtime: 'claude-code', parent: null }).catch(() => undefined /* benign (test): already registered */); await dev.store.setAsideDamaged(id).catch(() => undefined /* benign (test): already set aside */); }
    await dev.rep.start(); await world.elapse(60_000, 10_000, true);
    const st = await world.devs.B.rep.status(V);
    expect(st.state).toBe('stuck'); expect(st.reason ?? '').toMatch(/too-many-set-aside-copies/);
  }, 600_000);
});

describe('a move into a second version that cannot finish', () => {
  it('backs off instead of retrying every 30 seconds for ever, says so in the chat\'s status (named, until it succeeds), and keeps refusing writes by name', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-move-stuck');
    await world.create('A', V); const common = lineSet(3, 'cc'); await world.append('A', V, common); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: false, start: false });
    const ys = lineSet(5, 'yy', 3); let h = common.reduce((c, l) => chainStep(c, l), seed0()); for (const l of ys) h = chainStep(h, l);
    await dev.store.append((await world.localOf('B', V)) as Buffer, 0, 3, ys);
    await new SignedHeads(realFs, nodePath.join(world.dirs.B, 'replicator')).add(V, { lines: 8, hash: h, sig: signWith(world.ids.A, headMessage(V, 8, h)), spanBytes: 100 });
    world.devs.B.carrier.setOnline(false); await dev.rep.start(); await world.elapse(8_000, 1_000, true);
    await world.append('A', V, lineSet(2, 'xx', 3));
    const st = world.devs.A.store; const vLocal = (await world.localOf('A', V)) as Buffer; const orig = st.append.bind(st);
    st.append = (async (local: Buffer, ...rest: unknown[]) => { if (!local.equals(vLocal)) throw new StoreError('disk-full', 'no space left (test)'); return orig(local, ...(rest as [number, number, Buffer[]])); }) as typeof st.append;
    world.devs.B.carrier.setOnline(true);
    await world.elapse(1_800_000, 10_000, true);                  // half an hour of virtual time
    const retries = world.devs.A.rep.counters()['self-fork-retry'] ?? 0;
    expect(retries, 'retries in half an hour').toBeLessThan(12);
    expect(retries).toBeGreaterThan(0);
    const status = await world.devs.A.rep.status(V);
    expect(status.state).toBe('stuck'); expect(status.reason ?? '').toMatch(/self-fork-cannot-finish/);
    await expect(world.append('A', V, lineSet(1, 'zz', 5))).rejects.toThrow(/self-fork-in-progress/);
    st.append = orig;                                             // space is freed: it finishes by itself and the notice goes
    await world.elapse(2_400_000, 30_000, true);
    expect(world.devs.A.rep.selfForks().length).toBe(1);
    expect((await world.devs.A.rep.status(V)).state).not.toBe('stuck');
  }, 900_000);
});

describe('a move into a second version that failed and whose cause then cleared', () => {
  it('finishes within a minute of the space coming back instead of waiting out the rest of a half-hour backoff', async () => {
    let full = false;
    // the replicator's own files sit on the same (simulated) disk as the store: while it is full, creating or writing a file fails
    const fullFs = { ...realFs, open: async (path: string, o: { create: boolean }) => { if (full && o.create) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return realFs.open(path, o); } } as typeof realFs;
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000, fsFor: (n) => (n === 'A' ? fullFs : undefined) }); const world = w; const V = wireId('r6-move-prompt');
    await world.create('A', V); const common = lineSet(3, 'cc'); await world.append('A', V, common); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: false, start: false });
    const ys = lineSet(5, 'yy', 3); let h = common.reduce((c, l) => chainStep(c, l), seed0()); for (const l of ys) h = chainStep(h, l);
    await dev.store.append((await world.localOf('B', V)) as Buffer, 0, 3, ys);
    await new SignedHeads(realFs, nodePath.join(world.dirs.B, 'replicator')).add(V, { lines: 8, hash: h, sig: signWith(world.ids.A, headMessage(V, 8, h)), spanBytes: 100 });
    world.devs.B.carrier.setOnline(false); await dev.rep.start(); await world.elapse(8_000, 1_000, true);
    await world.append('A', V, lineSet(2, 'xx', 3));
    const st = world.devs.A.store; const vLocal = (await world.localOf('A', V)) as Buffer; const orig = st.append.bind(st);
    st.append = (async (local: Buffer, ...rest: unknown[]) => { if (!local.equals(vLocal)) throw new StoreError('disk-full', 'no space left (test)'); return orig(local, ...(rest as [number, number, Buffer[]])); }) as typeof st.append;
    full = true; world.devs.B.carrier.setOnline(true);
    await world.elapse(1_800_000, 10_000, true);
    expect((await world.devs.A.rep.status(V)).state).toBe('stuck');
    st.append = orig; full = false;                                // space comes back; the move's own timer is still many minutes away
    await world.elapse(90_000, 5_000, true);
    expect(world.devs.A.rep.selfForks().length, 'the move finished within 90 seconds of the space returning').toBe(1);
  }, 900_000);
});

describe('the writer pushes its first line after a move or a refill', () => {
  it('after the writer moved lines to a second version and refilled the first version from its peers, its next saved line reaches the peer within seconds and no peer says in-sync one line short', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-push');
    await world.create('A', V); await world.append('A', V, lineSet(5, 'old')); await world.settle();
    const sA = nodePath.join(world.dirs.A, '..', 'r5-push-sA'); snap(world, 'A', sA);
    await world.append('A', V, lineSet(3, 'mid', 5)); await world.settle();
    world.devs.B.carrier.setOnline(false);
    await down(world, 'A'); restore(world, 'A', sA); await world.restart('A'); await world.elapse(8_000, 1_000, true);
    expect((await world.append('A', V, lineSet(4, 'NEW', 5))).result).toBe('saved');      // after the rollback: moved to a second version when B returns
    world.devs.B.carrier.setOnline(true);
    await world.elapse(300_000, 10_000, true);
    expect(world.devs.A.rep.selfForks().length).toBe(1);
    const before = (await world.readAll('A', V)).length;
    expect((await world.append('A', V, lineSet(1, 'POST', 50))).result).toBe('saved');
    // WHY 30 s: the periodic hello is minutes away; only the push brings the line
    await world.elapse(30_000, 5_000, true);
    const a = (await world.readAll('A', V)).length; const b = (await world.readAll('B', V)).length;
    expect(a).toBe(before + 1);
    expect(b, 'B holds the new line (or says it does not)').toBe(a);
  }, 600_000);
});

describe('what one peer can make an honest device send in no time at all', () => {
  it('a flood of asks from one roster device is answered a bounded number of times per instant of virtual time, and the rest is counted', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-want-flood');
    await world.create('A', V); await world.append('A', V, lineSet(6, 'f')); await world.settle();
    world.devs.C.rep.stop(); const bId = world.ids.B.deviceId;
    for (let i = 0; i < 3000; i++) world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_WANT, to: bId, body: wantBodyOf({ version: V, haveLines: 0, haveHash: Buffer.alloc(32), through: null, intro: false, round: 0, cover: null }) });
    await new Promise((r) => setTimeout(r, 2500));                  // settle: real time only: no virtual time passes
    expect(world.worstInstantOf('B'), 'live frames B passed at one instant of virtual time').toBeLessThan(400);
    expect(world.devs.B.rep.counters()['want-rate-limited'] ?? 0, 'asks refused for rate').toBeGreaterThan(0);
  }, 120_000);

  it('a flood of lines for versions nobody announced gets a bounded number of announcement requests back, not one per frame (a peer cannot make the two of us answer each other for ever)', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w;
    world.devs.C.rep.stop(); const bId = world.ids.B.deviceId; let introAsks = 0;
    world.devs.C.rep.onFrame = async (f) => { if (f.header.kind === KIND_WANT) { const wb = parseWantBody(f.body); if (wb.intro) introAsks++; } };
    const h = randomBytes(32);
    for (let i = 0; i < 2000; i++) world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_LINES, to: bId, body: linesBody({ version: randomBytes(32), from: 0, lines: lineSet(1), head: { lines: 1, hash: h, sig: signWith(world.ids.C, headMessage(randomBytes(32), 1, h)) } }) });
    await new Promise((r) => setTimeout(r, 2500));  // settle: real time only, so that anything that is going to arrive has arrived; what is checked next is what did NOT happen
    expect(introAsks, 'announcement requests sent back at one instant').toBeLessThan(100);
  }, 120_000);
});

describe('a continuation ask is bound to progress', () => {
  it('a writer that went back and wrote alone still reaches the point where the other side parts: the start-over ask goes on past the first shared signed point, within seconds', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-continue');
    await world.create('A', V); const common = lineSet(3, 'cc'); await world.append('A', V, common); await world.settle();
    await down(world, 'B'); const dev = await world.restart('B', { graceful: false, start: false });
    const ys = lineSet(5, 'yy', 3); let h = common.reduce((c, l) => chainStep(c, l), seed0()); for (const l of ys) h = chainStep(h, l);
    await dev.store.append((await world.localOf('B', V)) as Buffer, 0, 3, ys);
    await new SignedHeads(realFs, nodePath.join(world.dirs.B, 'replicator')).add(V, { lines: 8, hash: h, sig: signWith(world.ids.A, headMessage(V, 8, h)), spanBytes: 100 });
    world.devs.B.carrier.setOnline(false); await dev.rep.start(); await world.elapse(8_000, 1_000, true);
    await world.append('A', V, lineSet(2, 'xx', 3));            // A writes alone at the places where B holds other lines
    world.devs.B.carrier.setOnline(true);
    // WHY a short wait: only the continuation reaches the second signed point (the first ends inside the shared lines and changes nothing); the slow timers would get there much later
    await world.elapse(20_000, 1_000, true);
    expect(world.devs.A.rep.selfForks(), 'the writer moved its lines within 20 s').toHaveLength(1);
  }, 300_000);

  it('a peer whose answer to a start-over ask ends after the first shared signed point (its session ended): the writer asks again from there and reaches the second point', async () => {
    w = await repWorld(['A', 'B'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-continue-scripted');
    await world.create('A', V); const common = lineSet(3, 'cc'); await world.append('A', V, common); await world.settle();
    world.devs.B.rep.stop();                                    // B is scripted: it answers one batch per ask, as a peer whose serve session ended after each batch would
    const ys = lineSet(5, 'yy', 3); const chainAt: Buffer[] = [seed0()]; for (const l of [...common, ...ys]) chainAt.push(chainStep(chainAt[chainAt.length - 1], l));
    const all = [...common, ...ys]; const points = [3, 8]; const aId = world.ids.A.deviceId; let asks = 0;
    world.devs.B.rep.onFrame = async (f) => {
      if (f.header.kind !== KIND_WANT) return; const wb = parseWantBody(f.body); if (wb.intro || !wb.version.equals(V)) return; asks++;
      if (wb.haveLines > 0 && !wb.haveHash.equals(chainAt[wb.haveLines] ?? Buffer.alloc(32))) { world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_NAK, to: aId, body: nakBodyOf({ version: V, at: wb.haveLines, why: 'not-a-prefix', hashAtYourCount: chainAt[wb.haveLines] ?? null }) }); return; }
      const end = points.find((q) => q > wb.haveLines); if (end === undefined) return;
      world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_LINES, to: aId, body: linesBody({ version: V, from: wb.haveLines, lines: all.slice(wb.haveLines, end), head: { lines: end, hash: chainAt[end], sig: signWith(world.ids.A, headMessage(V, end, chainAt[end])) } }) });
    };
    await world.append('A', V, lineSet(2, 'xx', 3));             // A writes at the places where B holds other lines
    world.devs.B.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: aId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 8, hash: chainAt[8], conversationHash: Buffer.alloc(32), stamp: 0, state: 'ok' }] }) });
    await world.elapse(20_000, 1_000, true);
    expect(world.devs.A.rep.selfForks(), `the writer moved its lines (asks answered ${asks})`).toHaveLength(1);
  }, 300_000);

  it('a hostile roster device that claims 1000 lines and answers every ask with the same genuine old batch gets a handful of asks, not 776 in three seconds (and none more with time)', async () => {
    w = await repWorld(['A', 'B', 'C'], { discoveryMs: 600_000 }); const world = w; const V = wireId('r5-replay');
    await world.create('A', V); const ls = lineSet(10, 'g'); await world.append('A', V, ls); await world.settle();
    world.devs.C.rep.stop();                                   // C turns hostile: its honest replicator is stopped and its frame handler replaced
    let answered = 0; const K = 4;
    let chain = unhex((await world.devs.A.store.hashAt(await world.local('A', V), 0, 0)) as string); for (let i = 0; i < K; i++) chain = chainStep(chain, ls[i]);
    const sig = signWith(world.ids.A, headMessage(V, K, chain)); const bId = world.ids.B.deviceId;
    world.devs.C.rep.onFrame = async (f) => {
      if (f.header.kind === KIND_WANT) { const wb = parseWantBody(f.body); if (!wb.intro && wb.version.equals(V)) { answered++; world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_LINES, to: bId, body: linesBody({ version: V, from: 0, lines: ls.slice(0, K), head: { lines: K, hash: chain, sig } }) }); } }
    };
    world.devs.C.link.sendLive({ group: GROUP_LIVE, kind: KIND_HEADS, to: bId, body: headsBodyOf({ page: 0, of: 1, ask: false, heads: [{ version: V, lines: 1000, hash: randomBytes(32), conversationHash: Buffer.alloc(32), stamp: 0, state: 'ok' }] }) });
    await new Promise((r) => setTimeout(r, 3000));             // settle: real time only: no virtual time passes
    expect(answered, 'asks answered with no virtual time passing').toBeLessThan(12);
    expect(world.worstInstantOf('B'), 'live frames B passed at one instant of virtual time').toBeLessThan(400);
    const a0 = answered; await world.clock.advance(60_000); await new Promise((r) => setTimeout(r, 1500));  // settle: real time only, so that anything that is going to arrive has arrived; what is checked next is what did NOT happen
    expect(answered - a0, 'asks answered in one more virtual minute').toBeLessThan(40);
  }, 120_000);
});
