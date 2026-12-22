// The computer's side of the read-aloud basic voice (card 267 task 9). Owns: whether the voice is on this computer, its one-time
// download, ONE speaking process (tts-worker.ts) started on first use and let go after ten idle minutes, and sending its sound to the window
// that asked. The sound is for that window alone — never broadcast.
import { BASIC_DEFAULT_VOICE, basicSpeaker, clampSpeed, parseBasicVoice } from '../../shared/tts-types';
import type { BasicLang, TtsVoiceState, TtsEvent, TtsSpeakRequest, TtsSpeakResult } from '../../shared/tts-types';
import type { VoiceAssetProgress, VoiceFileSet } from './voice-assets';
import type { TtsWorkerIn, TtsWorkerOut } from './tts-worker';
import { TTS_AHEAD } from './tts-pin';

/** One loaded voice is a few hundred MB of memory; ten idle minutes and it goes (same as voice typing's engine). */
export const TTS_IDLE_UNLOAD_MS = 10 * 60 * 1000;

/** WHY: a synchronous engine call cannot be interrupted, so a process that has made nothing (no sound, no finish) for this long is treated as stuck and replaced. */
const TTS_STUCK_MS = 8_000;
/** The longest silence, while the page is waiting for sound, before a reading ends with a notice (owner report 2026-12-19: nothing ever arrived and nothing ever said so).
 *  WHY counted from the last sign of life (the speak, the last sound, the page finishing one) and not from the start: a slow machine reading a long reply is slow, not stuck. */
const TTS_SILENCE_MS = 60_000;
const VOICE_NAME = 'The basic voice';

/** WHY two: each loaded language holds about 260 MB (measured 2026-12-22: seven of them, 1.9 GB). Two covers someone who works in two languages; a third starts a fresh process. */
const TTS_MAX_LANGS = 2;

export interface TtsWorkerHandle {
  send(m: TtsWorkerIn): void;
  kill(): void;
  onMessage(cb: (m: TtsWorkerOut) => void): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface TtsServiceDeps {
  /** The first-time card's size sentence for this voice's download (MB). */
  sizeMb: number;
  fileSet: VoiceFileSet;
  /** Another language's downloads (its voice, and the pronunciation data when this computer has none yet) and their size. Asked each time: what is missing changes. */
  pack(lang: Exclude<BasicLang, 'en'>): { sets: VoiceFileSet[]; sizeMb: number };
  assets: { fileSetInstalled(set: VoiceFileSet): boolean; removeFileSet(set: VoiceFileSet): Promise<void>; installFileSet(set: VoiceFileSet, on: (p: VoiceAssetProgress) => void): Promise<void> };
  spawnWorker(): TtsWorkerHandle;
  deliver(windowId: number, e: TtsEvent): void;
  isWindowAlive(windowId: number): boolean;
  /** A sentence when the speech engine is not published for this computer, else null. */
  unsupportedReason(): string | null;
}

const setBytes = (x: VoiceFileSet): number => x.files.reduce((n, f) => n + f.bytes, 0) + (x.archive?.bytes ?? 0);

export class TtsService {
  private worker: TtsWorkerHandle | null = null;
  /** Languages the running process has loaded. */
  private loaded = new Set<BasicLang>();
  private idle: ReturnType<typeof setTimeout> | null = null;
  /** `made` = sounds sent to the window, `played` = how many it has said it finished. */
  private reading: { readId: string; windowId: number; made: number; played: number } | null = null;
  /** The downloads running now, one entry per language. */
  private downloads = new Map<BasicLang, { state: Extract<TtsVoiceState, { state: 'downloading' | 'unpacking' }>; done: Promise<{ ok: boolean; error?: string }>; waiting: Set<number> }>();
  // How many speaks the process has been given and not yet "settled", and when it last showed life (took a speak while idle, made a sound, settled one).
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
    // WHY a short cache: the settings card asks for every language's state on every status call, and each answer is synchronous file reads on the thread that serves every window.
    // A few seconds old is fine for a card; `speak` still checks the disk itself, and a finished download clears this.
    const now = Date.now();
    let c = this.installedCache.get(lang);
    if (!c || now - c.at > 5000) this.installedCache.set(lang, c = { at: now, installed: this.isInstalled(lang) });
    return c.installed ? { state: 'ready' } : { state: 'needs-download', sizeMb: this.needs(lang).sizeMb };
  }
  private installedCache = new Map<BasicLang, { at: number; installed: boolean }>();

  /** The one-time download of one language; progress goes to the window that pressed Download. A second press joins the first. */
  download(windowId: number, lang: BasicLang = 'en'): Promise<{ ok: boolean; error?: string }> {
    // WHY every window that asked: a second window pressing Download joins the first, and must see the same progress, not a card stuck at 0.
    const running = this.downloads.get(lang);
    if (running) { running.waiting.add(windowId); this.d.deliver(windowId, { type: 'readiness', lang, state: running.state }); return running.done; }
    const waiting = new Set([windowId]);
    const push = () => { for (const w of waiting) if (this.d.isWindowAlive(w)) this.d.deliver(w, { type: 'readiness', lang, state: this.voiceState(lang) }); };
    const { sets } = this.needs(lang);
    const total = sets.reduce((n, x) => n + setBytes(x), 0);
    const entry = { state: { state: 'downloading', percent: 0 } as Extract<TtsVoiceState, { state: 'downloading' | 'unpacking' }>, done: Promise.resolve({ ok: true } as { ok: boolean; error?: string }), waiting };
    this.downloads.set(lang, entry);
    push();
    const run = async () => {
      let before = 0;
      for (const x of sets) {
        await this.d.assets.installFileSet(x, (p) => {
          // WHY scaled over all the sets: one bar that only moves forward, not one that starts again for the second file.
          if (p.phase === 'downloading') entry.state = { state: 'downloading', percent: sets.length === 1 ? p.percent : Math.round(((before + (setBytes(x) * p.percent) / 100) / total) * 100) };
          else if (p.phase === 'unpacking' && x === sets[sets.length - 1]) entry.state = { state: 'unpacking' };
          push();
        });
        before += setBytes(x);
      }
    };
    entry.done = run().then(() => ({ ok: true }), (e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
      .then((r) => { this.downloads.delete(lang); this.installedCache.clear(); push(); return r; });
    return entry.done;
  }

  async speak(windowId: number, req: TtsSpeakRequest): Promise<TtsSpeakResult> {
    const why = this.d.unsupportedReason();
    if (why) return { ok: false, error: why, kind: 'failed' };
    // WHY the list check: the speaker comes from the page as text; only the offered ones reach the model, and anything else (including the old eSpeak
    // names a saved choice may still carry) reads in the default voice instead of failing the reading.
    const { lang, sid } = basicSpeaker(parseBasicVoice(req.basicVoice) ?? BASIC_DEFAULT_VOICE);
    if (!this.isInstalled(lang)) return { ok: false, needs: 'download', sizeMb: this.needs(lang).sizeMb };
    // WHY here: a stuck process would hold this reading behind the one it never finished.
    this.replaceIfStuck();
    if (this.worker && !this.loaded.has(lang) && this.loaded.size >= TTS_MAX_LANGS) this.dropWorker();
    const w = this.ensureWorker();
    this.loaded.add(lang);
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
    w.send({ type: 'speak', readId: req.readId, sentences: req.sentences, from: req.from, lang, sid, speed });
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
    // WHY asked BEFORE the reading is cleared (review 3 F2): with no reading `owes()` is always true, so a healthy voice that was only waiting for the page (3 pieces ahead, page still
    // playing them, easily >8 s) looked stuck and was killed, costing the next reading a full process start.
    const owed = this.owes();
    this.reading = null;
    this.clearWatchdog();
    this.worker?.send({ type: 'stop', readId });
    // WHY: Stop cannot interrupt a sound being made; if the process is stuck in one it is let go so the next reading starts clean.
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
      if (this.worker !== w) return; // a process we let go of ourselves: nobody is told it "stopped unexpectedly"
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
    this.dropWorker();
  }
  private dropWorker(): void {
    const w = this.worker; this.worker = null; this.outstanding = 0;
    try { w?.kill(); } catch { /* benign: already gone */ }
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
      this.d.deliver(windowId, { type: 'error', readId, message: first ? `${VOICE_NAME} took too long to start. Try again.` : `${VOICE_NAME} stopped responding. Try again.` });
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
    try { w?.kill(); } catch { /* benign: already gone */ }
  }
}
