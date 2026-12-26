// A world of REAL MeshServices (key store, roster, link, replicator, chat feed) joined by the in-memory relay with the relay's own per-connection limits modelled
// (more than 300 messages in 10 s closes the connection, more than 100 holds in 10 s is refused: MemoryCarrier.rules), on a virtual clock the test moves by hand.
// This is the replicator test world (replicator-world.ts) one level up: there the replicator is built by hand; here `MeshService` builds it, exactly as the app does.
// Synthetic data only; temp folders only.
import { runsInFlightForTests } from '../../src/main/proc-runner/proc-runner';
import fs from 'node:fs';
import { createHook } from 'node:async_hooks';
import path from 'node:path';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { MemoryCarrier, MemoryHub } from './carrier-memory';
import type { Clock } from '../../src/main/mesh/replicator';
import { onTestFailed, vi } from 'vitest';
import { tmp } from './helpers';

/** A clock the test moves by hand. It starts at the real time of day so timestamps look real. */
export class Virtual implements Clock {
  #t = Date.now();
  #timers: Array<{ at: number; fn: () => void; dead: boolean }> = [];
  now(): number { return this.#t; }
  setTimeout(fn: () => void, ms: number): { cancel(): void } {
    // whole milliseconds, as a real timer and Date.now() are: a fractional "now" cannot be written into a signed entry
    const t = { at: this.#t + Math.ceil(ms), fn, dead: false };
    this.#timers.push(t);
    return { cancel: () => { t.dead = true; } };
  }
  /** Move time forward WITHOUT firing the timers in between (a month passing while nothing ran); overdue timers fire on the next `advance`, each once. Used by the storage-policy tests (30-day rule). */
  jump(ms: number): void { this.#t += ms; }
  async advance(ms: number, between: () => Promise<void> = async () => undefined): Promise<void> {
    const end = this.#t + ms;
    for (;;) {
      const due = this.#timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.#t = Math.max(this.#t, due.at); due.dead = true; due.fn();
      await between();
    }
    this.#t = end;
    this.#timers = this.#timers.filter((t) => !t.dead);
  }
}

export interface SDev { name: string; dir: string; home: string; claudeDir: string; nativeDir: string; agyDir: string; carrier: MemoryCarrier; svc: MeshService }

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

// WHY file-system work is counted here: process.getActiveResourcesInfo() does NOT list file-system requests at all (measured: a chain of 40 awaited fs.promises calls was
// still running after quiet() returned in 291 of 300 trials), so a step could be declared quiet while the service was still writing the previous step's files and the
// virtual clock then moved on over it (a timer armed thousands of virtual ms late). The async hook counts every file-system request from its start until it completes.
// Enabled once per test file on first use (each test file has its own module copy); it only observes.
const fsInFlight = new Set<number>();
let fsHook: ReturnType<typeof createHook> | null = null;
// WHY short real timers too: a fetch notices its answer by looking every 25 ms of REAL time. Virtual time must wait for that look,
// or a press "waits 30 s" while the answer is already in and the test reports a chat that never arrives.
const polls = new Set<number>();
function countFileSystemWork(): void {
  if (fsHook) return;
  fsHook = createHook({
    init(id, type, _by, r) {
      if (type.startsWith('FSREQ') || type === 'FILEHANDLECLOSEREQ') fsInFlight.add(id);
      const ms = type === 'Timeout' ? (r as { _idleTimeout?: number })._idleTimeout ?? 0 : 0;
      if (ms > 5 && ms <= 25) polls.add(id);
    },
    before(id) { polls.delete(id); },
    destroy(id) { fsInFlight.delete(id); polls.delete(id); },
  }).enable();
}

export function serviceWorld(names: string[], o: { relay?: false; feedWatch?: boolean; headsEveryMs?: number; /** the same-wifi direct path over real loopback sockets (test fence: env flag) */ direct?: boolean | 'told'; /** (`'told'`: devices also tell each other through the relay where they listen; with `true` a test dials by hand) */ /** false: do not watch for file-system requests (a world whose file system answers at once, tests/mesh/sim-fs.ts) */ countFs?: false; /** project files over the mesh (test fence: env flag) */ files?: boolean; /** real time and real timers (a test of the folder watcher); the virtual helpers are not used */ real?: boolean; /** devices that run as a super-host (the `keeper` option) */ keepers?: string[]; /** every device speaks the keeper path (offers over the relay's live lane) */ keeperPath?: boolean; /** the devices' folders, to start them again in another process */ dirs?: Record<string, string>; /** how often the storage policy sweeps by itself (default: the service's 6 hours) */ sweepEveryMs?: number } = {}) {
  if (o.countFs !== false) countFileSystemWork();
  const hub = new MemoryHub();
  const clock = new Virtual();
  const devs: Record<string, SDev> = {};
  const dirs: Record<string, string> = o.dirs ?? Object.fromEntries(names.map((n) => [n, tmp(`svcworld-${n}-`)]));
  const logs: string[] = [];

  /** Start (or restart, same folders) one device's service. */
  async function boot(n: string, extra: Partial<ConstructorParameters<typeof MeshService>[0]> = {}, signIn = true): Promise<SDev> {
    const dir = dirs[n];
    const claudeDir = path.join(dir, 'home', '.claude', 'projects');
    const nativeDir = path.join(dir, 'home', '.youcoded', 'sessions');
    const agyDir = path.join(dir, 'home', '.youcoded', 'antigravity-sessions');
    fs.mkdirSync(claudeDir, { recursive: true }); fs.mkdirSync(nativeDir, { recursive: true }); fs.mkdirSync(agyDir, { recursive: true });
    const carrier = hub.carrier(n);                       // a restart is a NEW connection: its limit counters start again
    if (o.relay !== false && !o.real) carrier.rules = { now: () => clock.now(), timer: (fn, ms) => { clock.setTimeout(fn, ms); } };
    const svc = new MeshService({
      userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, deviceName: n, platform: 'linux', log: (e, f) => logs.push(`${n} ${e} ${JSON.stringify(f ?? {})}`),
      carrier, ...(o.real ? {} : { clock }), replicator: true, chatRoots: [{ runtime: 'claude-code', dir: claudeDir }, { runtime: 'native', dir: nativeDir }, { runtime: 'antigravity', dir: agyDir }], feedWatch: o.feedWatch ?? false,
      ...(o.files ? { files: { env: { YOUCODED_MESH_FILES: '1' } } } : {}),
      ...(o.direct ? { direct: { env: { YOUCODED_MESH_DIRECT: '1' }, allowLoopback: true, bindHosts: ['127.0.0.1'], tell: o.direct === 'told' } } : {}),
      ...(o.keepers?.includes(n) ? { keeper: true } : {}),
      ...(o.keeperPath ? { keeperPath: true, holdingGraceMs: 2_000 } : {}),
      ...extra,
      // (a pretend device's disk is real and its clock is not, so a fetch looks minutes long: waited out in one ask)
      sideFirstAnswerMs: 30_000,
      genTakeoverMs: 150, headsEveryMs: o.headsEveryMs ?? 5_000, removeWaitMs: 200,
    });
    // WHY off while starting: the app connects to the relay only once its service is up (relay.start() comes last); connected earlier, frames arrive before anything can take them
    const wasOnline = carrier.online; carrier.online = false; carrier.dialing = !signIn;
    await svc.start();
    carrier.deviceHex = svc.status().deviceId;           // the relay stamps the sender's id on live frames; the world does it from the identity the service just made
    if (wasOnline && signIn) carrier.setOnline(true);    // signed in: the relay tells the others a device came on
    const d = { name: n, dir, home: path.join(dir, 'home'), claudeDir, nativeDir, agyDir, carrier, svc };
    devs[n] = d;
    return d;
  }

  const pending = (): number => process.getActiveResourcesInfo().filter((k) => !/Wrap$/.test(k) && k !== 'CloseReq' && k !== 'Timeout').length + fsInFlight.size + hub.inflight + runsInFlightForTests();   // git runs outside this process's sight (proc-runner)
  /** Wait (real time) until no file-system request or live frame is in flight on two looks, so a virtual step is never taken over work that has not run. */
  // WHY three minutes: one minute was passed by honest disk work on a machine busy with other builds; only a real hang ever gets this far
  async function quiet(maxMs = 180_000): Promise<void> {
    const t0 = performance.now(); let calm = 0; let looked = false;
    while (performance.now() - t0 < maxMs) {
      await turn(); await turn();
      if (pending() > 0) { calm = 0; await new Promise((r) => setTimeout(r, 2)); continue; }
      if (++calm < 3) continue;
      // (once per call: a fetch still unanswered keeps looking, and its answer may be waiting on virtual time)
      if (looked || polls.size === 0) return;
      looked = true; calm = 0;
      const due = [...polls]; while (due.some((id) => polls.has(id)) && performance.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`world did not go quiet in ${maxMs} ms: ${JSON.stringify(process.getActiveResourcesInfo())}`);
  }
  /** Advance virtual time in small steps, letting real work finish after every step, until `cond` holds. Returns the virtual milliseconds used; throws past `limitMs`. */
  async function until(cond: () => Promise<boolean> | boolean, what: string, limitMs: number, stepMs = 50): Promise<number> {
    let used = 0;
    await quiet();
    for (;;) {
      if (await cond()) return used;
      if (used >= limitMs) throw new Error(`not true within ${limitMs} virtual ms: ${what}\n${logs.slice(-15).join('\n')}`);
      await clock.advance(stepMs, quiet); used += stepMs;
      await quiet();
    }
  }
  /** A call that may wait on the clock (a paced send, a retry): time moves until it answers, and a call that never does fails by name.
   *  WHY never awaited bare: with the clock standing still such a wait has no end, and the test only times out, saying nothing. */
  async function during<T>(call: Promise<T>, what: string, limitMs = 600_000): Promise<T> {
    let done = false; const p = call.finally(() => { done = true; });
    p.catch(() => undefined /* benign: thrown to the caller below */);
    await until(() => done, what, limitMs, 250);
    return p;
  }
  /** Move virtual time forward by `ms` in steps of `stepMs`, quiet after each. */
  async function elapse(ms: number, stepMs = 5_000): Promise<void> {
    for (let t = 0; t < ms; t += stepMs) { await clock.advance(Math.min(stepMs, ms - t), quiet); await quiet(); }
  }
  /** Advance virtual time until every device that is on the relay reports every chat it advertises as in sync (a sweep or a let-go decided before that is refused by name, correctly, and the test would then measure timing, not the rule). */
  async function inSync(limitMs = 600_000): Promise<void> {
    await until(async () => {
      for (const d of Object.values(devs)) {
        if (d.svc.status().relay !== 'ready') continue;
        for (const h of await d.svc.repHeads()) if (h.status !== 'in-sync') return false;
      }
      return true;
    }, 'every device on the relay reports every chat in sync', limitMs, 1_000);
  }
  /** In-process pairing through the function-call pipe (the same as tests/mesh/service.test.ts). */
  async function pair(host: string, joiner: string): Promise<void> {
    const H = devs[host].svc; const J = devs[joiner].svc;
    const { room, code } = H.openPairing();
    let toHost: Buffer[] = [J.joinStart({ room: Buffer.from(room, 'hex'), code })];
    let decided = false;
    for (let i = 0; i < 20 && toHost.length; i++) {
      const toJoiner: Buffer[] = [];
    for (const m of toHost) toJoiner.push(...await H.hostPairingMessage('c', m));
      toHost = [];
      for (const m of toJoiner) toHost.push(...(await J.joinMessage(m)).out);
      const p = H.pairingPrompt();
      if (p && !decided) { decided = true; for (const m of await H.hostPairingDecide(p.conn, true)) toHost.push(...(await J.joinMessage(m)).out); }
      toHost.push(...J.joinDecide(true)); // the new device's person confirms the number (nothing happens until it is asked)
    }
    if (!J.inSet()) throw new Error('pairing did not finish');
  }
  async function stop(n: string): Promise<void> { await devs[n].svc.stop(); devs[n].carrier.setOnline(false); /* the relay sees the connection go */ }
  async function stopAll(): Promise<void> { for (const d of Object.values(devs)) await d.svc.stop().catch(() => undefined /* benign (test cleanup): a service already stopped */); }
  // WHY: a failure that only shows under load must explain itself (the cause of such a failure was found only because the last events were kept); the last service events of every device are printed with a failing test
  try { onTestFailed(() => { console.log('WORLDDIAG ' + JSON.stringify({ virtualNow: clock.now(), logs: logs.slice(-80) })); }); } catch { /* outside a test */ }
  return { hub, clock, devs, dirs, logs, boot, quiet, until, during, elapse, inSync, pair, stop, stopAll };
}

/** What was just written into this shared folder is in its history. WHY not one `pump()`: the folder watcher, on real time, holds a file it has just noticed out of the commit as
 *  still being written, and on a busy machine it notices before the round looks. A Stop made then does not have the change. */
export const saved = (d: { svc: MeshService }, root: string): Promise<void> =>
  vi.waitFor(async () => { if ((await d.svc.sharedProject(root)!.pump()).held) throw new Error('a file is still held as being written'); }, { timeout: 60_000, interval: 100 });

/** "Move this chat to `to`", asked on `by` as the screen does it: again while the answer is "still arriving" (30 virtual seconds of get-ready pass in under a real one), with time moving.
 *  WHY not awaited bare: see `during`. */
export async function moveAsAsked(w: ReturnType<typeof serviceWorld>, by: { svc: MeshService }, to: string, chat: string, press: string, what: string, o: { start?: boolean } = {}): Promise<Awaited<ReturnType<MeshService['moveChatTo']>>> {
  let r!: Awaited<ReturnType<MeshService['moveChatTo']>>;
  for (let ask = 0; ask < 20; ask++) {
    r = await w.during(by.svc.moveChatTo(to, chat, false, undefined, { ...o, press }), what);
    if (r.ok || r.reason !== 'chat-arriving') break;
    await w.elapse(2_000, 500);
  }
  return r;
}

