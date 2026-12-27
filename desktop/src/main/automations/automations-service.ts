// automations-service.ts — the one object the app's windows and phones talk to about automations
// (finishing Pages, step 4). It owns the saved automations (automation-store), the runner
// (automation-runner) and the schedule check (schedule), and tells every screen when something changed.
//
// WHY one service with small methods that each answer with the fresh list: the screens are drawn against
// `AutomationsBridge` (shared/automation-types.ts), where every change returns the whole list, so a
// window never shows a half-updated one.
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { readTranscriptPage } from '../transcript-page';
import { previewSessionKey } from '../../shared/chatsearch-refs';
import { atomicWrite } from '../atomic-write';
import type { AutomationRun, AutomationSummary, AutomationTranscript, AutomationWaiting } from '../../shared/automation-types';
import { checkJob } from './check-job';
import { SHOWN_DETAIL } from './mesh-history';
import { AutomationStore, type StoredAutomation } from './automation-store';
import { AutomationRunner, RESUME_NOTE_START, type RunEngine, type StartResult } from './automation-runner';
import { dueSince } from './schedule';
import { MeshRuns, type AutomationMesh } from './mesh-runs';
import { unsentFile } from './mesh-unsent';
import { removeClaudeJobSessions, removeClaudeSession } from './automation-sessions';
import { reportFailure } from '../report-failure';
import { hideEnding } from './run-brief';
import type { TranscriptEvent } from '../../shared/types';

export interface AutomationsServiceDeps {
  /** `~/.youcoded/automations` */
  dir: () => string;
  /** The engine that carries out an automation, chosen by which model runs it. */
  engineFor: (job: StoredAutomation) => RunEngine;
  /** Send the fresh list to every window and phone. */
  broadcast: (jobs: AutomationSummary[]) => void;
  now?: () => number;
  /** `~/.claude/projects`, where Claude Code saves a Claude run's session. Injected so tests never touch the real one. */
  claudeProjectsDir?: () => string;
  /** The set of devices this one belongs to, and why an automation cannot run here (mesh-runs.ts). */
  mesh?: AutomationMesh;
  cannotRun?: (job: StoredAutomation) => Promise<string | null>;
}

/** How often the schedule is checked (plan decision 6). */
const TICK_MS = 30_000;

/** The parts of a saved automation that the app works out itself; a screen can never set them. */
function stored(job: AutomationSummary): StoredAutomation {
  const { runsToday: _a, usage: _b, lastRun: _c, waiting: _d, next: _e, going: _f, ...rest } = job;
  return rest;
}

/** The run's replies without the closing lines. A streamed reply is joined first: a line can arrive in halves. */
function withoutEndings(events: TranscriptEvent[]): TranscriptEvent[] {
  const joined: TranscriptEvent[] = [];
  for (const e of events) {
    const last = joined[joined.length - 1];
    if (e.type === 'assistant-text' && last?.type === 'assistant-text' && e.data.partId && last.data.partId === e.data.partId) {
      joined[joined.length - 1] = { ...last, data: { ...last.data, text: `${last.data.text ?? ''}${e.data.text ?? ''}` } };
    } else joined.push(e);
  }
  return joined.flatMap((e): TranscriptEvent[] => {
    if (e.type !== 'assistant-text') return [e];
    const text = hideEnding(e.data.text ?? '');
    return text ? [{ ...e, data: { ...e.data, text } }] : [];
  });
}

export class AutomationsService {
  readonly store: AutomationStore;
  readonly runner: AutomationRunner;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The last moment the schedule was checked; times that came due after it have not been acted on. */
  private lastChecked: number;
  private ticking = false;
  private readonly mesh?: MeshRuns;

  constructor(private readonly deps: AutomationsServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.lastChecked = this.now();
    // WHY: deleting an automation, or a run falling off its list, also deletes the Claude Code session that run
    // saved (automation-sessions.ts proves each target is inside an automation's own folder first).
    const projects = (): string => (deps.claudeProjectsDir ?? (() => path.join(os.homedir(), '.claude', 'projects')))();
    this.store = new AutomationStore(deps.dir, {
      claudeSessionDropped: (jobId, sessionId) => removeClaudeSession(projects(), this.workDirFor(jobId), sessionId),
      claudeJobDropped: (jobId) => removeClaudeJobSessions(projects(), this.workDirFor(jobId)),
    });
    this.runner = new AutomationRunner({ store: this.store, engineFor: deps.engineFor, onChanged: () => this.changed(), now: this.now, total: async (id, own, quick) => this.mesh?.total(id, own, quick) ?? own });
    if (deps.mesh) this.mesh = new MeshRuns({
      mesh: deps.mesh, store: this.store, now: this.now, runs: (id) => this.store.runs(id),
      counts: (id) => this.store.counts(id, this.now()),
      question: (id) => this.question(id),
      transcript: (id, run, before) => this.transcriptHere(id, run, before),
      control: async (id, what) => {
        if (what.what === 'stop') { this.runner.stop(id, 'Stopped by you.'); this.changed(); return { ok: true }; }
        if (typeof what.question !== 'string') return { ok: false, reason: 'no longer waiting' };
        // a step too long to show over there is only allowed here (looked up for the very question being answered)
        const unseen = what.allow === true && (this.runner.askedDetail(id, what.question)?.length ?? 0) > SHOWN_DETAIL;
        return !unseen && await this.answerHere(id, what.allow === true, what.note, what.fromNowOn === true, what.question) ? { ok: true } : { ok: false, reason: 'no longer waiting' };
      },
      start: (id, reason, extra) => this.runner.start(id, reason, extra),
      noteMissed: (id, dueAt, why) => this.runner.noteMissed(id, dueAt, why),
      running: (id) => this.runner.isRunning(id),
      cannotRun: deps.cannotRun ?? (async () => null),
      unsent: unsentFile(path.join(deps.dir(), 'unsent.json')),
      changed: async (id) => { await this.runner.refresh(id); this.changed(); },
    });
  }

  /** Where a run keeps its notes and where its conversation is saved. */
  workDirFor(jobId: string): string { return path.join(this.deps.dir(), 'work', jobId); }
  transcriptFor(jobId: string, runId: string): string { return path.join(this.deps.dir(), 'runs', jobId, `${runId}.jsonl`); }

  // WHY coalesced: a run reports several changes in a row (started, waiting, answered); one list is sent
  // for the burst, not one per change.
  private pending = false;
  private readonly going = new Set<string>();
  private changed(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      // a question just asked, or answered, shows on the other devices at once
      void this.list().then(async (jobs) => {
        for (const j of jobs) {
          // also once when it has just ended: its cost and result are not left for the next look
          const now = this.runner.isRunning(j.id);
          if (now || this.going.has(j.id)) await this.mesh?.note(j.id);
          if (now) this.going.add(j.id); else this.going.delete(j.id);
        }
        return jobs;
      }).then((jobs) => this.deps.broadcast(jobs)).catch(() => { /* benign: the next change sends a fresh list */ });
    });
  }

  // ---- what the screens call (AutomationsBridge) -------------------------------------------------------------

  async list(): Promise<AutomationSummary[]> {
    const jobs = await this.runner.summaries();
    if (!this.mesh) return jobs;
    return Promise.all(jobs.map(async (job) => {
      const far = await this.mesh!.elsewhere(job.id);
      return {
        ...job, ...(far.last ? { lastRun: far.last } : {}), ...(far.going.length ? { going: true } : {}),
        ...(!job.waiting && far.waiting ? { waiting: { ...far.waiting.ask, on: far.waiting.on.name } } : {}),
      };
    }));
  }
  async runs(id: string): Promise<AutomationRun[]> {
    const local = await this.runner.runs(id);
    return this.mesh ? this.mesh.history(id, local) : local;
  }

  async save(job: AutomationSummary): Promise<AutomationSummary[]> {
    const checked = checkJob(stored(job));
    if (!checked) throw new Error('This automation could not be saved.');
    if (checked.enabled) delete checked.offHere;
    try { await this.store.save(checked); await this.mesh?.saved(job.id); } finally { await this.runner.refresh(job.id); this.changed(); }
    return this.list();
  }

  async setEnabled(id: string, enabled: boolean): Promise<AutomationSummary[]> {
    const job = await this.store.get(id);
    // WHY finally: a failed write still changed the list in memory, which runs follow and screens must show.
    if (job) { try { await this.store.save({ ...job, enabled, offHere: undefined }); await this.mesh?.saved(id); } finally { await this.runner.refresh(id); this.changed(); } }
    return this.list();
  }

  /** Run now. The answer says why when it did not start (the daily limit, its monthly limit). */
  async runNow(id: string): Promise<{ jobs: AutomationSummary[]; result: StartResult }> {
    const result = this.mesh ? await this.mesh.press(id, 'manual') : await this.runner.start(id, 'manual');
    return { jobs: await this.list(), result };
  }

  /** Stop what is going now. The automation stays on, with its run listed as stopped. */
  async stopRuns(id: string): Promise<AutomationSummary[]> {
    this.runner.stop(id, 'Stopped by you.');
    for (const device of (await this.mesh?.elsewhere(id))?.going ?? []) {
      if (!(await this.mesh!.control(device.id, id, { what: 'stop' }))?.ok) throw new Error(`Couldn’t reach ${device.name}.`);
    }
    this.changed();
    return this.list();
  }

  /** A run's conversation for "Open conversation". The app's own models save it as the run goes; Claude Code's
   *  is copied beside the run when its session is deleted (claude-engine.ts). */
  async transcript(id: string, runId: string, before?: number): Promise<AutomationTranscript> {
    const here = /^[A-Za-z0-9_-]{1,80}$/.test(id) && (await this.store.runs(id)).some((r) => r.id === runId);
    return (here ? null : await this.mesh?.farTranscript(id, runId, before)) ?? this.transcriptHere(id, runId, before);
  }

  private async transcriptHere(id: string, runId: string, before?: number): Promise<AutomationTranscript> {
    const missing = { ok: false as const, error: 'This run’s conversation wasn’t kept.' };
    // WHY checked: these two name files on disk and arrive from a screen (a paired phone included).
    if (![id, runId].every((n) => /^[A-Za-z0-9_-]{1,80}$/.test(n))) return missing;
    const own = this.transcriptFor(id, runId);
    const outcome = (await this.store.runs(id)).find((r) => r.id === runId)?.outcome;
    const going = outcome === 'running' || outcome === 'waiting';
    for (const [file, format] of [[own, 'native'], [own.replace(/\.jsonl$/, '.claude.jsonl'), 'claude']] as const) {
      if (!await fs.stat(file).then(() => true, () => false)) continue;
      // WHY the preview key: the screen files every event under the preview's own name, as for a past chat
      // (chatsearch-index/transcript-reader.ts); under the run's bare id nothing was drawn.
      const page = await readTranscriptPage({ jsonlPath: file, sessionId: previewSessionKey(runId), endOffset: before ?? null, format });
      // The "still preparing" markers would draw cards that never finish.
      const events = page.events
        .filter((e) => !(e.type === 'assistant-thinking' && !e.data.text && !e.data.partId))
        // WHY marked: the "carry on" note after a restart is the app's, and drew as words the person typed.
        // Marked like any message the app writes into a chat, it draws as a folded "System message" line.
        .map((e) => (e.type === 'user-message' && e.data.text?.startsWith(RESUME_NOTE_START) ? { ...e, data: { ...e.data, injected: 'automation-resume' } } : e));
      // WHY: a step the app was closed during never got a result, and would draw as running forever.
      const answered = new Set(events.filter((e) => e.type === 'tool-result').map((e) => e.data.toolUseId));
      // While it is still going, only a step from before its last restart is certainly over.
      const over = going ? events.map((e) => e.type === 'user-message' && e.data.injected === 'automation-resume').lastIndexOf(true) : events.length;
      const cut = events.slice(0, Math.max(0, over)).flatMap((e) => (e.type === 'tool-use' && e.data.toolUseId && !answered.has(e.data.toolUseId) ? [e.data.toolUseId] : []));
      return { ok: true, ...page, events: withoutEndings(events), reconcileInterruptedToolIds: cut };
    }
    // Claude Code's conversation is copied beside the run only when the run ends.
    return going ? { ok: false, error: 'This run is still going. Its conversation opens when it finishes.' } : missing;
  }

  /** `question`: the one that was on the screen. Without it only a question asked here can be answered. */
  async answer(id: string, allow: boolean, note?: string, fromNowOn?: boolean, question?: string): Promise<AutomationSummary[]> {
    if (await this.answerHere(id, allow, note, fromNowOn, question) || question === undefined) return this.list();
    const far = (await this.mesh?.elsewhere(id))?.waiting;
    // DRAFT words, not yet approved.
    const gone = 'That question is no longer waiting.';
    if (!far || far.ask.question !== question) throw new Error(gone);
    const a = await this.mesh!.control(far.on.id, id, { what: 'answer', question, allow, ...(note ? { note } : {}), ...(fromNowOn ? { fromNowOn } : {}) });
    if (!a?.ok) throw new Error(a ? gone : `Couldn’t reach ${far.on.name}.`);
    return this.list();
  }

  private async answerHere(id: string, allow: boolean, note?: string, fromNowOn?: boolean, question?: string): Promise<boolean> {
    const answered = await this.runner.answer(id, allow, note, fromNowOn, question);
    // the shared copy must carry "from now on", or the next look puts the old one back
    if (answered && fromNowOn) await this.mesh?.saved(id);
    return answered;
  }

  private async question(id: string): Promise<{ runId: string; ask: AutomationWaiting } | undefined> {
    const ask = (await this.runner.summaries()).find((j) => j.id === id)?.waiting;
    return ask && { runId: ask.runId, ask };
  }

  async remove(id: string): Promise<AutomationSummary[]> {
    await this.store.remove(id);
    await this.mesh?.saved(id);
    await this.runner.refresh(id); // stops a run that was going
    this.changed();
    return this.list();
  }

  // ---- what a page calls -------------------------------------------------------------------------------------

  /** A page's own button or event. WHY the link is checked here, in main: a page may only start an
   *  automation linked to it, whatever id its code sends (design-review ruling 3). */
  async startFromPage(pageId: string, idOrName: string, how: { kind: 'button' } | { kind: 'event'; data?: string }): Promise<StartResult> {
    // By id, or by its name: the page builder writes a button for "Shopping list" without knowing its id.
    const linked = (await this.store.list()).filter((j) => j.links.some((l) => l.kind === 'page' && l.id === pageId));
    const job = linked.find((j) => j.id === idOrName) ?? linked.find((j) => j.name === idOrName);
    if (!job) return { started: false, why: 'missing', message: 'This page has no automation by that name.' };
    // WHY one at a time from a page, whatever the automation's own "still running" setting: a page's code
    // can press its button in a loop, and nothing else bounds how many runs that starts.
    // A button is a press, run on the picked device. An event stays where it happened: a page's event carries no number to share.
    if (how.kind === 'button' && this.mesh) return this.mesh.press(job.id, 'button');
    return this.runner.start(job.id, how.kind, { oneAtATime: true, ...(how.kind === 'event' && how.data !== undefined ? { eventData: how.data } : {}) });
  }

  /** Every enabled automation started by this page's event of that name. */
  async eventFromPage(pageId: string, event: string, data?: string): Promise<StartResult[]> {
    const out: StartResult[] = [];
    for (const job of await this.store.list()) {
      if (job.start.kind !== 'event' || job.start.event !== event) continue;
      if (!job.links.some((l) => l.kind === 'page' && l.id === pageId)) continue;
      out.push(await this.runner.start(job.id, 'event', { oneAtATime: true, ...(data !== undefined ? { eventData: data } : {}) }));
    }
    return out;
  }

  /** A page is being deleted (step4f F-warning): each linked automation is deleted or kept, as the person chose. */
  async pageDeleted(pageId: string, deleteAutomations: string[]): Promise<void> {
    // WHY checked here: the list comes from a screen; only automations really linked to this page may go with it.
    const linked = new Set((await this.store.list()).filter((j) => j.links.some((l) => l.kind === 'page' && l.id === pageId)).map((j) => j.id));
    for (const id of deleteAutomations) { if (!linked.has(id)) continue; await this.store.remove(id); await this.mesh?.saved(id); await this.runner.refresh(id); }
    await this.store.unlinkPage(pageId);
    for (const job of await this.store.list()) { if (linked.has(job.id)) await this.mesh?.saved(job.id); await this.runner.refresh(job.id); }
    this.changed();
  }

  // ---- the schedule ------------------------------------------------------------------------------------------

  /** One look at the clock. Public so a wake-from-sleep signal can ask for a look at once. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const since = this.lastChecked;
      this.lastChecked = now;
      // With other devices, which one runs each due time is decided there (mesh-runs.ts).
      for (const job of (await this.mesh?.tick()) ? [] : await this.store.list()) {
        if (!job.enabled || job.start.kind !== 'schedule') continue;
        const due = dueSince(job.start, since, now);
        if (due.kind === 'none') continue;
        // WHY caught per automation: the clock has already moved on, so one that fails to start must not
        // take the others' due times with it.
        try {
          if (due.kind === 'due') { await this.runner.start(job.id, 'schedule'); continue; }
          // Missed while the app was closed or the computer asleep: what happens is this automation's own
          // setting (plan#S-start). "At another time" is handled by treating that time as today's due time.
          if (job.late === 'skip') await this.runner.noteMissed(job.id, due.dueAt);
          else if (job.late === 'fallback' && job.lateFallback) await this.runner.start(job.id, 'missed', { instruction: job.lateFallback });
          else if (job.late === 'later') this.runLater(job, now);
          else await this.runner.start(job.id, 'missed');
        } catch (err) {
          // WHY reported (hidden-failures rule): a scheduled run that never started is otherwise invisible. Its next due time is tried as usual.
          reportFailure({ what: 'start a scheduled automation', cause: err, where: 'Automations' });
        }
      }
      for (const [id, at] of [...this.later]) {
        if (at > now) continue;
        this.later.delete(id);
        await this.runner.start(id, 'missed');
      }
    } finally { this.ticking = false; }
    // Remembered on disk so the next time the app opens it knows which times it slept through.
    await fs.mkdir(this.deps.dir(), { recursive: true }).then(() => atomicWrite(this.checkedFile(), JSON.stringify({ checkedAt: this.lastChecked }))).catch(() => { /* benign: the next check writes it again */ });
  }

  private checkedFile(): string { return path.join(this.deps.dir(), 'checked.json'); }

  /** Missed runs waiting for their "run at another time" moment. Kept in memory: closing the app again
   *  before that time simply makes it a missed run once more at the next open. */
  private readonly later = new Map<string, number>();
  private runLater(job: StoredAutomation, now: number): void {
    const m = /^(\d{1,2}):(\d{2})$/.exec(job.lateAt ?? '');
    if (!m) { void this.runner.start(job.id, 'missed'); return; }
    const d = new Date(now);
    let at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime();
    // That time has already passed today: run now rather than wait a whole day for a late run.
    if (at <= now) at = now;
    this.later.set(job.id, at);
  }

  /** Begin checking the schedule. `since` = when the app last checked before it was closed, so times that
   *  came due while it was closed count as missed. */
  async startSchedule(since?: number): Promise<void> {
    if (this.timer) return;
    let from = since;
    if (from === undefined) {
      try { from = Number((JSON.parse(await fs.readFile(this.checkedFile(), 'utf8')) as { checkedAt?: unknown }).checkedAt); } catch { /* benign: first launch: nothing was missed */ }
    }
    if (this.timer) return;
    if (from !== undefined && Number.isFinite(from) && from < this.lastChecked) this.lastChecked = from;
    await fs.mkdir(this.deps.dir(), { recursive: true }).catch(() => {}); // benign: if the folder cannot be made, the first save reports it
    // Runs cut off when the app last closed carry on before anything new is started.
    // WHY reported, not thrown: a run that cannot be picked up must not stop the schedule, but the cause belongs in the log.
    await this.runner.recover().catch((err) => reportFailure({ what: 'pick up automation runs after a restart', cause: err, where: 'Automations' }));
    this.timer = setInterval(() => { void this.tick().catch((err) => reportFailure({ what: 'check which automations are due', cause: err, where: 'Automations' })); /* the next check tries again */ }, TICK_MS);
    // WHY unref: the schedule check must never keep the app from quitting.
    (this.timer as { unref?: () => void }).unref?.();
    await this.tick();
  }

  /** The app is closing: runs that end from now on were cut off, not failed (see AutomationRunner.beginQuit). */
  beginQuit(): void { this.runner.beginQuit(); }
  isQuitting(): boolean { return this.runner.isQuitting(); }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

}

let service: AutomationsService | null = null;
export function initAutomationsService(deps: AutomationsServiceDeps): AutomationsService {
  service?.stop();
  service = new AutomationsService(deps);
  return service;
}
export function getAutomationsService(): AutomationsService | null { return service; }
