// automation-store.ts — automations and their run history on disk (finishing Pages, step 4; build plan
// youcoded-dev/docs/active/specs/2026-11-07-pages-step4-automations-technical-design.md, decision 5).
//
// Three things under ~/.youcoded/automations/:
//   jobs.json              every automation's settings
//   usage.json             per automation: this month's dollars and tokens, and how many runs started today
//   runs/<jobId>/<id>.json one file per run, newest 50 kept
//
// WHY the store holds plain facts (times as numbers, no wording): the screens' shapes in
// shared/automation-types.ts carry ready-made sentences ("Today at 7:00"); those are written when a list is
// asked for, so a saved run never shows yesterday's "Today".
//
// WHY usage is its own file and not summed from the run files: only the newest 50 runs are kept, so a busy
// automation's month (and a daily limit above 50) could not be counted from them.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { reportFailure } from '../report-failure';
import { parseRunNote } from './automation-sessions';
import type { AutomationOutcome, AutomationSummary } from '../../shared/automation-types';

/** What is saved for an automation: its settings, without the parts worked out fresh each time it is listed. */
export type StoredAutomation = Omit<AutomationSummary, 'runsToday' | 'usage' | 'lastRun' | 'waiting' | 'next' | 'going'>;

/** One run as saved: the same facts the run list shows, with real times instead of worded ones. */
export interface StoredRun {
  id: string;
  /** Milliseconds since 1970, when it started. */
  startedAt: number;
  endedAt?: number;
  outcome: AutomationOutcome;
  summary: string;
  skipped?: string[];
  dollars?: number;
  tokens: number;
  /** What this run was asked to do, when it differs from the automation's own instruction (a late run's
   *  other instructions), and what a page sent with its event. Kept so a run picked up after the app was
   *  closed is given the same task, not a different one. */
  instruction?: string;
  eventData?: string;
}

interface UsageEntry {
  /** "2026-11" → that month's totals. Only the current month is kept. */
  month: string;
  dollars: number;
  tokens: number;
  /** "2026-11-14" → runs started that day. Only today is kept. */
  day: string;
  runsToday: number;
}

/** Newest runs kept per automation (plan decision 5). */
export const MAX_RUNS_KEPT = 50;

/** A saved file, or null when there is none yet. WHY nothing else reads as "none": the next save would write over
 *  every automation. One that will not parse is kept aside under a new name; one that cannot be read fails the call. */
async function readSaved<T>(file: string): Promise<T | null> {
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try { return JSON.parse(text) as T; } catch (err) {
    await fs.rename(file, `${file}.damaged-${Date.now()}`);
    reportFailure({ what: `read ${path.basename(file)} (the damaged file was kept beside it)`, cause: err, where: 'Automations' });
    return null;
  }
}

const pad = (n: number): string => String(n).padStart(2, '0');
/** WHY local time: the daily limit says "It can run again tomorrow", which means this device's midnight
 *  (design-review ruling 5). */
const dayKey = (at: number): string => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const monthKey = (at: number): string => dayKey(at).slice(0, 7);

/** WHY checked: ids become folder names, so one with a slash or dots could reach outside the runs folder. */
const safeId = (id: string): boolean => /^[A-Za-z0-9_-]{1,80}$/.test(id);

export class AutomationStore {
  private jobs: StoredAutomation[] | null = null;
  private usage: Record<string, UsageEntry> = {};
  private loading: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();

  /** WHY hooks and not a path here: a Claude run's saved session lives under ~/.claude/projects, which the store
   *  knows nothing about; the service says how to remove one so deleting a run or an automation leaves no
   *  orphan behind (and nothing else is touched). */
  constructor(private readonly dir: () => string, private readonly hooks: {
    /** One run's record was dropped: delete the Claude Code session it was using. */
    claudeSessionDropped?: (jobId: string, sessionId: string) => Promise<void>;
    /** An automation was deleted: delete every Claude Code session its runs saved. */
    claudeJobDropped?: (jobId: string) => Promise<void>;
  } = {}) {}

  private jobsFile(): string { return path.join(this.dir(), 'jobs.json'); }
  private usageFile(): string { return path.join(this.dir(), 'usage.json'); }
  private runsDir(jobId: string): string { return path.join(this.dir(), 'runs', jobId); }

  private async load(): Promise<void> {
    if (this.jobs) return;
    this.loading ??= (async () => {
      const u = await readSaved<{ usage?: Record<string, UsageEntry> }>(this.usageFile());
      this.usage = u?.usage && typeof u.usage === 'object' ? u.usage : {};
      const j = await readSaved<{ jobs?: unknown }>(this.jobsFile());
      this.jobs = Array.isArray(j?.jobs) ? j.jobs.filter((x): x is StoredAutomation => !!x && safeId(String((x as StoredAutomation).id))) : [];
    })().catch((err) => { this.loading = null; throw err; }); // the next call tries the disk again
    return this.loading;
  }

  /** One write at a time, in order; a failed write is logged, and retried by the next change. */
  private queue(work: () => Promise<void>): Promise<void> {
    const next = this.saving.catch(() => {}).then(work); // benign: the earlier failure was reported below; this only keeps the queue moving
    next.catch((err) => reportFailure({ what: 'save automations', cause: err, where: 'Automations' }));
    this.saving = next;
    return next;
  }
  private saveJobs(): Promise<void> {
    const body = JSON.stringify({ v: 1, jobs: this.jobs ?? [] });
    return this.queue(async () => { await fs.mkdir(this.dir(), { recursive: true }); await atomicWrite(this.jobsFile(), body); });
  }
  private saveUsage(): void {
    const body = JSON.stringify({ v: 1, usage: this.usage });
    void this.queue(async () => { await fs.mkdir(this.dir(), { recursive: true }); await atomicWrite(this.usageFile(), body); });
  }

  /** Resolves once every change so far is on disk (tests, and a clean quit). */
  whenSaved(): Promise<void> { return this.saving.catch(() => {}); } // benign: the earlier save already told its own caller; this only keeps the queue moving

  async list(): Promise<StoredAutomation[]> { await this.load(); return [...this.jobs!]; }

  async get(id: string): Promise<StoredAutomation | undefined> { await this.load(); return this.jobs!.find((j) => j.id === id); }

  /** Add an automation, or replace the one with the same id. Rejects when it did not reach the disk. */
  async save(job: StoredAutomation): Promise<void> {
    if (!safeId(job.id)) throw new Error('automation id not allowed');
    await this.load();
    const at = this.jobs!.findIndex((j) => j.id === job.id);
    const before = this.jobs![at];
    if (at >= 0) this.jobs![at] = job; else this.jobs!.push(job);
    try { await this.saveJobs(); } catch (e) {
      // The screen is told it was not saved, so it must not run on the unsaved settings either.
      const now = this.jobs!.indexOf(job);
      if (now >= 0) { if (before) this.jobs![now] = before; else this.jobs!.splice(now, 1); }
      throw e;
    }
  }

  /** Delete an automation with its settings, its counts and its saved runs (review deck S-delete). */
  async remove(id: string): Promise<void> {
    await this.load();
    const gone = this.jobs!.find((j) => j.id === id);
    this.jobs = this.jobs!.filter((j) => j.id !== id);
    // Its history goes only once the automation itself is off the disk, or it would return without it.
    try { await this.saveJobs(); } catch (e) {
      if (gone) this.jobs!.push(gone);
      throw e;
    }
    delete this.usage[id];
    this.saveUsage();
    if (safeId(id)) {
      void this.queue(async () => {
        // The Claude sessions first, then the folder that remembers which session each run used.
        await this.hooks.claudeJobDropped?.(id)?.catch(() => {}); // benign: a leftover session file is only disk space
        await fs.rm(this.runsDir(id), { recursive: true, force: true });
      });
      // Its work folder and the two small files a Claude run is started with.
      const work = path.join(this.dir(), 'work');
      void this.queue(async () => {
        await fs.rm(path.join(work, id), { recursive: true, force: true });
        await fs.rm(path.join(work, `${id}.brief.txt`), { force: true });
        await fs.rm(path.join(work, `${id}.mcp.json`), { force: true });
      });
    }
  }

  /** A page was deleted and the person chose Keep for its automations: they carry on, no longer linked to it. */
  async unlinkPage(pageId: string): Promise<void> {
    await this.load();
    let changed = false;
    this.jobs = this.jobs!.map((j) => {
      const links = j.links.filter((l) => !(l.kind === 'page' && l.id === pageId));
      if (links.length === j.links.length) return j;
      changed = true;
      return { ...j, links };
    });
    if (changed) void this.saveJobs();
  }

  // ---- counts ----------------------------------------------------------------------------------------------

  private entry(jobId: string, at: number): UsageEntry {
    const e = this.usage[jobId] ?? { month: monthKey(at), dollars: 0, tokens: 0, day: dayKey(at), runsToday: 0 };
    // WHY reset here and not on a timer: the count is only ever read or added to, so rolling it over at that
    // moment is always right, including after the computer slept through midnight.
    if (e.month !== monthKey(at)) { e.month = monthKey(at); e.dollars = 0; e.tokens = 0; }
    if (e.day !== dayKey(at)) { e.day = dayKey(at); e.runsToday = 0; }
    this.usage[jobId] = e;
    return e;
  }

  /** Runs started today and this month's use, as of `now`. */
  async counts(jobId: string, now = Date.now()): Promise<{ runsToday: number; dollars: number; tokens: number }> {
    await this.load();
    const e = this.entry(jobId, now);
    return { runsToday: e.runsToday, dollars: e.dollars, tokens: e.tokens };
  }

  /** Add what a step cost to this month's totals. */
  async addUsage(jobId: string, dollars: number, tokens: number, now = Date.now()): Promise<void> {
    await this.load();
    // A run still stopping after its automation was deleted must not bring its counts back.
    if (!this.jobs!.some((j) => j.id === jobId)) return;
    const e = this.entry(jobId, now);
    e.dollars += dollars;
    e.tokens += tokens;
    this.saveUsage();
  }

  // ---- runs ------------------------------------------------------------------------------------------------

  /** Record a run that is starting. WHY it counts on the day it starts: a run that begins at 23:59 and ends
   *  after midnight used up one of yesterday's runs, not today's (design-review ruling 5). */
  async startRun(jobId: string, run: StoredRun): Promise<void> {
    if (!safeId(jobId) || !safeId(run.id)) throw new Error('automation id not allowed');
    await this.load();
    this.entry(jobId, run.startedAt).runsToday += 1;
    this.saveUsage();
    this.writeRun(jobId, run);
    void this.queue(() => this.trim(jobId));
  }

  /** Save a run's newer state (it finished, is waiting, was stopped…). */
  async updateRun(jobId: string, run: StoredRun): Promise<void> {
    if (!safeId(jobId) || !safeId(run.id)) throw new Error('automation id not allowed');
    await this.load();
    // WHY: a run that ends just after its automation was deleted would otherwise write its folder back.
    if (!this.jobs!.some((j) => j.id === jobId)) return;
    this.writeRun(jobId, run);
  }

  private writeRun(jobId: string, run: StoredRun): void {
    const body = JSON.stringify(run);
    void this.queue(async () => {
      await fs.mkdir(this.runsDir(jobId), { recursive: true });
      await atomicWrite(path.join(this.runsDir(jobId), `${run.id}.json`), body);
    });
  }

  /** An automation's saved runs, newest first. */
  async runs(jobId: string): Promise<StoredRun[]> {
    if (!safeId(jobId)) return [];
    await this.whenSaved();
    let names: string[];
    try { names = await fs.readdir(this.runsDir(jobId)); } catch { return []; }
    const out: StoredRun[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const r = JSON.parse(await fs.readFile(path.join(this.runsDir(jobId), n), 'utf8')) as StoredRun;
        if (r && typeof r.id === 'string' && typeof r.startedAt === 'number') out.push(r);
      } catch { /* benign: a half-written or damaged run file is left out of the list rather than breaking it */ }
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Keep the newest runs only. Runs here inside the write queue, so it reads the folder directly. */
  private async trim(jobId: string): Promise<void> {
    let names: string[];
    try { names = await fs.readdir(this.runsDir(jobId)); } catch { return; }
    // WHY only the .json records are counted: a run's saved conversation (.jsonl) sits beside its record, and
    // counting it halved the runs kept and deleted the conversation of a run still waiting to be picked up.
    names = names.filter((n) => n.endsWith('.json'));
    if (names.length <= MAX_RUNS_KEPT) return;
    const dated: { n: string; at: number }[] = [];
    for (const n of names) {
      try { dated.push({ n, at: (JSON.parse(await fs.readFile(path.join(this.runsDir(jobId), n), 'utf8')) as StoredRun).startedAt ?? 0 }); }
      catch { dated.push({ n, at: 0 }); }
    }
    dated.sort((a, b) => b.at - a.at);
    for (const old of dated.slice(MAX_RUNS_KEPT)) {
      await fs.rm(path.join(this.runsDir(jobId), old.n), { force: true });
      // Its saved Claude Code session goes with it (the small file names which one), then the note itself.
      const noteFile = path.join(this.runsDir(jobId), `${old.n.slice(0, -'.json'.length)}.claude-session`);
      const sessionId = parseRunNote(await fs.readFile(noteFile, 'utf8').catch(() => ''))?.id ?? ''; // benign: a native run has no note
      if (sessionId) await this.hooks.claudeSessionDropped?.(jobId, sessionId)?.catch(() => {}); // benign: a leftover session file is only disk space
      await fs.rm(noteFile, { force: true });
      await fs.rm(`${noteFile}.allowed`, { force: true });
      // Its conversation goes with it.
      await fs.rm(path.join(this.runsDir(jobId), `${old.n.slice(0, -'.json'.length)}.jsonl`), { force: true });
      await fs.rm(path.join(this.runsDir(jobId), `${old.n.slice(0, -'.json'.length)}.jsonl.ran`), { force: true });
      await fs.rm(path.join(this.runsDir(jobId), `${old.n.slice(0, -'.json'.length)}.claude.jsonl`), { force: true });
    }
  }
}
