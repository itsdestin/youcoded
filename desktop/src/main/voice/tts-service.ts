// The read-aloud voice's main-process side: download, one speaking process (let go
// after idle), and sound sent ONLY to the window that asked, never broadcast.
import { BASIC_DEFAULT_VOICE, basicSpeaker, clampSpeed, parseBasicVoice } from '../../shared/tts-types';
import type { BasicLang, TtsVoiceState, TtsEvent, TtsSpeakRequest, TtsSpeakResult } from '../../shared/tts-types';
import type { VoiceAssetProgress, VoiceFileSet } from './voice-assets';
import type { TtsWorkerIn, TtsWorkerOut } from './tts-worker';
import { TTS_AHEAD } from './tts-pin';

/** A loaded voice is hundreds of MB. */
export const TTS_IDLE_UNLOAD_MS = 10 * 60 * 1000;

/** An engine call can't be interrupted: silent this long = stuck, replace it. */
const TTS_STUCK_MS = 8_000;
/** Longest silence while the page waits before the reading ends with a notice.
 *  Counted from the last sign of life: a slow machine is not stuck. */
const TTS_SILENCE_MS = 60_000;
const VOICE_NAME = 'The basic voice';

/** Each loaded language holds ~260 MB; a third starts a fresh process. */
const TTS_MAX_LANGS = 2;

export interface TtsWorkerHandle {
  send(m: TtsWorkerIn): void;
  kill(): void;
  onMessage(cb: (m: TtsWorkerOut) => void): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface TtsServiceDeps {
  /** Download size for the first-time card. */
  sizeMb: number;
  fileSet: VoiceFileSet;
  /** Downloads another language still needs; asked each time. */
  pack(lang: Exclude<BasicLang, 'en'>): { sets: VoiceFileSet[]; sizeMb: number };
  assets: { fileSetInstalled(set: VoiceFileSet): boolean; removeFileSet(set: VoiceFileSet): Promise<void>; installFileSet(set: VoiceFileSet, on: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<void> };
  spawnWorker(): TtsWorkerHandle;
  deliver(windowId: number, e: TtsEvent): void;
  isWindowAlive(windowId: number): boolean;
  /** A sentence when the engine isn't published for this computer. */
  unsupportedReason(): string | null;
}

const setBytes = (x: VoiceFileSet): number => x.files.reduce((n, f) => n + f.bytes, 0) + (x.archive?.bytes ?? 0);

export class TtsService {
  private worker: TtsWorkerHandle | null = null;
  /** Loaded in the running process. */
  private loaded = new Set<BasicLang>();
  private idle: ReturnType<typeof setTimeout> | null = null;
  /** `made` = sounds sent, `played` = sounds the page finished. */
  private reading: { readId: string; windowId: number; made: number; played: number } | null = null;
  /** One per language. */
  private downloads = new Map<BasicLang, { state: Extract<TtsVoiceState, { state: 'downloading' | 'unpacking' }>; done: Promise<{ ok: boolean; error?: string }>; waiting: Set<number>; stop: AbortController }>();
  // Unsettled speaks, and last sign of life.
  private outstanding = 0;
  private lifeAt = 0;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly d: TtsServiceDeps) {}

  private needs(lang: BasicLang): { sets: VoiceFileSet[]; sizeMb: number } { return lang === 'en' ? { sets: [this.d.fileSet], sizeMb: this.d.sizeMb } : this.d.pack(lang); }
  private isInstalled(lang: BasicLang): boolean { return this.needs(lang).sets.every((x) => this.d.assets.fileSetInstalled(x)); }

  voiceState(lang: BasicLang = 'en'): TtsVoiceState {
    const why = this.d.unsupportedReason();
    if (why) return { state: 'unavailable', reason: why };
    const running = this.downloads.get(lang);
    if (running) return running.state;
    // Cached briefly: status calls read disk synchronously for every language.
    // `speak` still checks disk.
    const now = Date.now();
    let c = this.installedCache.get(lang);
    if (!c || now - c.at > 5000) this.installedCache.set(lang, c = { at: now, installed: this.isInstalled(lang) });
    return c.installed ? { state: 'ready' } : { state: 'needs-download', sizeMb: this.needs(lang).sizeMb };
  }
  private installedCache = new Map<BasicLang, { at: number; installed: boolean }>();

  /** A window that asked for the status mid-download hears how it goes too, or its percentage stands still. */
  watch(windowId: number): void { for (const x of this.downloads.values()) x.waiting.add(windowId); }

  /** A second press joins the running download. */
  download(windowId: number, lang: BasicLang = 'en'): Promise<{ ok: boolean; error?: string }> {
    // Every window that asked gets the same progress.
    const running = this.downloads.get(lang);
    if (running) { running.waiting.add(windowId); this.d.deliver(windowId, { type: 'readiness', lang, state: running.state }); return running.done; }
    const waiting = new Set([windowId]);
    const push = () => { for (const w of waiting) if (this.d.isWindowAlive(w)) this.d.deliver(w, { type: 'readiness', lang, state: this.voiceState(lang) }); };
    const { sets } = this.needs(lang);
    const total = sets.reduce((n, x) => n + setBytes(x), 0);
    const entry = { state: { state: 'downloading', percent: 0 } as Extract<TtsVoiceState, { state: 'downloading' | 'unpacking' }>, done: Promise.resolve({ ok: true } as { ok: boolean; error?: string }), waiting, stop: new AbortController() };
    this.downloads.set(lang, entry);
    push();
    const run = async () => {
      let before = 0;
      for (const x of sets) {
        await this.d.assets.installFileSet(x, (p) => {
          if (entry.stop.signal.aborted) return;
          // One bar across all sets, never going backwards.
          if (p.phase === 'downloading') entry.state = { state: 'downloading', percent: sets.length === 1 ? p.percent : Math.round(((before + (setBytes(x) * p.percent) / 100) / total) * 100) };
          else if (p.phase === 'unpacking' && x === sets[sets.length - 1]) entry.state = { state: 'unpacking' };
          push();
        }, entry.stop.signal);
        before += setBytes(x);
      }
    };
    // Cancel is not a failure.
    entry.done = run().then(() => ({ ok: true }), (e: unknown) => (entry.stop.signal.aborted ? { ok: true } : { ok: false, error: e instanceof Error ? e.message : String(e) }))
      .then((r) => { this.downloads.delete(lang); this.installedCache.clear(); push(); return r; });
    return entry.done;
  }

  cancelDownload(lang: BasicLang): { ok: boolean } {
    const x = this.downloads.get(lang);
    if (x?.state.state === 'downloading') x.stop.abort();
    return { ok: true };
  }

  async speak(windowId: number, req: TtsSpeakRequest): Promise<TtsSpeakResult> {
    const why = this.d.unsupportedReason();
    if (why) return { ok: false, error: why, kind: 'failed' };
    // The speaker comes from the page: unknown names read in the default voice.
    const { lang, sid } = basicSpeaker(parseBasicVoice(req.basicVoice) ?? BASIC_DEFAULT_VOICE);
    if (!this.isInstalled(lang)) return { ok: false, needs: 'download', sizeMb: this.needs(lang).sizeMb };
    // Else a stuck process holds this reading behind the unfinished one.
    this.replaceIfStuck();
    if (this.worker && !this.loaded.has(lang) && this.loaded.size >= TTS_MAX_LANGS) this.dropWorker();
    const w = this.ensureWorker();
    this.loaded.add(lang);
    // Tell the old window to stop showing "Reading".
    const old = this.reading;
    if (old && old.readId !== req.readId && old.windowId !== windowId) this.d.deliver(old.windowId, { type: 'done', readId: old.readId });
    this.reading = { readId: req.readId, windowId, made: 0, played: 0 };
    if (this.outstanding === 0) this.lifeAt = Date.now();
    this.outstanding++;
    this.rearmWatchdog();
    this.armIdle();
    // The page may send anything; out-of-range speed garbles.
    const speed = clampSpeed(req.speed);
    w.send({ type: 'speak', readId: req.readId, sentences: req.sentences, from: req.from, lang, sid, speed });
    return { ok: true, via: 'builtin' };
  }

  ack(windowId: number, readId: string, seq: number): void {
    // Only the reader may pace its reading.
    if (this.reading?.readId === readId && this.reading.windowId === windowId) {
      this.reading.played = Math.max(this.reading.played, seq + 1);
      this.lifeAt = Date.now(); // the voice owes a sound again
      this.rearmWatchdog();
      this.worker?.send({ type: 'ack', readId, seq });
    }
  }

  async stop(windowId: number, readId: string): Promise<void> {
    if (this.reading?.readId !== readId || this.reading.windowId !== windowId) return;
    // Ask BEFORE clearing the reading: without one owes() is true and a healthy
    // voice waiting on the page would be killed.
    const owed = this.owes();
    this.reading = null;
    this.clearWatchdog();
    this.worker?.send({ type: 'stop', readId });
    // Stop can't interrupt a sound being made; drop a stuck process.
    if (owed) this.replaceIfStuck();
    this.armIdle();
  }

  shutdown(): void { this.letGo(); }

  private ensureWorker(): TtsWorkerHandle {
    if (this.worker) return this.worker;
    const w = this.d.spawnWorker();
    this.worker = w;
    this.loaded.clear();
    w.onMessage((m) => this.fromWorker(w, m));
    w.onExit((code) => {
      if (this.worker !== w) return; // we let it go ourselves: not "stopped unexpectedly"
      this.worker = null; this.outstanding = 0; this.clearWatchdog();
      if (this.idle) clearTimeout(this.idle);
      const r = this.reading; this.reading = null;
      if (r) this.d.deliver(r.windowId, { type: 'error', readId: r.readId, message: `${VOICE_NAME} stopped unexpectedly (exit code ${code ?? 'unknown'}).` });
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
      // Copy: only the sound, not the larger backing buffer, crosses to the window.
      const samples = m.samples.buffer.slice(m.samples.byteOffset, m.samples.byteOffset + m.samples.byteLength) as ArrayBuffer;
      this.d.deliver(r.windowId, { type: 'chunk', readId: m.readId, seq: m.seq, sentence: m.sentence, sampleRate: m.sampleRate, samples });
    } else {
      this.reading = null; this.clearWatchdog();
      this.d.deliver(r.windowId, m.type === 'done' ? { type: 'done', readId: m.readId } : { type: 'error', readId: m.readId, message: m.message });
      this.armIdle();
    }
  }

  private replaceIfStuck(): void {
    // Not stuck while it is waiting for the page.
    if (!this.worker || this.outstanding === 0 || !this.owes() || Date.now() - this.lifeAt <= TTS_STUCK_MS) return;
    this.dropWorker();
  }
  private dropWorker(): void {
    const w = this.worker; this.worker = null; this.outstanding = 0;
    try { w?.kill(); } catch { /* benign: already gone */ }
  }
  /** False while the page already holds the maximum run-ahead. */
  private owes(): boolean { const r = this.reading; return !r || r.made - r.played < TTS_AHEAD; }
  /** Armed only while the voice owes a sound. */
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
      this.d.deliver(windowId, { type: 'error', readId, message: first ? `${VOICE_NAME} took too long to start. Try again.` : `${VOICE_NAME} stopped responding. Try again.` });
      this.letGo(); // the next reading starts a fresh process
    }, TTS_SILENCE_MS);
    (this.watchdog as { unref?: () => void }).unref?.();
  }
  private clearWatchdog(): void { if (this.watchdog) clearTimeout(this.watchdog); this.watchdog = null; }

  /** Only while a process exists. */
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
    try { w?.kill(); } catch { /* benign: already gone */ }
  }
}
