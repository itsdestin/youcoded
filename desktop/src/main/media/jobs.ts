// The video poller: the tool returns once the service accepts the job, and this watches it.
//   - ONE timer for all jobs, none when there are none; polls are free, the paid request is never repeated;
//   - an 'unknown' poll is never a verdict: transient ones back off; permanent ones end as unconfirmed, and so does the
//     deadline once the service answers "still working" (or stays unanswered for many asks after it);
//   - failed/cancelled/expired still count as "may have been charged": nothing says no money was billed;
//   - completed: download -> AI label -> files index -> settle; a dead app's jobs are adopted by the next.
//     A finished video is paid for: fetching it is retried for hours, and only a refusal or that window ends it.
// Every ending is written to the files index so a restart can still draw the card.
import { promises as fs } from 'fs';
import * as path from 'path';
import type { MediaJobFact, MediaJobReason, MediaServiceKey } from '../../shared/media-types';
import type { Job, MediaLedger } from './ledger';
import type { LabelKind, LabelResult } from './label';
import { MediaAbortError, MediaProviderError } from './errors';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoProvider } from './types';

/** The ledger's `Job` names only the first fields; the rest ride along in the JSON. */
export interface VideoJobRow {
  /** Job id IS the media id: the card draws from the tool result's media id. */
  id: string;
  chargeId: string; account: string; estimate: number;
  chatKey: string; provider: VideoProvider; jobId: string; model: string; durationSec: number; videoUri?: string;
  /** Extension and any "(2)" are added at the end. */
  dir: string; stem: string;
  /** The maker as shown on the file ("Google Veo 3.1 Lite") and who is paid. */
  maker: string; service: MediaServiceKey;
  startedAt: number;
  /** Set once the service says it finished (kept, so a restart still knows). */
  done?: { costUsd: number; costComputed: boolean };
}

export interface VideoFileExtras { durationSec?: number; jobState?: 'failed' | 'unconfirmed'; jobReason?: MediaJobReason; chargeId?: string; service?: MediaServiceKey; jobDetail?: string }

export interface MediaJobsDeps {
  ledger: Pick<MediaLedger, 'putJob' | 'removeJob' | 'adoptOrphanJobs' | 'settle' | 'markUnconfirmed' | 'recordFile' | 'view'>;
  /** undefined = the account or its key is gone; a key that could not be read throws, and is asked for again. */
  keyForRow(id: string): Promise<string | undefined>;
  video: { pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult>; downloadVideo(job: VideoJob, dest: string, o: VideoPollOptions): Promise<{ bytes: number }> };
  writeLabel: (file: string, kind: LabelKind, info: { maker: string; madeAt: string }) => Promise<LabelResult>;
  /** Tell every window of this chat (the caller turns it into a session:live fact). */
  publish(chatKey: string, jobs: MediaJobFact[]): void;
  now?: () => number;
  log?: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
  baseDelayMs?: number; maxDelayMs?: number; deadlineMs?: number;
}

// A clip takes 1-5 minutes; 30 is far past normal.
const BASE_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;
const DEADLINE_MS = 30 * 60_000;
// Failed attempts to fetch a finished video. Counted, not timed, so sleep does not use them up: about 6 awake hours.
const MAX_DOWNLOAD_TRIES = 360;
// Past the deadline, this many asks in a row with no answer end the job: about 30 awake minutes at the slowest pace.
const LATE_UNANSWERED_ASKS = 30;
// A service that never answers would otherwise hold its job past the deadline.
const POLL_TIMEOUT_MS = 30_000;
// No new byte this long = stuck.
const DOWNLOAD_STALL_MS = 60_000;
const STALL_CHECK_MS = 10_000;
// Each download is a long stream and a disk write.
const MAX_STEPS_AT_ONCE = 3;
// Another app's jobs become ours if it dies.
const FOREIGN_RECHECK_MS = 60_000;
const MAX_TAIL_TRIES = 10;

/** Each flag is set as its step succeeds, so a retry repeats only what is missing. */
interface Saved { file: string; name: string; cost: number; costComputed: boolean; madeAt: string; recorded: boolean; settled: boolean; tries: number }

interface Live {
  row: VideoJobRow;
  nextAt: number; misses: number; downloadTries: number;
  /** Unanswered asks in a row since the deadline passed. */
  lateMisses: number;
  /** Deadline clock: job start, or adoption. */
  since: number;
  abort: AbortController; stopped: boolean; busy: boolean;
  saved?: Saved;
  /** Finished, and fetching it has already failed (or an earlier run left it unfetched): the card says so and Stop is gone. */
  saving: boolean;
  fact: MediaJobFact;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export class MediaJobs {
  private readonly jobs = new Map<string, Live>();
  /** Unfinished jobs only; a finished one is answered by its file record. */
  private readonly facts = new Map<string, { chatKey: string; fact: MediaJobFact }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private foreignTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly foreignChats = new Set<string>();
  private steps = 0;
  private inService = 0;
  private disposed = false;
  private readonly now: () => number;
  private readonly base: number; private readonly max: number; private readonly deadline: number;

  constructor(private readonly d: MediaJobsDeps) {
    this.now = d.now ?? Date.now;
    this.base = d.baseDelayMs ?? BASE_DELAY_MS; this.max = d.maxDelayMs ?? MAX_DELAY_MS; this.deadline = d.deadlineMs ?? DEADLINE_MS;
  }
  private log(level: 'INFO' | 'WARN', msg: string, data?: unknown) { try { this.d.log?.(level, msg, data); } catch { /* benign: logging must not matter */ } }

  /** A row with no job id before the paid request, so a crash in between is written off honestly. */
  async reserve(row: VideoJobRow): Promise<void> {
    await this.d.ledger.putJob(row.chatKey, { ...row, jobId: '' } as unknown as Omit<Job, 'owner'>);
  }

  /** The paid request failed. */
  async discard(chatKey: string, id: string): Promise<void> { await this.d.ledger.removeJob(chatKey, id).catch(() => {}); } // benign: removing a finished job row; a leftover row is cleaned on the next start

  /** Ledger FIRST, so a crash is adopted, not lost. */
  async start(row: VideoJobRow): Promise<void> {
    await this.d.ledger.putJob(row.chatKey, row as unknown as Omit<Job, 'owner'>);
    this.register(row);
  }

  /** At startup: take over dead apps' jobs. Returns the count. */
  async adopt(): Promise<number> {
    const got = (await this.d.ledger.adoptOrphanJobs()) as unknown as VideoJobRow[];
    for (const row of got) {
      // Crash between "settled" and "job removed": the money is already decided.
      const charge = this.d.ledger.view(row.chatKey).charges.find((c) => c.id === row.chargeId);
      if (!charge || charge.state !== 'sent') { await this.d.ledger.removeJob(row.chatKey, row.id).catch(() => {}); continue; } // benign: removing an unusable job row; a leftover row is cleaned on the next start
      this.register(row);
    }
    return got.length;
  }

  private register(row: VideoJobRow): void {
    const fact: MediaJobFact = { mediaId: row.id, state: 'making', ...(row.done ? { saving: true } : {}) };
    const saving = !!row.done;
    // since = now: an adopted job may be hours old yet finished.
    this.jobs.set(row.id, { row, nextAt: this.now() + this.base, misses: 0, lateMisses: 0, downloadTries: 0, since: this.now(), abort: new AbortController(), stopped: false, busy: false, saving, fact });
    this.setFact(row.chatKey, fact);
    this.schedule();
  }

  // ---- facts ----
  private setFact(chatKey: string, fact: MediaJobFact): void {
    const before = this.facts.get(fact.mediaId);
    this.facts.set(fact.mediaId, { chatKey, fact });
    const live = this.jobs.get(fact.mediaId); if (live) live.fact = fact;
    // A poll that learned nothing must not redraw.
    if (before && JSON.stringify(before.fact) === JSON.stringify(fact)) return;
    this.d.publish(chatKey, this.factsFor(chatKey));
  }
  private dropFact(chatKey: string, mediaId: string): void {
    this.facts.delete(mediaId);
    this.d.publish(chatKey, this.factsFor(chatKey));
  }
  /** Includes a job another running app owns (in the ledger, not here). */
  factsFor(chatKey: string): MediaJobFact[] {
    const out: MediaJobFact[] = [];
    for (const v of this.facts.values()) if (v.chatKey === chatKey) out.push(v.fact);
    let foreign = false;
    for (const j of this.d.ledger.view(chatKey).jobs) if (!this.facts.has(j.id)) { out.push({ mediaId: j.id, state: 'making' }); foreign = true; }
    if (foreign) { this.foreignChats.add(chatKey); this.scheduleForeign(); }
    return out;
  }
  /** A chat just opened or resumed. */
  republish(chatKey: string): void { const f = this.factsFor(chatKey); if (f.length) this.d.publish(chatKey, f); }

  /** Only while another app's job exists in a chat we showed. */
  private scheduleForeign(): void {
    if (this.foreignTimer || this.disposed || this.foreignChats.size === 0) return;
    this.foreignTimer = setTimeout(() => { this.foreignTimer = null; void this.recheckForeign(); }, FOREIGN_RECHECK_MS);
    (this.foreignTimer as { unref?: () => void }).unref?.();
  }
  private async recheckForeign(): Promise<void> {
    if (this.disposed) return;
    await this.adopt().catch((e) => this.log('WARN', 'media: could not look for other apps\' jobs', { error: String(e) }));
    for (const k of [...this.foreignChats]) if (!this.d.ledger.view(k).jobs.some((j) => !this.facts.has(j.id))) this.foreignChats.delete(k);
    this.scheduleForeign();
  }

  // ---- the one timer ----
  private schedule(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.disposed || this.steps >= MAX_STEPS_AT_ONCE) return;
    const waiting = [...this.jobs.values()].filter((j) => !j.busy);
    if (waiting.length === 0) return;
    const next = Math.min(...waiting.map((j) => j.nextAt));
    this.timer = setTimeout(() => { this.timer = null; this.tick(); }, Math.max(0, next - this.now()));
    // The poller must not keep the app alive at quit.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Each due job runs on its own, so a slow one never blocks others. */
  private tick(): void {
    if (this.disposed) return;
    const due = [...this.jobs.values()].filter((j) => j.nextAt <= this.now() && !j.busy);
    for (const j of due) {
      if (this.steps >= MAX_STEPS_AT_ONCE) break;
      this.steps++;
      void this.step(j).catch((e) => this.log('WARN', 'media: video poll step failed', { error: String(e) })).finally(() => { this.steps--; this.schedule(); });
    }
    this.schedule();
  }

  /** A call that never answers is "could not ask", never a verdict. */
  private async inService_<T>(j: Live, ms: number, call: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; why: 'timeout' | 'aborted' }> {
    const cut = new AbortController();
    const signal = AbortSignal.any([j.abort.signal, cut.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((res) => { timer = setTimeout(() => { cut.abort(); res('timeout'); }, ms); });
    this.inService++;
    try {
      const got = await Promise.race([call(signal).then((value) => ({ value })), timedOut]);
      return got === 'timeout' ? { ok: false, why: 'timeout' } : { ok: true, value: got.value };
    } catch (e) {
      if (j.stopped || this.disposed || e instanceof MediaAbortError || (e as Error)?.name === 'AbortError') return { ok: false, why: cut.signal.aborted ? 'timeout' : 'aborted' };
      throw e;
    } finally { clearTimeout(timer); this.inService--; }
  }

  private jobOf(row: VideoJobRow): VideoJob {
    return { provider: row.provider, jobId: row.jobId, model: row.model, durationSec: row.durationSec, ...(row.videoUri ? { videoUri: row.videoUri } : {}) };
  }

  private async step(j: Live): Promise<void> {
    j.busy = true;
    try {
      const { row } = j;
      if (j.saved) return await this.finishSaved(j);
      // No job id: the app ended before the service answered.
      if (!row.jobId) return await this.finish(j, 'lost');
      let key: string | undefined;
      let r: VideoPollResult;
      try {
        const saved = await this.d.keyForRow(row.account);
        // The paying account is gone, so nothing can ask.
        if (!saved) return await this.finish(j, 'lost');
        key = saved;
        const got = await this.inService_(j, POLL_TIMEOUT_MS, (signal) => this.d.video.pollVideo(this.jobOf(row), { key: saved, signal }));
        if (!got.ok) { if (j.stopped || this.disposed) return; r = { state: 'unknown', error: 'no answer in time' }; } else r = got.value;
      } catch (e) {
        r = { state: 'unknown', error: String((e as Error)?.message ?? e) }; // a throw we did not expect is "could not ask", never a verdict
      }
      if (j.stopped) return;
      switch (r.state) {
        case 'completed': return await this.download(j, r, key!);
        case 'failed': case 'cancelled': case 'expired': return await this.finish(j, r.state, r.error);
      }
      // Finished already: nothing but a refusal or the retry window may end it.
      if (row.done) {
        if (r.state === 'unknown' && r.permanent) return await this.unsaved(j);
        return await this.retryDownload(j, r.error);
      }
      // Deadline checked only after asking: a video finished while the app was closed must still download.
      const late = this.now() - j.since > this.deadline;
      if (r.state === 'queued' || r.state === 'running') {
        if (late) return await this.finish(j, 'timed-out');
        return this.progress(j, r);
      }
      // unknown says nothing about the money: transient = ask slower; permanent (401/404) = "may have been charged".
      if (r.permanent) return await this.finish(j, 'lost', r.error);
      // WHY counted in asks, not clock time: sleep passes the deadline, and the first ask after waking finds no network.
      if (late && ++j.lateMisses > LATE_UNANSWERED_ASKS) return await this.finish(j, 'timed-out');
      j.misses++; j.nextAt = this.now() + Math.min(this.max, this.base * 2 ** j.misses);
      this.log('INFO', 'media: video poll could not be answered', { id: row.id, error: r.error });
    } finally { j.busy = false; }
  }

  private progress(j: Live, r: VideoPollResult): void {
    j.misses = 0; j.lateMisses = 0; j.nextAt = this.now() + this.base;
    // Scale is undocumented; above 1 means percent.
    const p = typeof r.progress === 'number' && Number.isFinite(r.progress) ? clamp01(r.progress > 1 ? r.progress / 100 : r.progress) : undefined;
    const fact: MediaJobFact = { mediaId: j.row.id, state: 'making' };
    if (p !== undefined) {
      fact.progress = p;
      const elapsed = (this.now() - j.row.startedAt) / 1000;
      // Too early to estimate.
      if (p >= 0.1 && p < 1) fact.etaSec = Math.round((elapsed * (1 - p)) / p / 30) * 30 || 30; // 30 s steps, so the card does not redraw every poll
    }
    this.setFact(j.row.chatKey, fact);
  }

  /** True when the file is saved (`j.saved` says what is left). */
  private async download(j: Live, r: VideoPollResult, key: string): Promise<void> {
    const { row } = j;
    if (!row.done) {
      row.done = { costUsd: r.costUsd ?? row.estimate, costComputed: r.costComputed ?? false };
      await this.d.ledger.putJob(row.chatKey, row as unknown as Omit<Job, 'owner'>).catch((e) => this.log('WARN', 'media: could not note that a video is finished', { error: String(e) }));
    }
    const cost = r.costUsd ?? row.done.costUsd;
    const madeAt = new Date(this.now()).toISOString();
    let file = '', name = '';
    try {
      await fs.mkdir(row.dir, { recursive: true });
      for (let n = 1; ; n++) {
        name = `${row.stem}${n === 1 ? '' : ` (${n})`}.mp4`; file = path.join(row.dir, name);
        // wx placeholder: never overwrite a file; the download renames over it.
        try { await fs.writeFile(file, '', { flag: 'wx' }); break; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 999) throw e; }
      }
      const placed = file;
      // A stream that stops delivering must not hold the job forever.
      const stall = new AbortController();
      let lastSize = -1, lastMove = this.now(), watch: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        watch = setTimeout(() => {
          void fs.stat(placed + '.part').then((st) => st.size, () => 0).then((size) => {
            if (size !== lastSize) { lastSize = size; lastMove = this.now(); }
            if (this.now() - lastMove >= DOWNLOAD_STALL_MS) stall.abort(); else check();
          });
        }, STALL_CHECK_MS);
        (watch as { unref?: () => void }).unref?.();
      };
      check();
      try {
        const got = await this.inService_(j, 24 * 3600_000, (signal) => this.d.video.downloadVideo(this.jobOf(row), file, { key, signal: AbortSignal.any([signal, stall.signal]) }));
        if (!got.ok) throw new MediaAbortError(true);
      } finally { clearTimeout(watch); }
    } catch (e) {
      if (file) await fs.rm(file, { force: true }).catch(() => {}); // benign: deleting a half-written file; a leftover is harmless
      if (j.stopped || this.disposed) return;
      if (e instanceof MediaProviderError && e.permanent) return await this.unsaved(j);
      return await this.retryDownload(j, String((e as Error)?.message ?? e));
    }
    // Stop may have arrived with the last bytes.
    if (j.stopped) { await fs.rm(file, { force: true }).catch(() => {}); return; } // benign: deleting a half-written file; a leftover is harmless
    j.saved = { file, name, cost, costComputed: r.costComputed ?? false, madeAt, recorded: false, settled: false, tries: 0 };
    return await this.finishSaved(j);
  }

  private async retryDownload(j: Live, why?: string): Promise<void> {
    j.downloadTries++;
    j.saving = true;
    this.setFact(j.row.chatKey, { mediaId: j.row.id, state: 'making', saving: true });
    this.log('WARN', 'media: video download failed', { id: j.row.id, tries: j.downloadTries, error: why });
    if (j.downloadTries >= MAX_DOWNLOAD_TRIES) return await this.unsaved(j);
    j.nextAt = this.now() + Math.min(this.max, this.base * 2 ** j.downloadTries);
  }

  /** It finished, so it was billed: settle even though saving failed. */
  private async unsaved(j: Live): Promise<void> {
    const { row } = j;
    await this.d.ledger.settle(row.chatKey, row.chargeId, row.done?.costUsd ?? row.estimate).catch((e) => this.log('WARN', 'media: could not settle a charge', { error: String(e) }));
    await this.end(j, { state: 'failed', reason: 'download' }, { jobState: 'failed' });
  }

  /** Each step retries alone: the video is saved and paid, never download it again. */
  private async finishSaved(j: Live): Promise<void> {
    const { row } = j; const s = j.saved!;
    try {
      if (!s.recorded) {
        // Best-effort label.
        await this.d.writeLabel(s.file, 'mp4', { maker: row.maker, madeAt: s.madeAt }).catch(() => undefined); // benign: the mp4 label is a nicety; the video is already saved
        const real = await fs.realpath(s.file);
        const rec = { path: real, kind: 'video', chatKey: row.chatKey, name: s.name, maker: row.maker, costUsd: s.cost, costComputed: s.costComputed, madeAt: s.madeAt, mime: 'video/mp4', durationSec: row.durationSec };
        await this.d.ledger.recordFile(row.id, rec);
        s.recorded = true;
      }
      if (!s.settled) { await this.d.ledger.settle(row.chatKey, row.chargeId, s.cost); s.settled = true; }
      await this.d.ledger.removeJob(row.chatKey, row.id);
    } catch (e) {
      s.tries++;
      this.log('WARN', 'media: could not finish saving a video, will retry', { id: row.id, tries: s.tries, error: String((e as Error)?.message ?? e) });
      if (s.tries < MAX_TAIL_TRIES) { j.nextAt = this.now() + Math.min(this.max, this.base * 2 ** Math.min(s.tries, 6)); return; }
      // Out of tries: the file is safe; the ledger keeps the job for a later start.
    }
    this.jobs.delete(row.id);
    this.dropFact(row.chatKey, row.id);
    this.schedule();
  }

/** No video: stays "may have been charged". */
  private async finish(j: Live, reason: MediaJobReason | 'failed' | 'cancelled' | 'expired', detail?: string): Promise<void> {
    const { row } = j;
    await this.d.ledger.markUnconfirmed(row.chatKey, row.chargeId).catch((e) => this.log('WARN', 'media: could not mark a charge unconfirmed', { error: String(e) }));
    const serviceSaid = reason === 'failed' || reason === 'cancelled' || reason === 'expired';
    // failed/cancelled/expired = the service's verdict; the rest = none.
    await this.end(j, { state: serviceSaid ? 'failed' : 'unconfirmed', reason, ...(detail ? { detail } : {}), chargeId: row.chargeId, service: row.service }, { jobState: serviceSaid ? 'failed' : 'unconfirmed', chargeId: row.chargeId, service: row.service, ...(detail ? { jobDetail: detail } : {}) });
  }

  private async end(j: Live, fact: Omit<MediaJobFact, 'mediaId'>, extras: VideoFileExtras): Promise<void> {
    const { row } = j;
    const rec = { path: '', kind: 'video', chatKey: row.chatKey, name: `${row.stem}.mp4`, maker: row.maker, madeAt: new Date(this.now()).toISOString(), durationSec: row.durationSec, jobReason: fact.reason, ...extras };
    const recorded = await this.d.ledger.recordFile(row.id, rec).then(() => true, (e) => { this.log('WARN', 'media: could not record a video that did not arrive', { error: String(e) }); return false; });
    await this.d.ledger.removeJob(row.chatKey, row.id).catch(() => {}); // benign: removing a finished job row; a leftover row is cleaned on the next start
    this.jobs.delete(row.id);
    // Kept if unrecorded: the fact is then all there is.
    if (recorded) this.dropFact(row.chatKey, row.id); else this.setFact(row.chatKey, { mediaId: row.id, ...fact });
    this.schedule();
  }

  /** Stops watching only; the service cannot recall the job, so it "may have been charged". Only this app's job, from its own chat. */
  async stop(chatKey: string, mediaId: string): Promise<boolean> {
    const j = this.jobs.get(mediaId);
    // Once saved there is nothing to stop. While a finished video is being re-fetched for hours, Stop would only
    // throw away a billed video.
    if (!j || j.row.chatKey !== chatKey || j.stopped || j.saving || j.saved) return false;
    j.stopped = true; j.abort.abort();
    await this.finish(j, 'stopped');
    return true;
  }

  /** No poll round running (for tests). */
  get idle(): boolean { return this.steps === 0; }
  /** Every running step is waiting on the service (for tests). */
  get parked(): boolean { return this.steps > 0 && this.steps === this.inService; }

  /** For media:info on a video not yet a file. */
  factOf(mediaId: string): MediaJobFact | undefined { return this.facts.get(mediaId)?.fact; }

  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.foreignTimer) { clearTimeout(this.foreignTimer); this.foreignTimer = null; }
    for (const j of this.jobs.values()) j.abort.abort();
  }
}
