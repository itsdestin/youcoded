// The video poller (card 267 task 7, design §6 "Video job" and §13 "Performance").
//
// A video takes minutes, so the tool call returns as soon as the service has accepted the job, and THIS class watches it afterwards:
//   - ONE timer for every job this app owns (nothing at all while there are none: performance rule 2);
//   - every poll is async and free; the paid request was made once, long ago, and is never repeated;
//   - an 'unknown' poll answer is NEVER a verdict: it never settles or releases a charge. Transient ones back off and keep trying;
//     a permanent one (the service no longer recognises the job or the key) and the deadline both end as "may have been charged" (unconfirmed);
//   - completed: download (streamed to disk) -> AI label -> files index -> settle at the real cost;
//   - failed / cancelled / expired: the charge STAYS counted as "may have been charged" (WHY: nothing the service sends says no money was billed,
//     and design §6 releases a failed job only when the service says so), and the card says what the service said;
//   - a job whose app died is adopted by the next app (ledger.adoptOrphanJobs) and finished there.
// Everything a job ends as is also written to the files index (kind 'video', `jobState`), so after a restart the chat can still draw its card.
import { promises as fs } from 'fs';
import * as path from 'path';
import type { MediaJobFact, MediaJobReason, MediaServiceKey } from '../../shared/media-types';
import type { Job, MediaLedger } from './ledger';
import type { LabelKind, LabelResult } from './label';
import { MediaAbortError } from './errors';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoProvider } from './types';

/** What the ledger stores per job. The ledger's own `Job` type names only the first five fields; the rest ride along in the JSON. */
export interface VideoJobRow {
  /** The media id the video will have. WHY the job id IS the media id: the chat draws the card from the tool result's media id alone. */
  id: string;
  chargeId: string; account: string; estimate: number;
  chatKey: string; provider: VideoProvider; jobId: string; model: string; durationSec: number; videoUri?: string;
  /** Where the file goes and the start of its name (`<date> <short words>`); the extension and any "(2)" are added at the end. */
  dir: string; stem: string;
  /** The maker as shown on the file ("Google Veo 3.1 Lite") and who is paid. */
  maker: string; service: MediaServiceKey;
  startedAt: number;
}

/** A file-index record's extra fields for videos (FileRecord names only the picture ones). */
export interface VideoFileExtras { durationSec?: number; jobState?: 'failed' | 'unconfirmed'; jobReason?: MediaJobReason; chargeId?: string; service?: MediaServiceKey; jobDetail?: string }

export interface MediaJobsDeps {
  ledger: Pick<MediaLedger, 'putJob' | 'removeJob' | 'adoptOrphanJobs' | 'settle' | 'markUnconfirmed' | 'recordFile' | 'view'>;
  keyForRow(id: string): Promise<string | undefined>;
  video: { pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult>; downloadVideo(job: VideoJob, dest: string, o: VideoPollOptions): Promise<{ bytes: number }> };
  writeLabel: (file: string, kind: LabelKind, info: { maker: string; madeAt: string }) => Promise<LabelResult>;
  /** Tell every window of this chat (the caller turns it into a session:live fact). */
  publish(chatKey: string, jobs: MediaJobFact[]): void;
  now?: () => number;
  log?: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
  baseDelayMs?: number; maxDelayMs?: number; deadlineMs?: number;
}

// WHY these numbers: a clip takes about one to five minutes, so a 5 s look is plenty; backoff keeps a service that is struggling from being
// hammered; 30 minutes is far past any normal job, after which "may have been charged" is the honest answer.
const BASE_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;
const DEADLINE_MS = 30 * 60_000;
const MAX_DOWNLOAD_TRIES = 3;

interface Live {
  row: VideoJobRow;
  nextAt: number; misses: number; downloadTries: number;
  abort: AbortController; stopped: boolean; busy: boolean;
  fact: MediaJobFact;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export class MediaJobs {
  private readonly jobs = new Map<string, Live>();
  /** The last fact of every job this process has handled, finished ones too, so a window opened later still draws its card. */
  private readonly facts = new Map<string, { chatKey: string; fact: MediaJobFact }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly base: number; private readonly max: number; private readonly deadline: number;

  constructor(private readonly d: MediaJobsDeps) {
    this.now = d.now ?? Date.now;
    this.base = d.baseDelayMs ?? BASE_DELAY_MS; this.max = d.maxDelayMs ?? MAX_DELAY_MS; this.deadline = d.deadlineMs ?? DEADLINE_MS;
  }
  private log(level: 'INFO' | 'WARN', msg: string, data?: unknown) { try { this.d.log?.(level, msg, data); } catch { /* logging must not matter */ } }

  /** The service accepted the job: record it in the ledger FIRST (a crash right after is then adopted, not lost), then watch it. */
  async start(row: VideoJobRow): Promise<void> {
    await this.d.ledger.putJob(row.chatKey, row as unknown as Omit<Job, 'owner'>);
    this.register(row);
  }

  /** At startup: take over the jobs of apps that died, and watch them. Returns how many jobs were handed over. */
  async adopt(): Promise<number> {
    const got = (await this.d.ledger.adoptOrphanJobs()) as unknown as VideoJobRow[];
    for (const row of got) {
      // WHY: a crash between "settled" and "job removed" leaves a job whose money is already decided; polling it again would pay for nothing.
      const charge = this.d.ledger.view(row.chatKey).charges.find((c) => c.id === row.chargeId);
      if (!charge || charge.state !== 'sent') { await this.d.ledger.removeJob(row.chatKey, row.id).catch(() => {}); continue; }
      this.register(row);
    }
    return got.length;
  }

  private register(row: VideoJobRow): void {
    const fact: MediaJobFact = { mediaId: row.id, state: 'making' };
    this.jobs.set(row.id, { row, nextAt: this.now() + this.base, misses: 0, downloadTries: 0, abort: new AbortController(), stopped: false, busy: false, fact });
    this.setFact(row.chatKey, fact);
    this.schedule();
  }

  // ---- facts ----
  private setFact(chatKey: string, fact: MediaJobFact): void {
    const before = this.facts.get(fact.mediaId);
    this.facts.set(fact.mediaId, { chatKey, fact });
    const live = this.jobs.get(fact.mediaId); if (live) live.fact = fact;
    // WHY compared: a poll that learned nothing new is no event (an idle chat must not redraw every few seconds).
    if (before && JSON.stringify(before.fact) === JSON.stringify(fact)) return;
    this.d.publish(chatKey, this.factsFor(chatKey));
  }
  /** This chat's jobs for the card: what this process knows, plus a job another running app owns (it is in the ledger, not here). */
  factsFor(chatKey: string): MediaJobFact[] {
    const out: MediaJobFact[] = [];
    for (const v of this.facts.values()) if (v.chatKey === chatKey) out.push(v.fact);
    for (const j of this.d.ledger.view(chatKey).jobs) if (!this.facts.has(j.id)) out.push({ mediaId: j.id, state: 'making' });
    return out;
  }
  /** Tell the windows of one chat what is known now (a chat just opened or resumed). */
  republish(chatKey: string): void { const f = this.factsFor(chatKey); if (f.length) this.d.publish(chatKey, f); }

  // ---- the one timer ----
  private schedule(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.disposed || this.ticking || this.jobs.size === 0) return;
    const next = Math.min(...[...this.jobs.values()].map((j) => j.nextAt));
    this.timer = setTimeout(() => { this.timer = null; void this.tick(); }, Math.max(0, next - this.now()));
    // WHY unref: the poller must never be what keeps the app's process alive at quit.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.disposed) return;
    this.ticking = true;
    try {
      const due = [...this.jobs.values()].filter((j) => j.nextAt <= this.now() && !j.busy);
      for (const j of due) { if (this.jobs.get(j.row.id) === j) await this.step(j).catch((e) => this.log('WARN', 'media: video poll step failed', { error: String(e) })); }
    } finally { this.ticking = false; this.schedule(); }
  }

  private async step(j: Live): Promise<void> {
    j.busy = true;
    try {
      const { row } = j;
      if (this.now() - row.startedAt > this.deadline) return await this.finish(j, 'timed-out');
      const key = await this.d.keyForRow(row.account);
      // WHY unconfirmed and not a guess: the account the job was paid on is gone, so nothing can ask the service what happened.
      if (!key) return await this.finish(j, 'lost');
      const job: VideoJob = { provider: row.provider, jobId: row.jobId, model: row.model, durationSec: row.durationSec, ...(row.videoUri ? { videoUri: row.videoUri } : {}) };
      let r: VideoPollResult;
      try { r = await this.d.video.pollVideo(job, { key, signal: j.abort.signal }); }
      catch (e) {
        if (j.stopped || e instanceof MediaAbortError || (e as Error)?.name === 'AbortError') return;
        r = { state: 'unknown', error: String((e as Error)?.message ?? e) }; // a throw we did not expect is "could not ask", never a verdict
      }
      if (j.stopped) return;
      switch (r.state) {
        case 'queued': case 'running': return this.progress(j, r);
        case 'unknown':
          // WHY: 'unknown' says nothing about the money. Transient: keep asking, slower. Permanent (401/404): asking again cannot help, so the honest end is "may have been charged".
          if (r.permanent) return await this.finish(j, 'lost', r.error);
          j.misses++; j.nextAt = this.now() + Math.min(this.max, this.base * 2 ** j.misses);
          this.log('INFO', 'media: video poll could not be answered', { id: row.id, error: r.error });
          return;
        case 'completed': return await this.complete(j, r);
        default: return await this.finish(j, r.state, r.error); // failed | cancelled | expired
      }
    } finally { j.busy = false; }
  }

  private progress(j: Live, r: VideoPollResult): void {
    j.misses = 0; j.nextAt = this.now() + this.base;
    // WHY /100 when above 1: the service's scale is not documented; 40 can only mean 40%.
    const p = typeof r.progress === 'number' && Number.isFinite(r.progress) ? clamp01(r.progress > 1 ? r.progress / 100 : r.progress) : undefined;
    const fact: MediaJobFact = { mediaId: j.row.id, state: 'making' };
    if (p !== undefined) {
      fact.progress = p;
      const elapsed = (this.now() - j.row.startedAt) / 1000;
      // WHY no estimate before 10%: the first few percent say little about the rest.
      if (p >= 0.1 && p < 1) fact.etaSec = Math.round((elapsed * (1 - p)) / p / 30) * 30 || 30; // WHY 30 s steps: a changing number would redraw the card at every poll
    }
    this.setFact(j.row.chatKey, fact);
  }

  // ---- endings ----
  private async complete(j: Live, r: VideoPollResult): Promise<void> {
    const { row } = j;
    const key = await this.d.keyForRow(row.account);
    if (!key) return await this.finish(j, 'lost');
    const cost = r.costUsd ?? row.estimate;
    const madeAt = new Date(this.now()).toISOString();
    let file = '', name = '';
    try {
      await fs.mkdir(row.dir, { recursive: true });
      for (let n = 1; ; n++) {
        name = `${row.stem}${n === 1 ? '' : ` (${n})`}.mp4`; file = path.join(row.dir, name);
        // WHY a placeholder made with wx: never overwrite a file, even one made a moment ago; the download renames over our own placeholder.
        try { await fs.writeFile(file, '', { flag: 'wx' }); break; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 999) throw e; }
      }
      const job: VideoJob = { provider: row.provider, jobId: row.jobId, model: row.model, durationSec: row.durationSec, ...(row.videoUri ? { videoUri: row.videoUri } : {}) };
      await this.d.video.downloadVideo(job, file, { key, signal: j.abort.signal });
    } catch (e) {
      if (file) await fs.rm(file, { force: true }).catch(() => {});
      if (j.stopped) return;
      j.downloadTries++;
      this.log('WARN', 'media: video download failed', { id: row.id, tries: j.downloadTries, error: String((e as Error)?.message ?? e) });
      if (j.downloadTries < MAX_DOWNLOAD_TRIES) { j.nextAt = this.now() + Math.min(this.max, this.base * 2 ** j.downloadTries); return; }
      // The service says it finished, so it was billed: settle, and say the video could not be saved here.
      await this.d.ledger.settle(row.chatKey, row.chargeId, cost).catch((er) => this.log('WARN', 'media: could not settle a charge', { error: String(er) }));
      return await this.end(j, { state: 'failed', reason: 'download' }, { jobState: 'failed' });
    }
    // The label is best effort: a missing label keeps the video (design §7).
    await this.d.writeLabel(file, 'mp4', { maker: row.maker, madeAt }).catch(() => undefined);
    const real = await fs.realpath(file);
    const rec = { path: real, kind: 'video', chatKey: row.chatKey, name, maker: row.maker, costUsd: cost, costComputed: r.costComputed ?? false, madeAt, mime: 'video/mp4', durationSec: row.durationSec };
    await this.d.ledger.recordFile(row.id, rec);
    await this.d.ledger.settle(row.chatKey, row.chargeId, cost).catch((er) => this.log('WARN', 'media: could not settle a charge', { error: String(er) }));
    await this.d.ledger.removeJob(row.chatKey, row.id).catch(() => {});
    this.jobs.delete(row.id);
    this.setFact(row.chatKey, { mediaId: row.id, state: 'done' });
    this.schedule();
  }

  /** An ending with no video: the charge stays counted as "may have been charged". */
  private async finish(j: Live, reason: MediaJobReason | 'failed' | 'cancelled' | 'expired', detail?: string): Promise<void> {
    const { row } = j;
    await this.d.ledger.markUnconfirmed(row.chatKey, row.chargeId).catch((e) => this.log('WARN', 'media: could not mark a charge unconfirmed', { error: String(e) }));
    const serviceSaid = reason === 'failed' || reason === 'cancelled' || reason === 'expired';
    // failed/cancelled/expired = the service's own verdict (the card says so); the rest = no verdict, only "may have been charged".
    await this.end(j, { state: serviceSaid ? 'failed' : 'unconfirmed', reason, ...(detail ? { detail } : {}), chargeId: row.chargeId, service: row.service }, { jobState: serviceSaid ? 'failed' : 'unconfirmed', chargeId: row.chargeId, service: row.service, ...(detail ? { jobDetail: detail } : {}) });
  }

  private async end(j: Live, fact: Omit<MediaJobFact, 'mediaId'>, extras: VideoFileExtras): Promise<void> {
    const { row } = j;
    const rec = { path: '', kind: 'video', chatKey: row.chatKey, name: `${row.stem}.mp4`, maker: row.maker, madeAt: new Date(this.now()).toISOString(), durationSec: row.durationSec, jobReason: fact.reason, ...extras };
    await this.d.ledger.recordFile(row.id, rec).catch((e) => this.log('WARN', 'media: could not record a video that did not arrive', { error: String(e) }));
    await this.d.ledger.removeJob(row.chatKey, row.id).catch(() => {});
    this.jobs.delete(row.id);
    this.setFact(row.chatKey, { mediaId: row.id, ...fact });
    this.schedule();
  }

  /**
   * Stop on a video being made: we stop watching. WHY the charge becomes "may have been charged": the service has the job and no API here recalls it,
   * so it may still finish and bill. Only a job THIS app watches can be stopped, and only from its own chat.
   */
  async stop(chatKey: string, mediaId: string): Promise<boolean> {
    const j = this.jobs.get(mediaId);
    if (!j || j.row.chatKey !== chatKey || j.stopped) return false;
    j.stopped = true; j.abort.abort();
    await this.finish(j, 'stopped');
    return true;
  }

  /** true while no poll round is running (tests wait on this instead of sleeping). */
  get idle(): boolean { return !this.ticking; }

  /** The state of one job this process knows (for media:info on a video that is not a file yet). */
  factOf(mediaId: string): MediaJobFact | undefined { return this.facts.get(mediaId)?.fact; }

  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const j of this.jobs.values()) j.abort.abort();
  }
}
