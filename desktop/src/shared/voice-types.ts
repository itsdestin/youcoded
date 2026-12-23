// The contract every surface of `window.claude.voice` agrees on (preload, remote-shim, Android SessionService,
// workbench fake). Desktop engine: Parakeet through sherpa-onnx; Android uses the phone's recogniser.

/** Whether the mic can listen right now, and if not, what stands in the way. */
export type VoiceReadiness =
  | { state: 'ready'; engine: string }
  /** The speech model is not downloaded. `sizeMb` drives progress; do NOT print it: the first-run card uses a fixed
   *  literal sentence so card and fake cannot disagree. */
  | { state: 'needs-download'; engine: string; sizeMb: number }
  | { state: 'downloading'; engine: string; sizeMb: number; percent: number }
  /** Unpacking before `ready`: without this card state the app looks finished or stuck. No percentage. Never on
   *  Android. */
  | { state: 'unpacking'; engine: string }
  /** A SPECIFIC reason, never a guess (error-message-standards.md). */
  | { state: 'unavailable'; reason: string };

/** Pushed while the mic is open. Contract: `cancel` emits nothing (the words are discarded); `stop` emits exactly one
 *  `final`, even when empty (a missing one leaves the box listening; a second pastes twice). */
export type VoiceEvent =
  | { type: 'readiness'; readiness: VoiceReadiness }
  /** Microphone loudness 0..1, several times a second — drives the little meter. */
  | { type: 'level'; value: number }
  /** `committed` = up to the last sentence-ending mark, `tail` = the rest (grey). `committed` CAN still change: the
   *  engine re-hears the open segment; only once a new segment starts is older text fixed. */
  | { type: 'partial'; committed: string; tail: string }
  /** The mic closed (tap, silence, or stop) and this is the whole utterance. */
  | { type: 'final'; text: string }
  /** A speech pass is running. The renderer's watchdog fires when these STOP (a long pass takes seconds, so no
   *  fixed deadline from `start` works). */
  | { type: 'heartbeat' }
  | { type: 'error'; message: string };

/** What the user is told when the computer refuses the microphone. Shared: main throws it and the renderer compares
 *  against it. */
export const MIC_REFUSED_SENTENCE =
  "Microphone access was refused by your computer. Allow it for YouCoded in your system's privacy settings, then check again.";

/** How the voice download's "the disk is full" sentence begins. Main writes it; the download card shows such a
 *  reason as its own message rather than under Details. */
export const VOICE_NO_SPACE_START = 'There is not enough free space';

/** Local desktop recognition hints, separate from the microphone lifecycle. */
export interface VoiceVocabularyBridge {
  get: () => Promise<string[]>;
  save: (phrases: string[]) => Promise<void>;
}

export interface VoiceBridge {
  status: () => Promise<VoiceReadiness>;
  /** Fetch the speech model; progress arrives as `readiness` events. */
  download: () => Promise<void>;
  /** Stop a running download; what arrived is kept. */
  cancelDownload: () => Promise<void>;
  start: () => Promise<void>;
  /** Close the mic and deliver `final`. */
  stop: () => Promise<void>;
  /** Close the mic and discard everything heard. */
  cancel: () => Promise<void>;
  /** One 100 ms slice, DESKTOP ONLY. `chunk` = Int16 16 kHz mono; `rms` rides along because main owns the silence
   *  stop. The worker recomputes per-frame energy itself. Optional: Android and the remote shim omit it, so callers
   *  test `typeof bridge.sendAudio`. */
  sendAudio?: (chunk: ArrayBuffer, rms: number) => void;
  /** OS microphone permission, DESKTOP ONLY (macOS, and Windows' privacy switch, which looks like "no microphone").
   *  Optional: on Android `status()` is authoritative. */
  micAccess?: () => Promise<'granted' | 'denied' | 'not-determined' | 'unknown'>;
  onEvent: (cb: (e: VoiceEvent) => void) => () => void;
}

/** THE grey/solid rule (worker and workbench fake; Android re-implements it in Kotlin against the same examples):
 *  up to and including the LAST `.`/`?`/`!` is `committed`, the rest is `tail`; no mark = all tail. Whitespace at
 *  the cut is trimmed; the composer joins with one space. Abbreviations and decimals are deliberately NOT
 *  special-cased: we split on the punctuation the ENGINE wrote. */
export function splitAtLastSentenceEnd(text: string): { committed: string; tail: string } {
  let cut = -1;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '.' || ch === '?' || ch === '!') { cut = i; break; }
  }
  if (cut < 0) return { committed: '', tail: text.trim() };
  return { committed: text.slice(0, cut + 1).trim(), tail: text.slice(cut + 1).trim() };
}
