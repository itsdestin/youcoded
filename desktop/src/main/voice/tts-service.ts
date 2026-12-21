// The computer's side of the built-in read-aloud voice (card 267 task 9). Owns: whether the voice is on this computer, its one-time
// download, ONE speaking process (tts-worker.ts) started on first use and let go after ten idle minutes, and sending its sound to the window
// that asked. The sound is for that window alone — never broadcast.
import { BUILTIN_VOICES, BUILTIN_DEFAULT_VOICE, BASIC_DEFAULT_VOICE, clampSpeed, parseBasicVoice } from '../../shared/tts-types';
import type { TtsBuiltinState, TtsEvent, TtsSpeakRequest, TtsSpeakResult } from '../../shared/tts-types';
import type { VoiceAssetProgress, VoiceFileSet } from './voice-assets';
import type { TtsWorkerIn, TtsWorkerOut } from './tts-worker';
import { TTS_AHEAD, TTS_MODEL_MB } from './tts-pin';

/** One loaded voice is a few hundred MB of memory; ten idle minutes and it goes (same as voice typing's engine). */
export const TTS_IDLE_UNLOAD_MS = 10 * 60 * 1000;

/** WHY: a synchronous engine call cannot be interrupted, so a process that has made nothing (no sound, no finish) for this long is treated as stuck and replaced. */
const TTS_STUCK_MS = 8_000;
/** The longest silence, while the page is waiting for sound, before a reading ends with a notice (owner report 2026-12-19: nothing ever arrived and nothing ever said so).
 *  WHY counted from the last sign of life (the speak, the last sound, the page finishing one) and not from the start: a slow machine reading a long reply is slow, not stuck. */
const TTS_SILENCE_MS = 60_000;
// WHY a name per voice: with two voices on one card, "the built-in voice" would not say which one went quiet.
const VOICE_NAME = { kokoro: 'The built-in voice', basic: 'The basic voice' } as const;

export interface TtsWorkerHandle {
  send(m: TtsWorkerIn): void;
  kill(): void;
  onMessage(cb: (m: TtsWorkerOut) => void): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface TtsServiceDeps {
  /** Which voice this service is. WHY two services, not one with a switch: Kokoro and the basic voice are separate downloads with separate processes, so one being
   *  idle, stuck or removed never touches the other. Absent = Kokoro. */
  kind?: 'kokoro' | 'basic';
  /** The first-time card's size sentence for this voice's download (MB). Absent = Kokoro's. */
  sizeMb?: number;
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
  /** `made` = sounds sent to the window, `played` = how many it has said it finished. */
  private reading: { readId: string; windowId: number; made: number; played: number } | null = null;
  private dl: { state: 'downloading'; percent: number } | { state: 'unpacking' } | null = null;
  private downloading: Promise<{ ok: boolean; error?: string }> | null = null;
  private waiting = new Set<number>();
  // How many speaks the process has been given and not yet "settled", and when it last showed life (took a speak while idle, made a sound, settled one).
  private outstanding = 0;
  private lifeAt = 0;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly d: TtsServiceDeps) {}

  builtinState(): TtsBuiltinState {
    const why = this.d.unsupportedReason();
    if (why) return { state: 'unavailable', reason: why };
    if (this.dl) return this.dl;
    // WHY a short cache: the settings card asks for both voices' state on every status call, and each answer is synchronous file reads on the thread that serves every window.
    // A few seconds old is fine for a card; `speak` still checks the disk itself, and a finished download clears this.
    const now = Date.now();
    if (!this.installedCache || now - this.installedCache.at > 5000) this.installedCache = { at: now, installed: this.d.assets.fileSetInstalled(this.d.fileSet) };
    return this.installedCache.installed ? { state: 'ready' } : { state: 'needs-download', sizeMb: this.d.sizeMb ?? TTS_MODEL_MB };
  }
  private installedCache: { at: number; installed: boolean } | null = null;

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
      .then((r) => { this.dl = null; this.downloading = null; this.installedCache = null; push(); this.waiting.clear(); return r; });
    return this.downloading;
  }

  async speak(windowId: number, req: TtsSpeakRequest): Promise<TtsSpeakResult> {
    const why = this.d.unsupportedReason();
    if (why) return { ok: false, error: why, kind: 'failed' };
    if (!this.d.assets.fileSetInstalled(this.d.fileSet)) return { ok: false, needs: 'download' };
    // WHY here: a stuck process would hold this reading behind the one it never finished.
    this.replaceIfStuck();
    const w = this.ensureWorker();
    // WHY the old window is told: one reading at a time on this computer, and the window that was reading must stop showing "Reading".
    const old = this.reading;
    if (old && old.readId !== req.readId && old.windowId !== windowId) this.d.deliver(old.windowId, { type: 'done', readId: old.readId });
    this.reading = { readId: req.readId, windowId, made: 0, played: 0 };
    if (this.outstanding === 0) this.lifeAt = Date.now();
    this.outstanding++;
    this.rearmWatchdog();
    this.armIdle();
    // WHY clamped here too: a phone or an old page can send anything, and a speed outside what the model was made for is garbled or rejected.
    const speed = clampSpeed(req.speed);
    if (this.d.kind === 'basic') {
      // WHY the list check: the basic voice's speaker comes from the page as text; only the eight real ones reach the model, and anything else (including the old eSpeak
      // names a saved choice may still carry) reads in the default voice instead of failing the reading.
      const sid = Number(parseBasicVoice(req.basicVoice) ?? BASIC_DEFAULT_VOICE);
      w.send({ type: 'speak', readId: req.readId, sentences: req.sentences, from: req.from, sid, speed });
      return { ok: true, via: 'builtin' };
    }
    // WHY the range check: the page sends the speaker; only the model's eleven are real, and anything else would make the engine fail mid-reading.
    const sid = Number.isInteger(req.builtinVoice) && req.builtinVoice! >= 0 && req.builtinVoice! < BUILTIN_VOICES.length ? req.builtinVoice! : BUILTIN_DEFAULT_VOICE;
    w.send({ type: 'speak', readId: req.readId, sentences: req.sentences, from: req.from, sid, speed });
    return { ok: true, via: 'builtin' };
  }

  ack(windowId: number, readId: string, seq: number): void {
    // WHY only the reader: another window must not be able to pace (or starve) somebody else's reading.
    if (this.reading?.readId === readId && this.reading.windowId === windowId) {
      this.reading.played = Math.max(this.reading.played, seq + 1);
      this.lifeAt = Date.now(); // the page made room: the voice owes a sound again, and its minute starts now
      this.rearmWatchdog();
      this.worker?.send({ type: 'ack', readId, seq });
    }
  }

  async stop(windowId: number, readId: string): Promise<void> {
    if (this.reading?.readId !== readId || this.reading.windowId !== windowId) return;
    this.reading = null;
    this.clearWatchdog();
    this.worker?.send({ type: 'stop', readId });
    // WHY: Stop cannot interrupt a sound being made; if the process is stuck in one it is let go so the next reading starts clean.
    this.replaceIfStuck();
    this.armIdle();
  }

  shutdown(): void { this.letGo(); }

  private ensureWorker(): TtsWorkerHandle {
    if (this.worker) return this.worker;
    const w = this.d.spawnWorker();
    this.worker = w;
    w.onMessage((m) => this.fromWorker(w, m));
    w.onExit((code) => {
      if (this.worker !== w) return; // a process we let go of ourselves: nobody is told it "stopped unexpectedly"
      this.worker = null; this.outstanding = 0; this.clearWatchdog();
      if (this.idle) clearTimeout(this.idle);
      const r = this.reading; this.reading = null;
      if (r) this.d.deliver(r.windowId, { type: 'error', readId: r.readId, message: `${VOICE_NAME[this.d.kind ?? 'kokoro']} stopped unexpectedly (exit code ${code ?? 'unknown'}).` });
    });
    return w;
  }

  private fromWorker(w: TtsWorkerHandle, m: TtsWorkerOut): void {
    if (this.worker === w) {
      this.lifeAt = Date.now();
      if (m.type === 'settled') this.outstanding = Math.max(0, this.outstanding - 1);
    }
    if (m.type === 'settled') return;
    const r = this.reading;
    if (!r || r.readId !== m.readId) return;
    if (!this.d.isWindowAlive(r.windowId)) { this.reading = null; w.send({ type: 'stop', readId: r.readId }); this.armIdle(); return; }
    if (m.type === 'chunk') {
      r.made++;
      this.rearmWatchdog();
      // WHY a copy into its own buffer: the view may sit inside a larger one, and only the sound itself should cross to the window.
      const samples = m.samples.buffer.slice(m.samples.byteOffset, m.samples.byteOffset + m.samples.byteLength) as ArrayBuffer;
      this.d.deliver(r.windowId, { type: 'chunk', readId: m.readId, seq: m.seq, sentence: m.sentence, sampleRate: m.sampleRate, samples });
    } else {
      this.reading = null; this.clearWatchdog();
      this.d.deliver(r.windowId, m.type === 'done' ? { type: 'done', readId: m.readId } : { type: 'error', readId: m.readId, message: m.message });
      this.armIdle();
    }
  }

  /** Let go of the process when it has done nothing for TTS_STUCK_MS while owed work. */
  private replaceIfStuck(): void {
    // WHY not while the page has no room: the voice is then waiting for the page, not stuck.
    if (!this.worker || this.outstanding === 0 || !this.owes() || Date.now() - this.lifeAt <= TTS_STUCK_MS) return;
    const w = this.worker; this.worker = null; this.outstanding = 0;
    try { w.kill(); } catch { /* already gone */ }
  }
  /** Does the voice owe the page a sound? Not while the page already holds as many as the voice may run ahead (it is waiting for the page then). */
  private owes(): boolean { const r = this.reading; return !r || r.made - r.played < TTS_AHEAD; }
  /** WHY one timer per reading, re-armed at each sign of life and only while the voice owes a sound (performance rule 2: nothing runs while nothing is read). */
  private rearmWatchdog(): void {
    this.clearWatchdog();
    const r = this.reading;
    if (!r || !this.owes()) return;
    const { readId, windowId } = r;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.reading?.readId !== readId) return;
      const first = this.reading.made === 0;
      this.reading = null;
      this.d.deliver(windowId, { type: 'error', readId, message: first ? `${VOICE_NAME[this.d.kind ?? 'kokoro']} took too long to start. Try again.` : `${VOICE_NAME[this.d.kind ?? 'kokoro']} stopped responding. Try again.` });
      this.letGo(); // whatever it is doing is not coming back; the next reading starts a fresh process
    }, TTS_SILENCE_MS);
    (this.watchdog as { unref?: () => void }).unref?.();
  }
  private clearWatchdog(): void { if (this.watchdog) clearTimeout(this.watchdog); this.watchdog = null; }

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
    const w = this.worker; this.worker = null; this.reading = null; this.outstanding = 0; this.clearWatchdog();
    try { w?.kill(); } catch { /* already gone */ }
  }
}
