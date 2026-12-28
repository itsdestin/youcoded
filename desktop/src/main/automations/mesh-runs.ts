// Automations on a set of devices: each due time runs on ONE of them, or not at all. The automations engine asks here only
// when the Mesh is on and there is another device; otherwise its own schedule runs untouched.
//
// The rule that must never break: a due time runs at most once. When a device cannot be sure, it does not run.
//  - Every device works out the same pick from who is on; only the picked one acts.
//  - It reads what is claimed, asks every device that is on, writes its claim, and starts only once the claim is safe.
//  - Safe means the relay stored it, on a connection that never dropped since before the reading. With cloud caching off
//    the relay keeps no claims, so more than half of all devices must say yes and remember it.
import type { AutomationRun, AutomationTranscript, AutomationWaiting } from '../../shared/automation-types';
import type { StoredAutomation, StoredRun } from './automation-store';
import { mayLookAt } from '../peer-folder';
import { reportFailure } from '../report-failure';
import { checkJob } from './check-job';
import { historyRows, mergeHistory, mergeUsed, ownResults, ownUse, packResult, readHistory, readResults, readUsed, totalUse, writeUsed, type Counts, type Question, type Used } from './mesh-history';
import type { StartReason, StartResult } from './automation-runner';
import { dueSince, nextDue, wordWhen, canReadOtherZones } from './schedule';

export interface MeshAnswer { ok: boolean; reason?: string; data?: string; parts?: number }

export interface MeshPeers {
  self: string;
  /** Every member, this device included. */
  devices: { id: string; name: string; phone: boolean }[];
  superHost: string | null;
  /** The other members that are on, asked fresh. */
  online: string[];
  cloudCaching: boolean;
  /** Which connection to the relay this is; null when there is none. A new number after every drop. */
  link: number | null;
  /** The server's time, when it has said. */
  serverNow?: number;
}

/** What this needs from the Mesh (implemented in main/mesh). */
export interface AutomationMesh {
  /** Null: the Mesh is off, or there is no other device. */
  peers(): Promise<MeshPeers | null>;
  /** The automations' synced records. `caughtUp` false: they could not be read to the end.
   *  `quick`: what this device holds now, without waiting to hear the server (`caughtUp` is then false). */
  records(quick?: boolean): Promise<{ caughtUp: boolean; self?: string; list: { id: string; fields: Record<string, string | boolean> }[] }>;
  /** Saved on this device when it resolves; true once the relay has stored it too (false if it has not within seconds). */
  write(id: string, fields: Record<string, string | boolean>): Promise<boolean>;
  /** Null: no answer. */
  ask(device: string, body: string): Promise<MeshAnswer | null>;
  answerWith(fn: (from: string, body: string) => Promise<MeshAnswer>): void;
  /** Once after this device left its set or was removed ('left'), or had the Mesh switched off while in one ('off'). */
  leftSet(): Promise<'left' | 'off' | false>;
  /** Empty this device's own newest-only values of a deleted automation. */
  forget(id: string): Promise<void>;
}

export interface MeshRunsDeps {
  mesh: AutomationMesh;
  store: { list(): Promise<StoredAutomation[]>; get(id: string): Promise<StoredAutomation | undefined>; save(job: StoredAutomation): Promise<void>; remove(id: string): Promise<void> };
  start(id: string, reason: StartReason, extra?: { instruction?: string; oneAtATime?: boolean }): Promise<StartResult>;
  noteMissed(id: string, dueAt: number, why?: string): Promise<void>;
  running(id: string): boolean;
  runs(id: string): Promise<StoredRun[]>;
  /** What this device alone has run today and used this month. */
  counts(id: string): Promise<Counts>;
  /** The question a run here is waiting on. */
  question(id: string): Promise<Question | undefined>;
  /** Stop or answer asked for from another device. */
  control(id: string, what: Control): Promise<MeshAnswer>;
  /** A run's conversation as this device kept it. */
  transcript(id: string, run: string, before?: number): Promise<AutomationTranscript>;
  /** Why this device cannot run it (no model, not signed in, folder missing), or null. */
  cannotRun(job: StoredAutomation): Promise<string | null>;
  /** Automations arrived or went: tell the runner and the screens. */
  changed(id: string): Promise<void>;
  /** Ids changed here and not yet in the shared record; kept on disk. */
  unsent: { list(): Promise<string[]>; add(id: string): Promise<void>; remove(id: string): Promise<void> };
  now(): number;
  zone?: string;
}

/** `question` names the one that was on the screen: a yes never lands on another. */
export type Control = { what: 'stop' } | { what: 'answer'; question: string; allow: boolean; note?: string; fromNowOn?: boolean };
/** Runs of it on other devices that are on. */
export interface Elsewhere { going: { id: string; name: string }[]; waiting?: { on: { id: string; name: string }; ask: AutomationWaiting }; /** Another device's run, when it is newer than any here. */ last?: AutomationRun }

/** A conversation is sent in pieces of this many characters, each well inside one message. */
const PIECE = 200_000;
const MAX_PIECES = 100;
/** A device whose clock is further off than this is not agreed with. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** Far enough back for a weekly schedule's last time. */
const LOOK_BACK_MS = 8 * 24 * 3600_000;
// DRAFT words, not yet approved (also automation-words.ts).
const UNREACHED = 'Not run: couldn’t reach your other devices';
const PAUSED = 'Turned off here because your other devices still run it.';
// WHY other words: with the Mesh off this device cannot know whether any other one still runs them
const PAUSED_OFF = 'Turned off here when syncing was switched off, so it can’t run twice. Switch it on to run it here.';
const OWN_CLOCK = 'Not run: this device’s clock is wrong';
const MY_CLOCK = 'my clock is wrong';
const NOT_STARTED = 'Not run: syncing with your other devices couldn’t start';
const CLOCKS = 'the clocks disagree';

interface Shared { job: StoredAutomation; zone: string; since: number }
type Fields = Record<string, string | boolean>;

/** The record's definition, or null when it does not pass the same check as one made here: it is then left alone. */
function shared(f: Fields): Shared | null {
  try {
    const v = JSON.parse(String(f.def)) as Shared;
    const job = checkJob(v?.job);
    if (!job || !Number.isFinite(v.since) || typeof v.zone !== 'string') return null;
    if (canReadOtherZones()) new Intl.DateTimeFormat('en', { timeZone: v.zone }); // throws for a zone that cannot be worked with
    delete job.offHere; // this device's own note, never another's
    return { job, zone: v.zone, since: v.since };
  } catch { return null; /* benign: not an automation this build can read */ }
}
/** A folder another device wrote may only be looked at under peer-folder's rule; one already kept here stays. */
const foldersMayBeUsed = (job: StoredAutomation, have?: StoredAutomation): boolean =>
  job.tools.every((t) => t.kind !== 'folder' || !t.exact || mayLookAt(t.exact) || !!have?.tools.some((x) => x.exact === t.exact));
/** One record that cannot be handled is left out; the others go on. */
async function alone(what: string, work: () => Promise<unknown>): Promise<void> {
  try { await work(); } catch (cause) { reportFailure({ what, cause, where: 'Automations' }); }
}
/** By the server's time: a device that is off has no say in what runs. */
const wrongClock = (set: MeshPeers, now: number): boolean => set.serverNow !== undefined && Math.abs(now - set.serverNow) > CLOCK_SLACK_MS;
/** The devices that said they cannot run the run due at `slot`. */
function passed(f: Fields, slot: number): string[] {
  const [at, ids] = String(f.cannot ?? '').split('|');
  return Number(at) === slot && ids ? ids.split(',') : [];
}

/** The one device to run it, from those that are on: super-host, the last to run it, computers, phones; ties by id. */
export function pickDevice(set: MeshPeers, lastRunner: string, not: string[] = []): string | null {
  const rank = (d: MeshPeers['devices'][number]): number => (d.id === set.superHost ? 0 : d.id === lastRunner ? 1 : d.phone ? 3 : 2);
  const able = set.devices.filter((d) => (d.id === set.self || set.online.includes(d.id)) && !not.includes(d.id));
  return able.sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1))[0]?.id ?? null;
}

export class MeshRuns {
  /** Due times this device is claiming now, and ones it has told another device to take. */
  private readonly mine = new Set<string>();
  private readonly theirs = new Map<string, string>();
  private readonly presses = new Map<string, Promise<MeshAnswer>>();
  /** The due time this device was picked for and could not safely claim, and why. */
  private readonly blocked = new Map<string, { slot: number; why: string }>();
  private readonly seenRuns = new Map<string, string>();
  private readonly heard = new Map<string, Used>();
  /** The conversation each asking device is being sent. */
  private readonly sending = new Map<string, { key: string; data: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  private pressSeq = 0;

  constructor(private readonly d: MeshRunsDeps) {
    d.mesh.answerWith((from, body) => this.answer(from, body));
  }

  /** This device's time zone now: a phone's changes while running (headless/time-zone.ts). */
  private get zone(): string {
    // (without `Intl` the iPhone app names its zone in TZ, ios/YouCoded/BackendRunner.swift)
    return this.d.zone ?? (canReadOtherZones() ? Intl.DateTimeFormat().resolvedOptions().timeZone : process.env.TZ ?? '');
  }

  // ---- the shared list ---------------------------------------------------------------------------------------

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined /* benign: the caller has the failure */);
    return next;
  }
  private async fields(id: string, quick?: boolean): Promise<Fields> { return (await this.d.mesh.records(quick)).list.find((r) => r.id === id)?.fields ?? {}; }

  /** The person saved, switched on or off, or removed an automation here. */
  saved(id: string): Promise<void> {
    return this.serial(async () => {
      // Kept until it is in the shared record: the Mesh may not be able to take it now, and the older copy must not win.
      await this.d.unsent.add(id);
      await this.send();
    });
  }

  private async send(): Promise<void> {
    if (!(await this.d.mesh.peers())?.devices.length) return;
    for (const id of await this.d.unsent.list()) {
      const job = await this.d.store.get(id);
      const f = await this.fields(id);
      if (!job) { if (f.def !== undefined) await this.d.mesh.write(id, { deleted: true }); }
      else {
        const old = shared(f);
        // A changed time or a switch back on starts counting from now: nothing before this is owed.
        const fresh = !old || JSON.stringify(old.job.start) !== JSON.stringify(job.start) || (job.enabled && f.on === false);
        const next: Shared = { job: { ...job, offHere: undefined, enabled: true }, zone: old?.zone ?? this.zone, since: fresh ? this.d.now() : old.since };
        await this.d.mesh.write(id, { def: JSON.stringify(next), on: job.enabled });
      }
      await this.d.unsent.remove(id);
    }
  }

  /** Make this device's list the shared one. */
  sync(): Promise<void> {
    return this.serial(async () => {
      if (!(await this.d.mesh.peers())?.devices.length) return;
      await this.send();
      const records = (await this.d.mesh.records()).list;
      for (const r of records) await alone('take an automation from your other devices', async () => {
        const have = await this.d.store.get(r.id);
        if (r.fields.deleted === true) {
          if (have) { await this.d.store.remove(r.id); await this.d.changed(r.id); }
          await this.d.mesh.forget(r.id);
          return;
        }
        const s = shared(r.fields);
        if (!s || s.job.id !== r.id || !foldersMayBeUsed(s.job, have)) return;
        const job = { ...s.job, enabled: r.fields.on !== false };
        if (JSON.stringify(have) === JSON.stringify(job)) return;
        await this.d.store.save(job);
        await this.d.changed(r.id);
      });
      // What was made here before the device joined the others.
      for (const job of await this.d.store.list()) {
        if (records.some((r) => r.id === job.id)) continue;
        await this.d.mesh.write(job.id, { def: JSON.stringify({ job: { ...job, offHere: undefined, enabled: true }, zone: this.zone, since: this.d.now() } satisfies Shared), on: job.enabled });
      }
    });
  }

  // ---- the schedule ------------------------------------------------------------------------------------------

  /** The due times of every automation. False: there is no set of devices, so the engine's own schedule runs. */
  async tick(): Promise<boolean> {
    if (!(await this.d.mesh.peers())) {
      // WHY paused: the devices still in the set go on running these; a copy left on here would run them a second time
      const left = await this.d.mesh.leftSet();
      if (left) await this.pause(left === 'off' ? PAUSED_OFF : PAUSED);
      return false;
    }
    await this.sync();
    for (const job of await this.d.store.list()) {
      await alone('look at an automation’s schedule', async () => {
        if (job.enabled && job.start.kind === 'schedule') await this.consider(job);
        await this.publish(job.id);
      });
    }
    return true;
  }

  private async pause(why: string): Promise<void> {
    for (const job of await this.d.store.list()) {
      if (!job.enabled) continue;
      await this.d.store.save({ ...job, enabled: false, offHere: why });
      await this.d.changed(job.id);
    }
  }

  private async publish(id: string): Promise<void> {
    const set = await this.d.mesh.peers();
    if (!set || set.link === null) return;
    const f = await this.fields(id);
    if (!shared(f) || f.deleted === true) return;
    const lines = mergeHistory(readHistory(f.runs), set.self, await this.d.runs(id), await this.d.question(id));
    const text = lines.length ? JSON.stringify(lines) : '';
    if (text && text !== f.runs) await this.d.mesh.write(id, { runs: text });
    // each result once: a slot that names no listed run is free
    const have = ownResults(f);
    const listed = new Set(lines.map((l) => l.id));
    const free = have.map((r, i) => (r && listed.has(r.r) ? -1 : i)).filter((i) => i >= 0);
    for (const run of await this.d.runs(id)) {
      if (!listed.has(run.id) || run.outcome === 'missed' || run.outcome === 'running' || run.outcome === 'waiting' || have.some((r) => r?.r === run.id)) continue;
      const slot = free.shift();
      if (slot !== undefined) await this.d.mesh.write(id, { [`result${slot}`]: packResult(run) });
    }
    const counts = await this.d.counts(id);
    // the higher of the record and this device's own file, which may have been restored from an older one
    const used = counts.runsToday || counts.dollars || counts.tokens ? mergeUsed(this.used(id, f), { [set.self]: ownUse(counts, this.d.now()) }) : this.used(id, f);
    const spent = Object.keys(used).length ? writeUsed(used) : '';
    if (spent && spent !== f.used) await this.d.mesh.write(id, { used: spent });
    // WHY only the others' lines: this device's own changes already reach its screens, and telling them again from here loops
    const theirs = JSON.stringify(lines.filter((l) => l.by !== set.self));
    if (theirs !== (this.seenRuns.get(id) ?? '[]')) { this.seenRuns.set(id, theirs); await this.d.changed(id); }
  }

  private used(id: string, f: Fields): Used {
    const now = this.d.now();
    const all = mergeUsed(readUsed(writeUsed(this.heard.get(id) ?? {}), now), readUsed(f.used, now));
    this.heard.set(id, all);
    return all;
  }

  /** Tell the other devices now rather than at the next look. */
  async note(id: string): Promise<void> { await this.publish(id); }

  /** What every device has run and spent: the limits are for all of them together. Counted when this one is alone too. */
  async total(id: string, own: Counts, quick?: boolean): Promise<Counts> {
    const read = await this.d.mesh.records(quick);
    const self = read.self ?? (await this.d.mesh.peers())?.self;
    const f = read.list.find((r) => r.id === id)?.fields;
    if (!self || !f) return own;
    const used = mergeUsed(this.used(id, f), { [self]: ownUse(own, this.d.now()) });
    return totalUse(used, readHistory(f.runs), self, this.d.now());
  }

  /** The conversation of a run another device did, asked for now and kept nowhere here; null when no other device did it. */
  async farTranscript(id: string, run: string, before?: number): Promise<AutomationTranscript | null> {
    const set = await this.d.mesh.peers();
    const line = readHistory((await this.fields(id, true)).runs).find((l) => l.id === run);
    if (!set || !line || line.by === set.self) return null;
    const failed: AutomationTranscript = { ok: false, error: `Couldn’t reach ${set.devices.find((d) => d.id === line.by)?.name ?? 'that device'}.` };
    let data = '';
    // (the other device says how many pieces there are: it is not taken at its word)
    const tooLong: AutomationTranscript = { ok: false, error: 'Too long to show here.' };
    for (let part = 0, parts = 1; part < parts; part++) {
      const a = await this.d.mesh.ask(line.by, JSON.stringify({ t: 'transcript', id, run, part, ...(before === undefined ? {} : { before }) }));
      if (!a?.ok || a.data === undefined) return failed;
      data += a.data; parts = a.parts ?? 1;
      if (parts > MAX_PIECES || data.length > MAX_PIECES * PIECE) return tooLong;
    }
    try { return JSON.parse(data) as AutomationTranscript; } catch { return failed; /* benign: a piece was from another reading; Try again reads afresh */ }
  }

  async elsewhere(id: string): Promise<Elsewhere> {
    const out: Elsewhere = { going: [] };
    const set = await this.d.mesh.peers();
    if (!set?.devices.length) return out;
    const lines = readHistory((await this.fields(id, true)).runs);
    const newest = lines.find((l) => l.by !== set.self);
    if (newest && newest.at > ((await this.d.runs(id))[0]?.startedAt ?? 0)) out.last = historyRows(set, [newest], [], this.d.now(), readResults(await this.fields(id, true)))[0];
    for (const l of lines) {
      if (l.by === set.self || !set.online.includes(l.by) || (l.outcome !== 'running' && l.outcome !== 'waiting' && !l.ask)) continue;
      const device = { id: l.by, name: set.devices.find((d) => d.id === l.by)?.name ?? 'another device' };
      if (!out.going.some((g) => g.id === l.by)) out.going.push(device);
      if (l.ask && !out.waiting) out.waiting = { on: device, ask: l.ask };
    }
    return out;
  }

  /** null when that device did not answer. */
  async control(device: string, id: string, what: Control): Promise<MeshAnswer | null> {
    return this.d.mesh.ask(device, JSON.stringify({ t: 'control', id, ...what }));
  }

  /** The run list the person sees: this device's runs with what the others did. */
  async history(id: string, local: AutomationRun[]): Promise<AutomationRun[]> {
    const set = await this.d.mesh.peers();
    if (!set) return local;
    if (!set.devices.length) {
      if (!(await this.d.store.get(id))?.enabled) return local;
      return [{ id: 'not-started', when: wordWhen(this.d.now(), this.d.now()), outcome: 'missed', summary: NOT_STARTED, tokens: 0, seconds: 0 }, ...local];
    }
    const at = new Map((await this.d.runs(id)).map((r) => [r.id, r.startedAt]));
    const f = await this.fields(id, true);
    const rows = historyRows(set, readHistory(f.runs), local.map((run) => ({ at: at.get(run.id) ?? 0, run })), this.d.now(), readResults(f));
    const stuck = this.blocked.get(id);
    if (!stuck) return rows;
    const why: Pick<AutomationRun, 'summary' | 'where'> = stuck.why === UNREACHED ? { summary: '', where: 'unreached' } : { summary: stuck.why };
    return [{ id: `blocked-${stuck.slot}`, when: wordWhen(stuck.slot, this.d.now()), outcome: 'missed', tokens: 0, seconds: 0, ...why }, ...rows];
  }

  private async consider(job: StoredAutomation): Promise<void> {
    const { mesh } = this.d;
    const f = await this.fields(job.id);
    const s = shared(f);
    if (!s || job.start.kind !== 'schedule') return;
    // a time worked out on the wrong clock could run it a second time: left to a device that can work it out
    if (!canReadOtherZones() && s.zone !== this.zone) return;
    // A "count from" further ahead than now was written by a wrong clock; left standing it would stop the automation everywhere.
    const since = s.since > this.d.now() + 24 * 3600_000 ? 0 : s.since;
    const due = dueSince(job.start, Math.max(since, Number(f.claimed ?? 0), this.d.now() - LOOK_BACK_MS), this.d.now(), s.zone);
    // A time that could not be claimed and is now past is written down as missed, unless another device took it.
    const was = this.blocked.get(job.id);
    if (was && (due.kind === 'none' || due.dueAt !== was.slot)) {
      this.blocked.delete(job.id);
      if (Number(f.claimed ?? 0) < was.slot) await this.d.noteMissed(job.id, was.slot, was.why);
    }
    if (due.kind === 'none') return;
    const slot = due.dueAt;
    const key = `${job.id}@${slot}`;
    if (this.mine.has(key) || this.theirs.has(key)) return;
    // "At another time": the first such time after the one that was missed.
    if (due.kind === 'missed' && job.late === 'later' && job.lateAt && this.d.now() < nextDue({ kind: 'schedule', every: 'day', at: job.lateAt }, slot, s.zone)) return;

    this.mine.add(key);
    let claimed = false;
    try {
      // WHY who is on is asked before the records are read: a device missing from it stored its claim before it left.
      const set = await mesh.peers();
      if (!set) return;
      const not = passed(f, slot);
      const able = pickDevice(set, String(f.claimedBy ?? ''), not);
      if ((able ?? pickDevice(set, String(f.claimedBy ?? ''))) !== set.self) return;
      // pass it on to a device whose clock is right
      if (wrongClock(set, this.d.now())) { await mesh.write(job.id, { cannot: `${slot}|${[...not, set.self].join(',')}` }); this.blocked.set(job.id, { slot, why: OWN_CLOCK }); return; }
      let why: string | null = null;
      if (able) {
        why = await this.d.cannotRun(job);
        // Pass it on: the others now pick without this device. When nobody is left, the next look records why.
        if (why) { await mesh.write(job.id, { cannot: `${slot}|${[...not, set.self].join(',')}` }); return; }
      } else why = (await this.d.cannotRun(job)) ?? 'No device that is on can run it.';

      const read = await mesh.records();
      const stuck = (why = UNREACHED): void => { this.blocked.set(job.id, { slot, why }); };
      if (set.cloudCaching && (set.link === null || !read.caughtUp)) return stuck();
      const latest = read.list.find((r) => r.id === job.id)?.fields;
      if (latest?.deleted === true || Number(latest?.claimed ?? 0) >= slot) return;
      const answers = await Promise.all(set.online.map((d) => mesh.ask(d, JSON.stringify({ t: 'run', id: job.id, slot }))));
      if (answers.some((a) => a && !a.ok && a.reason !== CLOCKS && a.reason !== MY_CLOCK)) return;
      if (answers.some((a) => !a)) return stuck();
      // One device with a wrong clock does not hold up the others; when it is as likely to be this one, nothing runs, and says why.
      const yes = answers.filter((a) => a!.ok).length + 1;
      const off = set.online.filter((_, i) => !answers[i]!.ok && answers[i]!.reason === CLOCKS);
      // a device that says its own clock is wrong counts neither way
      const silent = answers.filter((a) => a!.reason === MY_CLOCK).length;
      if (off.length >= yes) return stuck(`Not run: the clocks on ${[set.self, ...off].map((d) => set.devices.find((x) => x.id === d)?.name ?? 'another device').join(' and ')} disagree`);
      if (!set.cloudCaching && yes * 2 <= set.devices.length - silent) return stuck();
      const stored = await mesh.write(job.id, { claimed: String(slot), claimedBy: set.self });
      if (set.cloudCaching && !(stored && (await mesh.peers())?.link === set.link)) return stuck();
      this.blocked.delete(job.id);
      claimed = true;

      if (why) await this.d.noteMissed(job.id, slot, why);
      else if (due.kind === 'due') await this.d.start(job.id, 'schedule');
      else if (job.late === 'skip') await this.d.noteMissed(job.id, slot);
      else if (job.late === 'fallback' && job.lateFallback) await this.d.start(job.id, 'missed', { instruction: job.lateFallback });
      else await this.d.start(job.id, 'missed');
    } finally {
      // Kept once claimed, so this run of the app never takes it up again.
      if (!claimed) this.mine.delete(key);
    }
  }

  // ---- presses -----------------------------------------------------------------------------------------------

  /** Run now, or a page's button: the same pick, asked once. */
  async press(id: string, reason: 'manual' | 'button'): Promise<StartResult> {
    const set = await this.d.mesh.peers();
    const job = await this.d.store.get(id);
    const extra = reason === 'button' ? { oneAtATime: true } : {};
    if (!set || !job) return this.d.start(id, reason, extra);
    const f = await this.fields(id);
    const here = await this.d.cannotRun(job);
    const to = pickDevice(set, String(f.claimedBy ?? ''), here ? [set.self] : []) ?? set.self;
    if (to === set.self) return this.d.start(id, reason, extra);
    const name = set.devices.find((d) => d.id === to)?.name ?? 'the other device';
    const answer = await this.d.mesh.ask(to, JSON.stringify({ t: 'press', id, reason, n: `${set.self}-${this.d.now()}-${this.pressSeq++}` }));
    if (answer?.ok) return { started: true, runId: '' };
    return { started: false, why: 'elsewhere', message: answer ? `${name}: ${answer.reason ?? 'It did not start.'}` : `No answer from ${name}. It may or may not have started.` };
  }

  // ---- questions from the others -----------------------------------------------------------------------------

  private async answer(from: string, body: string): Promise<MeshAnswer> {
    let q: { t?: unknown; id?: unknown; slot?: unknown; n?: unknown; reason?: unknown; run?: unknown; part?: unknown; before?: unknown };
    try { q = JSON.parse(body) as typeof q; } catch { return { ok: false, reason: 'unreadable' }; }
    const set = await this.d.mesh.peers();
    if (!set || typeof q.id !== 'string') return { ok: false, reason: 'unreadable' };
    const id = q.id;
    const job = await this.d.store.get(id);
    if (q.t === 'control') {
      const done = this.d.control(id, q as unknown as Control);
      // not waited for: the asker's patience is for the press, not for telling everyone
      void done.then(() => this.publish(id));
      return done;
    }
    if (q.t === 'transcript' && typeof q.run === 'string') {
      const part = Number(q.part) || 0;
      const key = `${id}/${q.run}/${q.before ?? ''}`;
      let held = this.sending.get(from);
      if (part === 0 || held?.key !== key) {
        held = { key, data: JSON.stringify(await this.d.transcript(id, q.run, typeof q.before === 'number' ? q.before : undefined)) };
        this.sending.set(from, held);
      }
      const parts = Math.ceil(held.data.length / PIECE);
      if (part >= parts - 1) this.sending.delete(from);
      return { ok: true, data: held.data.slice(part * PIECE, (part + 1) * PIECE), parts };
    }
    if (q.t === 'press' && typeof q.n === 'string') {
      // WHY remembered: the same press arriving twice starts one run.
      const have = this.presses.get(q.n);
      if (have) return have;
      const done = (async (): Promise<MeshAnswer> => {
        if (!job) return { ok: false, reason: 'That automation is not on this device yet.' };
        const why = await this.d.cannotRun(job);
        if (why) return { ok: false, reason: why };
        const r = await this.d.start(id, q.reason === 'button' ? 'button' : 'manual', q.reason === 'button' ? { oneAtATime: true } : {});
        return r.started ? { ok: true } : { ok: false, reason: r.message };
      })();
      this.presses.set(q.n, done);
      return done;
    }
    if (q.t !== 'run' || typeof q.slot !== 'number') return { ok: false, reason: 'unreadable' };
    const key = `${id}@${q.slot}`;
    if (wrongClock(set, this.d.now())) return { ok: false, reason: MY_CLOCK };
    if (q.slot > this.d.now() + CLOCK_SLACK_MS) return { ok: false, reason: CLOCKS };
    if (this.mine.has(key)) return { ok: false, reason: 'taken' };
    if ((this.theirs.get(key) ?? from) !== from) return { ok: false, reason: 'taken' };
    if (job?.overlap === 'skip-new' && this.d.running(id)) return { ok: false, reason: 'still running' };
    // Before any wait, so this device cannot start claiming it in between.
    this.theirs.set(key, from);
    const f = await this.fields(id);
    if (f.deleted === true) return { ok: false, reason: 'deleted' };
    if (Number(f.claimed ?? 0) >= q.slot && f.claimedBy !== from) return { ok: false, reason: 'taken' };
    // With cloud caching off a yes is the only other copy of the claim.
    if (!set.cloudCaching) await this.d.mesh.write(id, { claimed: String(q.slot), claimedBy: from });
    return { ok: true };
  }
}
