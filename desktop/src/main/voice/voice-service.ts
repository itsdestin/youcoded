// Voice typing's state machine: the only owner of whether the mic is open, whose
// window it is and whether the engine is answering.
//
// THE PROMISE: exactly one ending per start, one `final` or one `error`, never zero
// (box listens forever) or two (text pasted twice). `cancel` emits nothing. All
// endings go through `emitTerminal`; a closed window just ends the session.
//
// A wedged engine (swapping, deadlocked) never exits or throws and the heartbeat
// is ours, so each pass is acknowledged with its audio length and held to a
// deadline (see PASS_*).
import { MIC_REFUSED_SENTENCE } from '../../shared/voice-types';
export { MIC_REFUSED_SENTENCE };
import { expectedPassMs } from './voice-worker';
import * as path from 'path';
import { log } from '../logger';
import type { VoiceEvent, VoiceReadiness } from '../../shared/voice-types';
import type { InstalledVoiceAssets, VoiceAssetProgress } from './voice-assets';
import type { VoiceWorkerInbound, VoiceWorkerOutbound } from './voice-worker';
import {
  VOICE_ENGINE_LABEL, pickRuntime, unsupportedReason, totalDownloadBytes,
} from './voice-pin';

// The protocol types are owned by voice-worker.ts and imported as TYPES ONLY, so
// the engine module is never loaded here.

export type VoiceServiceToWorker = VoiceWorkerInbound;
export type VoiceWorkerToService = VoiceWorkerOutbound;

/** A utilityProcess; tests pass a fake to simulate a wedged engine. */
export interface VoiceWorkerHandle {
  send(msg: VoiceServiceToWorker): void;
  kill(): void;
  onMessage(cb: (m: VoiceWorkerToService) => void): void;
  onExit(cb: (code: number | null) => void): void;
  /** stderr lines; the last is quoted if the worker is killed. */
  onStderr(cb: (line: string) => void): void;
}

/** The slice of VoiceAssets used here. */
export interface VoiceAssetsApi {
  installed(): InstalledVoiceAssets | null;
  install(onProgress: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<InstalledVoiceAssets>;
  /** After a load failure: forget an install whose files are cut short. True if it did. */
  removeIfDamaged?(): Promise<boolean>;
}

export interface VoiceServiceDeps {
  /** Never broadcast: the mic belongs to the window that opened it. */
  deliver(webContentsId: number, event: VoiceEvent): void;
  isWindowAlive(webContentsId: number): boolean;
  onWindowGone(webContentsId: number, cb: () => void): () => void;
  spawnWorker(vocabulary?: readonly string[]): VoiceWorkerHandle;
  assets: VoiceAssetsApi;
  /** For tests. */
  platform?: NodeJS.Platform | string;
  arch?: string;
}

/** RMS (0..1) counted as speech. */
export const SPEECH_RMS_FLOOR = 0.02;
/** Quiet this long after speech closes the mic. */
export const SILENCE_STOP_MS = 2_000;

// The pass-cost curve is imported: the worker owns it, being what was measured.
/** Huge on purpose: catches an engine that stopped answering, not a slow computer. */
const PASS_SLOWNESS_ALLOWANCE = 20;
/** Floor, so a tiny pass on a busy machine is safe. */
const PASS_DEADLINE_FLOOR_MS = 8_000;
/** Load takes ~1 s here; a minute means never. */
const LOAD_DEADLINE_MS = 60_000;
/** For the words to come back after Stop. */
const STOP_DEADLINE_MS = 20_000;
/** The renderer's watchdog arms when heartbeats stop. */
const HEARTBEAT_MS = 500;
/** A loaded recogniser is 1.14 GB. */
const IDLE_UNLOAD_MS = 10 * 60 * 1000;

/** Approved wording, shared with the renderer's refusal. */

/** Exported for tests. */
export function passDeadlineMs(seconds: number): number {
  return Math.max(PASS_DEADLINE_FLOOR_MS, expectedPassMs(seconds) * PASS_SLOWNESS_ALLOWANCE);
}

interface Session {
  webContentsId: number;
  /** The single ending is used (emitted, or swallowed by cancel). */
  terminated: boolean;
  /** Stopped; awaiting the last words. */
  finishing: boolean;
  /** Silence stop arms only after speech. */
  speechHeard: boolean;
  lastLoudAt: number;
  unwatchWindow: () => void;
  queuedAudio: ArrayBuffer[];
  ended: Promise<void>;
  resolveEnded: () => void;
  terminalError?: Error;
}

export class VoiceService {
  private session: Session | null = null;
  private worker: VoiceWorkerHandle | null = null;
  private workerVocabulary: readonly string[] = [];
  private workerExit: Promise<void> | null = null;
  private retiringWorker: Promise<void> | null = null;
  /** Until `ready`, a stop waits on the load clock, not the stop clock. */
  private workerReady = false;
  /** Quoted when reporting a crash or kill. */
  private lastStderr: string | null = null;

  private loadTimer: ReturnType<typeof setTimeout> | null = null;
  private passTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  /** One download at a time. */
  private downloading: Promise<void> | null = null;
  /** So a window opening mid-download sees the bar. */
  private downloadState: VoiceReadiness | null = null;
  /** Every window that pressed Download or asked while it ran: each gets the progress. */
  private watching = new Set<number>();
  private downloadStop: AbortController | null = null;

  constructor(private deps: VoiceServiceDeps) {}

  private get platform(): NodeJS.Platform | string { return this.deps.platform ?? process.platform; }
  private get arch(): string { return this.deps.arch ?? process.arch; }

  /** Whether the mic can listen, and if not why. */
  status(webContentsId?: number): VoiceReadiness {
    if (this.downloading && webContentsId !== undefined) this.watching.add(webContentsId);
    const unsupported = unsupportedReason(this.platform, this.arch);
    // No runtime published for Windows-on-ARM; don't offer a download.
    if (unsupported) return { state: 'unavailable', reason: unsupported };
    if (this.downloadState) return this.downloadState;
    if (this.deps.assets.installed()) return { state: 'ready', engine: VOICE_ENGINE_LABEL };
    return { state: 'needs-download', engine: VOICE_ENGINE_LABEL, sizeMb: this.downloadSizeMb() };
  }

  /** Progress arrives as `readiness` events; failure rejects with the real reason. */
  download(webContentsId: number): Promise<void> {
    this.watching.add(webContentsId);
    if (this.downloading) {
      if (this.downloadState) this.push(webContentsId, { type: 'readiness', readiness: this.downloadState });
      return this.downloading;
    }
    const tell = (readiness: VoiceReadiness) => { for (const id of this.watching) this.push(id, { type: 'readiness', readiness }); };
    const stop = this.downloadStop = new AbortController();
    const run = (async () => {
      try {
        // Shown at once: the install may first wait for a Read aloud voice to finish downloading.
        this.downloadState = { state: 'downloading', engine: VOICE_ENGINE_LABEL, sizeMb: this.downloadSizeMb(), percent: 0 };
        tell(this.downloadState);
        await this.deps.assets.install((p) => {
          if (stop.signal.aborted) return; // a last slice must not bring the bar back
          const readiness = this.readinessForProgress(p);
          if (!readiness) return;
          // Held for status() mid-download.
          this.downloadState = readiness.state === 'ready' ? null : readiness;
          tell(readiness);
        }, stop.signal);
      } catch (e) {
        // The reason travels on the rejection, verbatim.
        this.downloadState = null;
        tell(this.status());
        if (!stop.signal.aborted) throw e; // Cancel is not a failure
      } finally {
        this.downloading = null;
        this.watching.clear();
      }
    })();
    this.downloading = run;
    return run;
  }

  /** What arrived stays on disk, so a later download carries on. Unpacking is left to finish. */
  cancelDownload(): void {
    if (this.downloadState?.state === 'downloading') this.downloadStop?.abort();
  }

  /** Open the mic for one window; refuses with a reason. */
  async start(webContentsId: number, vocabulary: readonly string[] = []): Promise<void> {
    // The window may have closed while reading its vocabulary; a dead one must not
    // reserve the mic.
    if (!this.deps.isWindowAlive(webContentsId)) throw new Error('The YouCoded window that requested voice typing has closed.');
    if (this.session) {
      // Refuse rather than steal another window's mic.
      if (this.session.webContentsId !== webContentsId) {
        throw new Error('Voice typing is already listening in another YouCoded window. Stop it there first.');
      }
      // The same window replaces its own leftover session: its composer lost track
      // (unmounted or reloaded, so onWindowGone never fired) and nothing would end it.
      this.cancel();
    }
    const unsupported = unsupportedReason(this.platform, this.arch);
    if (unsupported) throw new Error(unsupported);

    if (!this.deps.assets.installed()) {
      throw new Error('The speech engine has not been downloaded to this computer yet.');
    }

    this.clearIdleUnload();
    // Reserve ownership synchronously before waiting on an old process.
    const snapshot = Object.freeze([...vocabulary]);
    let resolveEnded = () => {};
    const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });
    const now = Date.now();
    const session: Session = {
      webContentsId,
      terminated: false,
      finishing: false,
      speechHeard: false,
      lastLoudAt: now,
      queuedAudio: [], ended, resolveEnded,
      // A closed window must not leave the mic open and the recogniser resident.
      unwatchWindow: this.deps.onWindowGone(webContentsId, () => this.onWindowGone(webContentsId)),
    };
    this.session = session;
    if (this.worker && (snapshot.length !== this.workerVocabulary.length
      || snapshot.some((phrase, index) => phrase !== this.workerVocabulary[index]))) {
      this.unloadWorker();
    }
    if (this.retiringWorker) {
      // kill() is asynchronous: wait for exit before loading another 1.14 GB engine.
      this.armLoadDeadline(true);
      await Promise.race([this.retiringWorker, session.ended]);
      // A timeout must reject the IPC, or the renderer opens capture on a dead session.
      if (session.terminalError) throw session.terminalError;
      if (this.session !== session || session.terminated) return;
    }
    try {
      this.ensureWorker(snapshot);
      this.worker?.send({ type: 'start' });
      for (const chunk of session.queuedAudio) this.worker?.send({ type: 'audio', chunk });
      session.queuedAudio = [];
      if (session.finishing) this.worker?.send({ type: 'stop' });
    } catch (error) {
      // Release the reserved session and report the real failure.
      this.endSession();
      this.unloadWorker();
      throw error;
    }
  }

  /** Close the mic and deliver exactly one `final`. */
  stop(): void {
    const s = this.session;
    if (!s || s.terminated || s.finishing) return;
    s.finishing = true;
    if (!this.worker && this.retiringWorker) return; // start flushes the queued stop after exit
    if (!this.worker) {
      // No engine: still owe one `final`.
      this.emitTerminal({ type: 'final', text: '' });
      return;
    }
    this.worker.send({ type: 'stop' });
    // While loading, the load deadline applies; `ready` arms this one.
    if (this.workerReady) this.armStopDeadline();
  }

  cancel(): void {
    const s = this.session;
    if (!s) return;
    // Spends the ending silently, so later `exit`/`final` are ignored.
    s.terminated = true;
    this.worker?.send({ type: 'cancel' });
    this.endSession();
  }

  /** `rms` comes from the worklet; the silence stop lives here. */
  pushAudio(webContentsId: number, chunk: ArrayBuffer, rms: number): void {
    const s = this.session;
    if (!s || s.terminated || s.finishing) return;
    // Audio from a non-owning window is dropped.
    if (s.webContentsId !== webContentsId) return;

    if (this.worker) this.worker.send({ type: 'audio', chunk });
    else s.queuedAudio.push(chunk);

    const now = Date.now();
    if (rms >= SPEECH_RMS_FLOOR) {
      s.speechHeard = true;
      s.lastLoudAt = now;
      return;
    }
    // Checked on arriving audio, no timer; if audio stops, that is the renderer
    // watchdog's problem.
    if (s.speechHeard && now - s.lastLoudAt >= SILENCE_STOP_MS) this.stop();
  }

  shutdown(): void {
    this.cancel();
    this.unloadWorker();
    this.clearIdleUnload();
  }

  private ensureWorker(vocabulary: readonly string[]): void {
    if (this.worker) {
      // A cancel during load clears the load clock; re-arm it, or a later stop waits forever.
      if (!this.workerReady && !this.loadTimer) this.armLoadDeadline();
      return;
    }
    const w = vocabulary.length ? this.deps.spawnWorker(vocabulary) : this.deps.spawnWorker();
    this.worker = w;
    this.workerVocabulary = vocabulary;
    let resolveExit = () => {};
    const exit = new Promise<void>((resolve) => { resolveExit = resolve; });
    this.workerExit = exit;
    this.workerReady = false;
    this.lastStderr = null;
    // Every callback checks it is still OUR worker: a killed engine's late `exit` or
    // stderr would end or pollute the new session and orphan its engine.
    w.onMessage((m) => { if (this.worker === w) this.onWorkerMessage(m); });
    w.onExit((code) => {
      resolveExit();
      if (this.retiringWorker === exit) this.retiringWorker = null;
      if (this.worker === w) this.onWorkerExit(code);
    });
    w.onStderr((line) => {
      if (this.worker !== w) return;
      const trimmed = line.trim();
      if (trimmed) this.lastStderr = trimmed;
    });
    // The worker finds the engine itself (voice-pin.ts).
    this.armLoadDeadline();
  }

  private armLoadDeadline(waitingForExit = false): void {
    this.clearTimer('load');
    this.loadTimer = setTimeout(() => {
      if (waitingForExit) {
        // Report the missing exit, not a load failure we didn't see.
        this.emitTerminal({ type: 'error', message: 'Voice stopped: the previous speech engine did not report closing within 60 seconds.' });
        return;
      }
      this.killWedged('the speech engine did not finish loading within 60 seconds');
    }, LOAD_DEADLINE_MS);
  }

  private onWorkerMessage(m: VoiceWorkerToService): void {
    switch (m.type) {
      case 'ready':
        this.clearTimer('load');
        this.workerReady = true;
        // A stop that arrived during load starts its clock now.
        if (this.session?.finishing && !this.session.terminated) this.armStopDeadline();
        return;
      case 'pass-begin':
        this.beginPass(m.segmentSeconds);
        // A long finish takes several passes: the words clock is per pass, not for all of them.
        if (this.session?.finishing && !this.session.terminated) this.armStopDeadline();
        return;
      case 'pass-end':
        // Stop the clock and heartbeat; the composer's watchdog arms on that silence.
        this.endPass();
        return;
      case 'partial':
        if (this.session && !this.session.terminated) {
          this.push(this.session.webContentsId, {
            type: 'partial', committed: m.committed, tail: m.tail,
          });
        }
        return;
      case 'final':
        this.endPass();
        this.clearTimer('stop');
        this.emitTerminal({ type: 'final', text: m.text });
        return;
      case 'error':
        this.endPass();
        this.clearTimer('load');
        this.clearTimer('stop');
        const owner = this.session?.webContentsId;
        this.emitTerminal({ type: 'error', message: m.message });
        // Only a LOAD failure discards the engine; one bad pass doesn't justify a reload.
        if (m.stage === 'load') { this.unloadWorker(); if (owner !== undefined) void this.offerRepair(owner); }
        return;
    }
  }

  /** A file cut short still counts as installed, so every tap would fail the same way. Only damage that
   *  can be seen brings the download back: it is large, and a load can fail for other reasons. */
  private async offerRepair(webContentsId: number): Promise<void> {
    const removed = await this.deps.assets.removeIfDamaged?.().catch((e) => { log('WARN', 'VoiceService', 'could not check the voice files', { error: String(e) }); return false; });
    if (!removed) return;
    this.push(webContentsId, { type: 'readiness', readiness: this.status() });
  }

  private onWorkerExit(code: number | null): void {
    this.clearTimer('load');
    this.clearTimer('stop');
    this.endPass();
    this.worker = null;
    // Only known facts: exit code and last line.
    const parts = [`Voice stopped: the speech engine closed unexpectedly (exit code ${code ?? 'unknown'}).`];
    if (this.lastStderr) parts.push(`Its last message was: ${this.lastStderr}`);
    this.emitTerminal({ type: 'error', message: parts.join(' ') });
  }

  /** Start the heartbeat and the pass deadline. */
  private beginPass(seconds: number): void {
    this.endPass();
    const deadline = passDeadlineMs(seconds);
    this.pushHeartbeat();
    this.heartbeatTimer = setInterval(() => this.pushHeartbeat(), HEARTBEAT_MS);
    this.passTimer = setTimeout(() => {
      this.killWedged(
        `the speech engine did not answer for ${Math.round(deadline / 1000)} seconds`,
      );
    }, deadline);
  }

  private endPass(): void {
    this.clearTimer('pass');
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private pushHeartbeat(): void {
    const s = this.session;
    if (!s || s.terminated) return;
    this.push(s.webContentsId, { type: 'heartbeat' });
  }

  /** Kill it and report what we awaited and its last line. No invented cause. */
  private killWedged(whatHappened: string): void {
    const stderr = this.lastStderr;
    this.endPass();
    this.clearTimer('load');
    this.clearTimer('stop');
    // Unload BEFORE emitting: it drops our reference so the exit callback is ignored;
    // otherwise a synchronous exit replaces this message with a generic one.
    this.unloadWorker();
    const parts = [`Voice stopped: ${whatHappened} and was closed.`];
    if (stderr) parts.push(`Its last message was: ${stderr}`);
    this.emitTerminal({ type: 'error', message: parts.join(' ') });
  }

  private unloadWorker(): void {
    const w = this.worker;
    if (w) this.retiringWorker = this.workerExit;
    this.worker = null;
    this.endPass();
    this.clearTimer('load');
    this.clearTimer('stop');
    try { w?.kill(); } catch { /* already gone */ }
  }

  /** Every ending goes through here. `endSession()` and `terminated` together keep
   *  it to exactly one, even if delivery re-enters this service. */
  private emitTerminal(event: VoiceEvent): void {
    const s = this.session;
    if (!s || s.terminated) return;
    s.terminated = true;
    if (event.type === 'error') s.terminalError = new Error(event.message);
    this.push(s.webContentsId, event);
    this.endSession();
  }

  private endSession(): void {
    const s = this.session;
    if (!s) return;
    try { s.unwatchWindow(); } catch { /* window already gone */ }
    this.session = null;
    s.resolveEnded();
    this.endPass();
    this.clearTimer('load');
    this.clearTimer('stop');
    this.armIdleUnload();
  }

  private onWindowGone(webContentsId: number): void {
    if (!this.session || this.session.webContentsId !== webContentsId) return;
    // Closed window: a cancel, and free the memory now.
    this.cancel();
    this.unloadWorker();
  }

  private push(webContentsId: number, event: VoiceEvent): void {
    if (!this.deps.isWindowAlive(webContentsId)) return;
    this.deps.deliver(webContentsId, event);
  }

  private armStopDeadline(): void {
    this.clearTimer('stop');
    this.stopTimer = setTimeout(() => {
      this.killWedged('the speech engine did not return your words within 20 seconds');
    }, STOP_DEADLINE_MS);
  }

  private armIdleUnload(): void {
    this.clearIdleUnload();
    if (!this.worker) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.session) this.unloadWorker();
    }, IDLE_UNLOAD_MS);
  }

  private clearIdleUnload(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private clearTimer(which: 'load' | 'pass' | 'stop'): void {
    if (which === 'load' && this.loadTimer) { clearTimeout(this.loadTimer); this.loadTimer = null; }
    if (which === 'pass' && this.passTimer) { clearTimeout(this.passTimer); this.passTimer = null; }
    if (which === 'stop' && this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
  }

  /** Sole translation from downloader progress to the card's readiness states. */
  private readinessForProgress(p: VoiceAssetProgress): VoiceReadiness | null {
    switch (p.phase) {
      case 'downloading':
        return {
          state: 'downloading', engine: VOICE_ENGINE_LABEL,
          sizeMb: this.downloadSizeMb(), percent: p.percent,
        };
      case 'unpacking':
        return { state: 'unpacking', engine: VOICE_ENGINE_LABEL };
      case 'ready':
        return { state: 'ready', engine: VOICE_ENGINE_LABEL };
      case 'error':
        // Handled on rejection, so the card shows the real reason with Retry.
        return null;
    }
  }

  private downloadSizeMb(): number {
    const runtime = pickRuntime(this.platform, this.arch);
    if (!runtime) return 0;
    return Math.round(totalDownloadBytes(runtime) / 1_000_000);
  }
}

/** tsc puts the compiled worker beside this file. */
export function voiceWorkerPath(): string {
  return path.join(__dirname, 'voice-worker.js');
}
