// An in-memory world of devices for the replicator tests: a REAL Link, real crypto and a REAL chat store per device, joined by the in-memory relay (MemoryHub), with a
// virtual clock for the replicator's own timers and hooks on the hub to drop, duplicate, delay and reorder frames. Extends the `world(names)` pattern of link.test.ts.
// Synthetic data only; temp folders only.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { onTestFailed, vi } from 'vitest';
import { generateIdentity, setIdFor, signWith, verifySig, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryCarrier, MemoryHub } from './carrier-memory';
import { Link } from '../../src/main/mesh/link';
import { SendBudget } from '../../src/main/mesh/send-budget';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { ChatStore, type StoreOptions } from '../../src/main/mesh/store';
import { realFs, type Fs } from '../../src/main/mesh/store/fsio';
import { InterimDirectory } from '../../src/main/mesh/replicator/directory';
import { LegacyDirectory } from './legacy-directory';
import { Replicator } from '../../src/main/mesh/replicator';
import { incarnationId } from '../../src/main/mesh/replicator/idmap';
import type { Clock } from '../../src/main/mesh/replicator';
import { tmp, rosterIn } from './helpers';
import { counted, countingFs, fileSystemInFlight, fileSystemQuiet } from './fs-inflight';
import { dropLockAsIfProcessDied } from '../../src/main/mesh/store/lock';

export const CHAT = 'claude-code:synthetic-chat-1';
export const wireId = (n: number | string): Buffer => createHash('sha256').update(`replicator-test-version-${n}`).digest();
export const line = (text: string, n = 0): Buffer => Buffer.from(`${JSON.stringify({ type: n % 2 ? 'assistant' : 'user', message: { content: text } })}\n`);
export const lineSet = (count: number, tag = 'm', from = 0): Buffer[] => Array.from({ length: count }, (_, i) => line(`${tag} ${from + i} ${'x'.repeat(30)}`, from + i));

/** A clock the test moves by hand: `advance` runs every timer due, yielding to real work between them. */
export class VirtualClock implements Clock {
  #t = 1_000_000;
  #timers: Array<{ at: number; fn: () => void; dead: boolean }> = [];
  /** Set by the world: resolves when the work a fired timer started has finished (see `repWorld`). Without it, one turn of the event loop is all a fired timer is given. */
  drain: (() => Promise<void>) | null = null;
  now(): number { return this.#t; }
  setTimeout(fn: () => void, ms: number): { cancel(): void } {
    const t = { at: this.#t + ms, fn, dead: false };
    this.#timers.push(t);
    return { cancel: () => { t.dead = true; } };
  }
  async advance(ms: number): Promise<void> {
    const end = this.#t + ms;
    for (;;) {
      const due = this.#timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.#t = Math.max(this.#t, due.at); due.dead = true; due.fn();
      // WHY the world's drain and not one turn (60 MiB big-line test failing only under real-time jitter): a timer's work can take real time (a relay call, a disk write) and end by arming the NEXT timer; one turn let `advance`
      // finish the whole window before that follow-up existed, so a chain of timers 500 virtual ms apart moved one link per window instead of all of them: virtual time then depended on how long the work took in real time.
      await (this.drain ? this.drain() : new Promise<void>((r) => setImmediate(r)));
    }
    this.#t = end;
    this.#timers = this.#timers.filter((t) => !t.dead);
  }
}

export interface WDev { name: string; id: DeviceIdentity; dir: string; carrier: MemoryCarrier; link: Link; store: ChatStore; rep: Replicator; roster: RosterStore }
export interface WorldOptions { /** Wait for file-system calls when judging the world quiet. Default: yes for worlds of up to four devices, no for larger ones (measured: waiting made a sixteen-device reconnect test and a six-device flood test two to four times slower, and a full run of the mesh tests then took hours; see fs-inflight.ts). */ fsWait?: boolean; /** A random real delay of up to this many ms before every relay call and live delivery (default: the MESH_WORLD_JITTER_MS environment value, else none): work then takes real time, as it does on a loaded machine. */ jitterMs?: number; /** `false`: an UNLIMITED relay (a test that needs one says why). Default: the relay's own per-connection rules (more than 300 messages in 10 s closes the connection, more than 100 holds in 10 s is refused), in virtual time (review 8). */ relay?: false; serveQueueLimits?: { total?: number; perPeer?: number; ttlMs?: number; bytesPerWindow?: number }; scrubEveryMs?: number; stepLimitMs?: number; fsFor?: (name: string) => Fs | undefined; storeOpts?: StoreOptions; discoveryMs?: number; stallMs?: number; autoStart?: boolean; /** when each chat was last written in (the product reads the control log); default: unknown */ recencyOf?: (chat: string) => number; /** true: the product's directory (root ids must be derived from the writer); default false: ids may be arbitrary (older tests) */ bound?: boolean }

const secret = newSetSecret();

export async function repWorld(names: string[], o: WorldOptions = {}) {
  const hub = new MemoryHub();
  const clock = new VirtualClock();
  const ids = Object.fromEntries(names.map((n) => [n, generateIdentity()])) as Record<string, DeviceIdentity>;
  const first = ids[names[0]];
  const setId = setIdFor(first.signKey);
  const entries = [makeGenesisEntry(first, names[0], 'linux', 1)];
  // WHY device i is admitted by device floor((i-1)/4): several devices take part in admitting, as in a real set
  names.slice(1).forEach((n, k) => { const sg = ids[names[Math.floor(k / 4)]]; entries.push(makeAddEntry(sg, { name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey }, seenForNextEntry(entries, sg.deviceId), 2)); });
  // WHY every device folder sits inside ONE folder made for this world: tests keep backups of a device BESIDE its folder (`join(dirs.A, '..', 'bk-...')`). The folders used to sit straight in the shared temp
  // folder, so two test files (or two copies of one) running at the same time wrote their backups to the SAME path, and one restored the other's backup: a device that then found an announcement
  // signed by another world's writer, refused it ("unknown-writer"), and answered "unknown version". Nothing in the product was wrong; the test worlds were sharing a backup folder.
  const worldRoot = tmp('rep-world-');
  const dirs = Object.fromEntries(names.map((n) => [n, path.join(worldRoot, n)]));
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const devs: Record<string, WDev> = {};
  // WHY a box the replicators read on every step (not a number copied in): a test that needs a tiny ceiling for ONE held step must not also give it to the world's own setup steps (create, append), which on a busy machine take longer than a tiny ceiling and are then refused as `store-call-blocked`. Such a test starts with the default and calls `setStepLimit` just before the step it holds.
  const stepLimit: { ms: number | undefined } = { ms: o.stepLimitMs };
  const saves = Object.fromEntries(names.map((n) => [n, { n: 0 }]));
  // WHY (review 7): the settle limit is a REAL-time gate (progress is judged on state, never on the clock); on a loaded machine (twelve fuzz workers beside other sessions) ordinary steps ran past 20 s, eight in 4,800 seeds, each passing alone
  const SETTLE_MS = 60_000;
  // WHY an event ring (coordinator, after seeds 4013007 and 4012873): a failure must explain itself. The last 200 things the world saw, each with the virtual AND the real time, are kept and printed with a failing seed.
  const events: Array<{ v: number; r: number; e: string }> = [];
  // WHY a monotonic clock for every hang guard below (a full verify run failed this test with "no progress for 300000 ms" after only 50 s of test time: the laptop went to sleep at that moment, `Date.now()` jumped over the sleep,
  // and the guard read it as five minutes of silence; the journal shows the suspend in the same second the test failed. `performance.now()` is the monotonic clock, which does not advance while the machine sleeps.)
  const mono = (): number => performance.now();
  const log = (e: string): void => { events.push({ v: clock.now(), r: Date.now(), e }); if (events.length > 200) events.shift(); };
  { const adv = clock.advance.bind(clock); clock.advance = async (ms: number): Promise<void> => { log(`clock.advance ${ms}`); await adv(ms); log('clock.advance done'); }; }
  const jitterInflight = { n: 0 };
  const stoppedReps = new Set<Replicator>();
  /** What each device's link reported (retries, relay-off, rejections ...), by event name: part of a failing run's evidence. */
  const linkEvents: Record<string, Record<string, number>> = Object.fromEntries(names.map((n) => [n, {}]));
  const instantWorst = { n: 0, dev: '', at: 0 }; const perDevWorst = new Map<string, number>();

  async function make(n: string, storeFs?: Fs, start = true): Promise<WDev> {
    const roster = rosterIn(dirs[n]);
    await roster.load();
    if (roster.size === 0) for (const e of entries) await roster.append(e);
    const carrier = hub.members.get(n) ?? hub.carrier(n);
    carrier.deviceHex = ids[n].deviceId.toString('hex');
    if (o.relay !== false) carrier.rules = { now: () => clock.now(), timer: (fn, ms) => { clock.setTimeout(fn, ms); } };
    // WHY counted (review 5, finding 1): "no virtual time passes yet frames keep flowing" is the signature of a peer-driven loop; the world counts, per sending device, the live frames passed at one
    // instant of the virtual clock, and a test or the fuzz model can ask for the worst instant seen (a loop shows as thousands, ordinary bursts as dozens)
    if (!(carrier as unknown as { __counted?: boolean }).__counted) {
      (carrier as unknown as { __counted?: boolean }).__counted = true;
      const orig = carrier.pass.bind(carrier); const st = { at: -1, n: 0 };
      carrier.pass = (g: string, to: string, f: Uint8Array): boolean => { const t = clock.now(); if (t !== st.at) { st.at = t; st.n = 0; } st.n++; if (st.n > instantWorst.n) { instantWorst.n = st.n; instantWorst.dev = n; instantWorst.at = t; } if (st.n > (perDevWorst.get(n) ?? 0)) perDevWorst.set(n, st.n); return orig(g, to, f); };
    }
    if (!(carrier as unknown as { __logged?: boolean }).__logged) {
      (carrier as unknown as { __logged?: boolean }).__logged = true;
      const c = carrier as unknown as Record<string, (...a: unknown[]) => unknown>;
      // MESH_WORLD_JITTER_MS=<n>: stress for finding load-dependent behaviour: a random real delay of up to n ms before every relay call (hold, fetch, acknowledge) and before every live delivery (in order per receiver), so work takes
      // longer in real time than the world's quiet detection expects, as it does on a loaded machine
      const J = o.jitterMs ?? Number(process.env.MESH_WORLD_JITTER_MS ?? 0);
      if (J > 0) {
        const c2 = carrier as unknown as Record<string, (...a: unknown[]) => unknown>; const jit = (): Promise<void> => { jitterInflight.n++; return new Promise((r) => setTimeout(() => { jitterInflight.n--; r(); }, Math.floor(Math.random() * J))); };
        // (holds from one device reach the relay IN ORDER, as sequential sends on one socket do: a random delay per call would let a later part overtake an earlier one, which no relay does)
        let holdChain: Promise<unknown> = Promise.resolve();
        { const f = c2.hold.bind(carrier); c2.hold = (...a: unknown[]): Promise<unknown> => { const run = holdChain.then(async () => { await jit(); return f(...a); }); holdChain = run.catch(() => undefined); return run; }; }
        for (const k of ['fetchAfter', 'received']) { const f = c2[k].bind(carrier); c2[k] = async (...a: unknown[]): Promise<unknown> => { await jit(); return f(...a); }; }
        const op = carrier.onPass.bind(carrier); let chain: Promise<void> = Promise.resolve();
        carrier.onPass = (cb: (g: string, from: string, frame: Buffer) => void): void => { op((g, from, frame) => { chain = chain.then(async () => { await jit(); cb(g, from, frame); }); }); };
      }
      for (const k of ['pass', 'hold', 'fetchAfter', 'received', 'ring', 'setOnline']) { const f = c[k].bind(carrier); c[k] = (...a: unknown[]): unknown => { log(`${n}.${k}${k === 'pass' || k === 'hold' ? ' ' + String(a[0]).slice(0, 12) + ' ' + String(a[1]).slice(0, 8) : k === 'setOnline' ? ' ' + String(a[0]) : ''}`); return f(...a); }; }
    }
    const fsx = countingFs(storeFs ?? o.fsFor?.(n) ?? realFs);   // (counted so `settle` can tell file work is still running)
    const store = await ChatStore.open(path.join(dirs[n], 'store'), { ...o.storeOpts, ...(fsx ? { fs: fsx } : {}) });
    let rep: Replicator | null = null;
    const link = new Link({
      identity: ids[n], setId, carrier, meshDir: dirs[n], secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saves[n].n, set: async (v) => { saves[n].n = Math.max(saves[n].n, v); } },
      onFrame: (f) => (rep ? rep.onFrame(f) : undefined),
      now: () => clock.now(), budget: new SendBudget(() => clock.now()), timer: (fn, ms) => clock.setTimeout(fn, ms),
      log: (event) => { linkEvents[n][event] = (linkEvents[n][event] ?? 0) + 1; },
    });
    // WHY counted too: the link saves its read position before it acknowledges, through its own file calls. Uncounted, a slow disk let the virtual clock run for minutes while one save was still being written.
    { const l = link as unknown as { persist(): Promise<void> }; const persist = l.persist.bind(link); l.persist = () => counted(persist()); }
    await link.start([]);
    const crypto = {
      self: ids[n].deviceId, sign: (m: Buffer) => signWith(ids[n], m), knows: (d: Buffer) => roster.signKeyFor(d) !== undefined && !roster.isRemoved(d),
      verify: (d: Buffer, m: Buffer, s: Buffer) => { const k = roster.signKeyFor(d); return !!k && verifySig(k, m, s); },
    };
    const dirFs = fsx ?? realFs; const Dir = o.bound ? InterimDirectory : LegacyDirectory;
    const directory = new Dir(dirFs, path.join(dirs[n], 'replicator'), crypto, { setId }); await directory.load();
    rep = await Replicator.create({
      store, link, dir: path.join(dirs[n], 'replicator'), setId, clock, ...(fsx ? { fs: fsx } : {}), discoveryMs: o.discoveryMs, stallMs: o.stallMs, scrubEveryMs: o.scrubEveryMs ?? 0, get stepLimitMs(): number | undefined { return stepLimit.ms; }, serveQueueLimits: o.serveQueueLimits, 
      crypto, directory, recencyOf: o.recencyOf,
      devices: () => names.filter((x) => x !== n).map((x) => ids[x].deviceId),
    });
    // WHY the world remembers which replicators were stopped (the RECEIVING crash sweep took eight minutes, with the 900 s limit hit under load): a device killed by a simulated crash is stopped by the test, its store is dead, and
    // asking it for a status waits out the product's own real-time ceiling for a store call that never answers (60 s). `settle` asked it after every step. A stopped replicator cannot change, so the world no longer asks it.
    { const stopOrig = rep.stop.bind(rep); stoppedReps.add(rep); stoppedReps.delete(rep); rep.stop = (): void => { stoppedReps.add(rep as Replicator); stopOrig(); }; }
    carrier.onConnected(() => rep?.hello());
    if (o.autoStart !== false && start) await rep.start();
    return { name: n, id: ids[n], dir: dirs[n], carrier, link, store, rep, roster };
  }
  for (const n of names) devs[n] = await make(n);

  // WHAT counts as outstanding work: a file-system request (counted through the wrapped file door in fs-inflight.ts: the process does NOT list fs.promises requests itself, which let a step run over unfinished file writes), a live frame handed to the relay and not yet delivered (`hub.inflight`), a jittered relay call, and an immediate (the product's repair
  // and scrub loops yield with one, a slice per turn). NOT counted: a CloseReq (it stays outstanding for ever on the test runner's own pipes) and real timers of any age. A real timer is not "work in flight": the product's step
  // ceiling is a long real timer by design, its failure-path retries (two real seconds) are things a virtual-time world cannot wait for, and the world's own deliveries are counted exactly through `hub.inflight`. (An earlier
  // version counted a "young" real timer and made every `settle` wait a quarter of a second whenever a long timer existed: the RECEIVING crash sweep went from about a minute to eight.)
  const waitFs = o.fsWait ?? names.length <= 4;
  const livePending = (): string[] => [...process.getActiveResourcesInfo().filter((k) => !/Wrap$/.test(k) && k !== 'CloseReq' && k !== 'Timeout'), ...Array(hub.inflight + jitterInflight.n).fill('delivery'), ...Array(waitFs ? fileSystemInFlight() : 0).fill('fs-request')];
  clock.drain = async (): Promise<void> => {
    const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
    await turn(); await turn();
    let waited = mono();
    while (livePending().length > 0) { await new Promise((r) => setTimeout(r, 1)); await turn(); if (mono() - waited > 120_000) break; /* a hang guard only: whatever is still outstanding is the caller's `settle` to name */ }
  };
  const snapshot = async (): Promise<string> => {
    const parts: string[] = [String(hub.stored.length)];
    for (const n of names) {
      const d = devs[n];
      parts.push(n, String(d.carrier.passed), JSON.stringify(d.rep.counters()));
      if (stoppedReps.has(d.rep)) { parts.push('stopped'); continue; }
      for (const w of d.rep.versions()) { const s = await d.rep.status(w); parts.push(`${w.toString('hex').slice(0, 6)}:${s.lines}:${s.state}`); }
    }
    return parts.join('|');
  };
  const world = {
    hub, clock, devs, ids, setId, dirs, names, secret, events, log, linkEvents,
    /** What the world counts as work still running right now (for a failing test's message). */
    outstanding: (): string[] => livePending(),
    /** The most live frames one device passed at a single instant of the virtual clock so far. */
    /** What the modelled relay did to each device: connections closed (more than 300 messages in 10 s) and holds refused (more than 100 in 10 s). */
    relayStats: (): Record<string, { closes: number; overLimit: number }> => Object.fromEntries(names.map((n) => [n, { ...devs[n].carrier.relayStats }])),
    worstInstant: (): { n: number; dev: string; at: number } => ({ ...instantWorst }),
    /** The same for one device (a test whose hostile device is the one flooding asks about the others). */
    worstInstantOf: (dev: string): number => perDevWorst.get(dev) ?? 0,
    /** Wait until nothing changes any more (all queues empty, no frame in flight): the "settle" for the negative. Time is real but only gates the check; progress is judged on state. */
    async settle(maxMs = SETTLE_MS, _pollMs = 15, rounds = 4): Promise<void> {
      // WHY it counts pending work instead of sampling real time (coordinator, after seeds 4013007 and 4012873): this used to call the world quiet after `rounds` looks, 15 real ms apart, at which the state had not changed, and then
      // the caller moved the VIRTUAL clock. On a loaded machine a frame or a disk write could still be in flight at the last look, and the clock then moved over work that had not been done (with a random real delay of
      // 12 ms before each relay call, nine of twelve fuzz workers failed within minutes). Now the world is quiet only when the process itself says nothing is outstanding: no file-system request and no
      // live frame in flight or jittered relay call, on two looks one turn of the event loop apart, with every replicator's queue empty and the state unchanged between the looks. Work that
      // only waits for the virtual clock (a retry timer) is not pending work: it is dormant until the clock moves, which is the point.
      if (process.env.MESH_WORLD_OLD_SETTLE) {                                  // (the previous rule, kept only to reproduce and show the failure it caused: quiet after `rounds` looks of unchanged state 15 real ms apart)
        const t1 = mono(); let l2 = ''; let sm = 0;
        while (mono() - t1 < maxMs) { for (const n of names) await devs[n].rep.idle(); await new Promise((r) => setTimeout(r, _pollMs)); const nw = await snapshot(); sm = nw === l2 ? sm + 1 : 0; l2 = nw; if (sm >= rounds) { const pend = process.getActiveResourcesInfo().filter((k) => !/Wrap$/.test(k) && k !== 'CloseReq'); log(`OLD-RULE called the world quiet; outstanding work at that moment: ${JSON.stringify(pend)}`); return; } }
        throw new Error(`world did not settle in ${maxMs} ms: ${l2}`);
      }
      const t0 = mono(); let last = ''; let same = 0; const need = Math.max(2, Math.min(rounds, 3));
      const pending = (): number => livePending().length;
      const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
      // WHY the limit is a guard against a hang, not the thing that decides the result (sixteen-device reconnect test, failed once in a full verify run at a load of about 10 with "did not settle in 300000 ms"): a real-time limit on
      // the WHOLE wait made a slow but progressing world fail by the clock on the wall. The limit now applies to a world that makes NO progress (neither the state nor the set of outstanding work changes) for `maxMs`, and an
      // absolute ceiling of ten times that stops a world that changes for ever; either way the error says what work was outstanding and what the state was.
      let progressAt = mono(); let lastPend = -1; const hardEnd = t0 + 10 * maxMs;
      while (mono() < hardEnd && mono() - progressAt < maxMs) {
        for (const n of names) await devs[n].rep.idle();
        await turn(); await turn();
        { const pn = pending(); if (pn !== lastPend) { lastPend = pn; progressAt = mono(); } }
        if (pending() > 0) { same = 0; if (process.env.MESH_WORLD_SETTLE_DEBUG && mono() - t0 > 5_000) fs.appendFileSync(process.env.MESH_WORLD_SETTLE_DEBUG, `${mono() - t0} ms waiting; outstanding ${JSON.stringify(livePending())}\n`); await (waitFs && fileSystemInFlight() > 0 ? fileSystemQuiet(2) : new Promise((r) => setTimeout(r, 2))); continue; }
        const now = await snapshot();
        if (now !== last) progressAt = mono();
        // WHY two turns first: the snapshot reads each copy's status from the store, which is itself file-system work; counted at once it would keep the world from ever being quiet (it was: millions of requests, no end). Its own requests finish within a turn or two.
        await turn(); await turn();
        if (pending() > 0) { same = 0; continue; }
        same = now === last ? same + 1 : 0; last = now;
        if (same >= need - 1) { if (process.env.MESH_WORLD_SETTLE_TRACE) fs.appendFileSync(`${process.env.MESH_WORLD_SETTLE_TRACE}.${process.pid}`, `v${clock.now()} r${mono() % 1_000_000} quiet after ${mono() - t0} ms; A ${JSON.stringify(devs[names[0]].rep.counters())}\n`); return; }
      }
      throw new Error(`world did not settle (${mono() - progressAt >= maxMs ? 'no progress for ' + maxMs : 'ceiling of ' + 10 * maxMs} ms): ${last} outstanding work ${JSON.stringify(livePending())} (in flight ${hub.inflight}, jittered ${jitterInflight.n})`);
    },
    /** Advance the virtual clock in steps, settling in between (so timers and frames interleave the way they would). */
    async elapse(ms: number, step = 5_000, fast = false): Promise<void> {
      for (let t = 0; t < ms; t += step) { await clock.advance(Math.min(step, ms - t)); await (fast ? world.settle(SETTLE_MS, 4, 3) : world.settle(SETTLE_MS)); }
    },
    /** An append as an adapter does it: the expected head is the writer's own current head unless the test names another (the product API requires it, review 3, finding 7). */
    async append(n: string, v: Buffer, ls: Buffer[], expected?: { lines: number; hash: string }): ReturnType<Replicator['appendLocal']> {
      const rep = devs[n].rep;
      let e = expected;
      if (!e) { try { const h = await devs[n].store.head(await rep.localId(v)); e = { lines: h.lines, hash: h.hash }; } catch { /* benign (test): no copy to read a head from; the real refusal below names the cause */ e = { lines: 0, hash: '' }; } }
      return rep.appendLocal(v, ls, e);
    },
    async create(n: string, version: Buffer, over: Partial<{ chatId: string; runtime: 'claude-code' | 'native' }> = {}): Promise<void> {
      await devs[n].rep.createVersion({ version, chatId: over.chatId ?? CHAT, runtime: over.runtime ?? 'claude-code', parent: null, forkLine: null, forkHash: null, token: null });
    },
    /** The store id of the current (lowest non-retired) incarnation of `v` on device `n`, or null. */
    /** (probes every incarnation the product allows, 0 to 32: review 8 found a copy at incarnation 17 that a probe of 0 to 7 could not see) */
    async localOf(n: string, v: Buffer): Promise<Buffer | null> {
      for (let inc = 0; inc <= 32; inc++) {
        const local = incarnationId(v, inc);
        try { await devs[n].store.head(local); return local; } catch { continue; /* benign (test helper): retired or never registered, try the next incarnation */ }
      }
      return null;
    },
    /** `localOf` that must exist. */
    async local(n: string, v: Buffer): Promise<Buffer> { const l = await world.localOf(n, v); if (!l) throw new Error(`${n} holds no copy of the version${process.env.MESH_REPLICATOR_STACK ? " " + (new Error().stack ?? "").split("\n").slice(2, 5).join(" | ") : ""}`); return l; },
    async heads(n: string, v: Buffer): Promise<{ lines: number; hash: string; conv: string }> {
      // WHY retried (review 7; the `damaged: <id>-1` family): the copy the lookup found can be retired by the replicator before the read; the next lookup finds the new one
      for (let k = 0; ; k++) {
        const local = await world.localOf(n, v);
        if (!local) return { lines: 0, hash: '', conv: '' };
        try { const h = await devs[n].store.head(local); return { lines: h.lines, hash: h.hash, conv: h.conversationHash }; } catch (e) { if ((e as { code?: string })?.code !== 'damaged' || k >= 5) throw e; await new Promise((r) => setTimeout(r, 20)); }
      }
    },
    /** Every line of version `v` on device `n` (current incarnation). */
    async readAll(n: string, v: Buffer): Promise<Buffer[]> {
      for (let k = 0; ; k++) {                                    // (retried for the same reason as `heads`)
        const local = await world.localOf(n, v);
        if (!local) return [];
        try {
          const h = await devs[n].store.head(local);
          if (h.lines === 0) return [];
          const r = await devs[n].store.read(local, 0, 0, h.lines);
          return r === 'evicted' ? [] : r;
        } catch (e) { if ((e as { code?: string })?.code !== 'damaged' || k >= 5) throw e; await new Promise((r) => setTimeout(r, 20)); }
      }
    },
    /** Take a device down and bring it up again over the same folder (its store reopened with the real file system). */
    async restart(n: string, opts: { graceful?: boolean; start?: boolean; fs?: Fs } = {}): Promise<WDev> {
      const d = devs[n]; log(`restart ${n} graceful=${opts.graceful !== false}`);
      // WHY idle first: a real kill ends in-flight work; here the old objects would otherwise keep writing into the folder the new ones are opening
      await d.rep.idle();
      d.rep.stop(); await d.link.stop();
      if (opts.graceful !== false) await d.store.close();
      else dropLockAsIfProcessDied(path.join(dirs[n], 'store'));
      d.carrier.newConnection();                                                  // (a restarted process is a new connection: the relay counts it from zero)
      const fresh = await make(n, opts.fs ?? realFs, opts.start !== false);
      devs[n] = fresh;
      return fresh;
    },
    /** Remove every device folder now (the fuzz runs thousands of worlds in one test; the helper only cleans after the test). */
    /** Change the step ceiling of every device (undefined: the product's default) from now on; steps already running keep the one they started with. */
    setStepLimit(ms: number | undefined): void { stepLimit.ms = ms; },
    cleanup(): void { fs.rmSync(worldRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); },   // (retries: a late write must not throw ENOTEMPTY into a passing test)
    async stopAll(): Promise<void> { for (const n of names) { devs[n].rep.stop(); await devs[n].link.stop(); try { await devs[n].store.close(); } catch { /* benign (test teardown): the store may already be closed by a restart */ } } },
  };
  // WHY: a test that fails only on a busy machine must explain itself: the last 120 things the world saw (virtual and real time of each) and every device's counters are printed with the failure, so the cause can be read instead of guessed
  try { onTestFailed(() => { console.log('WORLDDIAG ' + JSON.stringify({ counters: Object.fromEntries(names.map((n) => [n, devs[n].rep.counters()])), link: linkEvents, events: events.slice(-120) })); }); } catch { /* outside a test */ }
  return world;
}
export type World = Awaited<ReturnType<typeof repWorld>>;
export { vi };
