// The computer's side of the built-in read-aloud voice (card 267 task 9). Owns: whether the voice is on this computer, its one-time
// download, ONE speaking process (tts-worker.ts) started on first use and let go after ten idle minutes, and sending its sound to the window
// that asked. The sound is for that window alone — never broadcast.
import { BUILTIN_VOICES, BUILTIN_DEFAULT_VOICE } from '../../shared/tts-types';
import type { TtsBuiltinState, TtsEvent, TtsSpeakRequest, TtsSpeakResult } from '../../shared/tts-types';
import type { VoiceAssetProgress, VoiceFileSet } from './voice-assets';
import type { TtsWorkerIn, TtsWorkerOut } from './tts-worker';
import { TTS_MODEL_MB } from './tts-pin';

/** One loaded voice is a few hundred MB of memory; ten idle minutes and it goes (same as voice typing's engine). */
export const TTS_IDLE_UNLOAD_MS = 10 * 60 * 1000;

export interface TtsWorkerHandle {
  send(m: TtsWorkerIn): void;
  kill(): void;
  onMessage(cb: (m: TtsWorkerOut) => void): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface TtsServiceDeps {
  fileSet: VoiceFileSet;
  assets: { fileSetInstalled(set: VoiceFileSet): boolean; removeFileSet(set: VoiceFileSet): Promise<void>; installFileSet(set: VoiceFileSet, on: (p: VoiceAssetProgress) => void): Promise<void> };
  spawnWorker(): TtsWorkerHandle;
  deliver(windowId: number, e: TtsEvent): void;
  isWindowAlive(windowId: number): boolean;
  /** A sentence when the speech engine is not published for this computer, else null. */
  unsupportedReason(): string | null;
}

export class TtsService {
  private worker: TtsWorkerHandle | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private reading: { readId: string; windowId: number } | null = null;
  private dl: { state: 'downloading'; percent: number } | { state: 'unpacking' } | null = null;
  private downloading: Promise<{ ok: boolean; error?: string }> | null = null;
  private waiting = new Set<number>();
  constructor(private readonly d: TtsServiceDeps) {}

  builtinState(): TtsBuiltinState {
    const why = this.d.unsupportedReason();
    if (why) return { state: 'unavailable', reason: why };
    if (this.dl) return this.dl;
    return this.d.assets.fileSetInstalled(this.d.fileSet) ? { state: 'ready' } : { state: 'needs-download', sizeMb: TTS_MODEL_MB };
  }

  /** The one-time download; progress goes to the window that pressed Download. A second press joins the first. */
  download(windowId: number): Promise<{ ok: boolean; error?: string }> {
    // WHY every window that asked: a second window pressing Download joins the first, and must see the same progress, not a card stuck at 0.
    this.waiting.add(windowId);
    if (this.downloading) { this.d.deliver(windowId, { type: 'readiness', state: this.builtinState() }); return this.downloading; }
    const push = () => { for (const w of this.waiting) if (this.d.isWindowAlive(w)) this.d.deliver(w, { type: 'readiness', state: this.builtinState() }); };
    this.dl = { state: 'downloading', percent: 0 };
    push();
    this.downloading = this.d.assets.installFileSet(this.d.fileSet, (p) => {
      if (p.phase === 'downloading') this.dl = { state: 'downloading', percent: p.percent };
      else if (p.phase === 'unpacking') this.dl = { state: 'unpacking' };
      else this.dl = null;
      push();
    }).then(() => ({ ok: true }), (e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
      .then((r) => { this.dl = null; this.downloading = null; push(); this.waiting.clear(); return r; });
    return this.downloading;
  }

  async speak(windowId: number, req: TtsSpeakRequest): Promise<TtsSpeakResult> {
    const why = this.d.unsupportedReason();
    if (why) return { ok: false, error: why, kind: 'failed' };
    if (!this.d.assets.fileSetInstalled(this.d.fileSet)) return { ok: false, needs: 'download' };
    const w = this.ensureWorker();
    // WHY the old window is told: one reading at a time on this computer, and the window that was reading must stop showing "Reading".
    const old = this.reading;
    if (old && old.readId !== req.readId && old.windowId !== windowId) this.d.deliver(old.windowId, { type: 'done', readId: old.readId });
    this.reading = { readId: req.readId, windowId };
    this.armIdle();
    // WHY the range check: the page sends the speaker; only the model's eleven are real, and anything else would make the engine fail mid-reading.
    const sid = Number.isInteger(req.builtinVoice) && req.builtinVoice! >= 0 && req.builtinVoice! < BUILTIN_VOICES.length ? req.builtinVoice! : BUILTIN_DEFAULT_VOICE;
    w.send({ type: 'speak', readId: req.readId, sentences: req.sentences, from: req.from, sid });
    return { ok: true, via: 'builtin' };
  }

  ack(windowId: number, readId: string, seq: number): void {
    // WHY only the reader: another window must not be able to pace (or starve) somebody else's reading.
    if (this.reading?.readId === readId && this.reading.windowId === windowId) this.worker?.send({ type: 'ack', readId, seq });
  }

  async stop(windowId: number, readId: string): Promise<void> {
    if (this.reading?.readId !== readId || this.reading.windowId !== windowId) return;
    this.reading = null;
    this.worker?.send({ type: 'stop', readId });
    this.armIdle();
  }

  /** The Remove voice control: let go of the speaking process, then delete the files. Not while it is downloading. */
  async remove(): Promise<{ ok: boolean; error?: string }> {
    if (this.downloading) return { ok: false, error: 'The voice is being downloaded right now.' };
    if (this.reading) this.d.deliver(this.reading.windowId, { type: 'done', readId: this.reading.readId });
    this.letGo(); // the process holds the files open on Windows
    try { await this.d.assets.removeFileSet(this.d.fileSet); return { ok: true }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  }

  shutdown(): void { this.letGo(); }

  private ensureWorker(): TtsWorkerHandle {
    if (this.worker) return this.worker;
    const w = this.d.spawnWorker();
    this.worker = w;
    w.onMessage((m) => this.fromWorker(w, m));
    w.onExit((code) => {
      if (this.worker !== w) return;
      this.worker = null;
      if (this.idle) clearTimeout(this.idle);
      const r = this.reading; this.reading = null;
      if (r) this.d.deliver(r.windowId, { type: 'error', readId: r.readId, message: `The built-in voice stopped unexpectedly (exit code ${code ?? 'unknown'}).` });
    });
    return w;
  }

  private fromWorker(w: TtsWorkerHandle, m: TtsWorkerOut): void {
    const r = this.reading;
    if (!r || r.readId !== m.readId) return;
    if (!this.d.isWindowAlive(r.windowId)) { this.reading = null; w.send({ type: 'stop', readId: r.readId }); this.armIdle(); return; }
    if (m.type === 'chunk') {
      // WHY a copy into its own buffer: the view may sit inside a larger one, and only the sound itself should cross to the window.
      const samples = m.samples.buffer.slice(m.samples.byteOffset, m.samples.byteOffset + m.samples.byteLength) as ArrayBuffer;
      this.d.deliver(r.windowId, { type: 'chunk', readId: m.readId, seq: m.seq, sentence: m.sentence, sampleRate: m.sampleRate, samples });
    } else {
      this.reading = null;
      this.d.deliver(r.windowId, m.type === 'done' ? { type: 'done', readId: m.readId } : { type: 'error', readId: m.readId, message: m.message });
      this.armIdle();
    }
  }

  /** WHY one timer, only while a process exists (performance rule 2). */
  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (!this.worker || this.reading) return;
    this.idle = setTimeout(() => this.letGo(), TTS_IDLE_UNLOAD_MS);
    (this.idle as { unref?: () => void }).unref?.();
  }
  private letGo(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const w = this.worker; this.worker = null; this.reading = null;
    try { w?.kill(); } catch { /* already gone */ }
  }
}
