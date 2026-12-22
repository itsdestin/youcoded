// The Read aloud store (card 267 task 9): which message is being read, and the whole path from the menu click to the last sentence.
// One reading at a time, in the whole window (design §9). The three tiers (this device's own voice, the YouCoded basic voice on the computer, a cloud
// voice) are the same to the chip: they all end up as phase 'reading' with Pause / Play / Stop. Which tier is read from THIS device's saved choice.
import React from 'react';
import { BASIC_DEFAULT_VOICE, BASIC_PACK_MB, BASIC_VOICE_DOWNLOAD_MB, basicDefaultFor, basicLangOf, clampSpeed, parseTier } from '../../../shared/tts-types';
import type { BasicLang, TtsBridge, TtsEvent, DeviceTtsEvent, TtsStatus, ReadAloudSettings, ReadAloudTier } from '../../../shared/tts-types';
import type { DeviceVoice } from './device-voice';
import { CODE_NOTE, TABLE_NOTE, notesIn, sentencesOf } from './speakable';
import { messageLanguage } from './message-language';

export interface ReadAloudBuffer { samples?: Float32Array; sampleRate?: number; encoded?: { mime: string; base64: string } }
export interface ReadAloudPlayer {
  /** Queue one piece of sound to play right after the last; resolves once queued, calls onEnd when it has been heard. */
  schedule(b: ReadAloudBuffer, onEnd: () => void, onNearEnd?: () => void): Promise<void>;
  pause(): void; resume(): void; stop(): void;
}

type ReadAloudPhase = 'idle' | 'offer' | 'downloading' | 'reading' | 'failed';
export interface ReadAloudState {
  phase: ReadAloudPhase;
  key: string | null;
  /** The chat the message belongs to: the reading stops when that chat is hidden, and a cloud voice charges it. */
  sessionId: string | null;
  playing: boolean;
  /** 0-100 while the voice downloads. */
  percent: number;
  error: string | null;
  /** The card's own "Try again" is only for a failed download. */
  downloadFailed: boolean;
  /** Which language of the YouCoded basic voice the first-time card is offering, and its size in MB. `instead`: the person's own chosen voice, when that is ready and it was the
   *  message's language that asked for another one (so a wrong guess never stands between them and hearing the message). */
  offer: { engine: 'basic'; lang: BasicLang; sizeMb: number; instead: string | null } | null;
  /** frozen: a photo's reading shows as playing but nothing runs (workbench pictures only). */
  frozen: boolean;
}
const IDLE: ReadAloudState = { phase: 'idle', key: null, sessionId: null, playing: false, percent: 0, error: null, downloadFailed: false, offer: null, frozen: false };

/** The tier a reading uses. A device that never chose (null) reads with `defaultTier` (the computer says it: a Linux computer the free basic voice, everything else this device's own voice);
 *  never cloud (paid). WHY an explicit choice is NOT rewritten (owner, 2026-12-19: "fine with no auto fallback"): a saved choice that cannot be used says why instead of quietly
 *  reading with a different voice than the one the person picked. */
export function effectiveTier(mode: ReadAloudTier | null, defaultTier: 'basic' | 'device'): ReadAloudTier {
  // WHY parseTier: a stray 'builtin' (Kokoro's old saved name) must never come back out; it reads as the basic voice.
  return parseTier(mode) ?? defaultTier;
}

// WHY a pointer to Settings in these notices: with no fallback, the person's next step is to pick a voice that works.
const CHOOSE_ANOTHER = 'You can choose another voice in Settings.';
const NO_BASIC_HERE = `The YouCoded basic voice isn't available on this device. ${CHOOSE_ANOTHER}`;

export function createReadAloudStore(deps: { bridge: TtsBridge; player: ReadAloudPlayer; device: DeviceVoice; prefs: { get(): Promise<ReadAloudSettings> } }) {
  const { bridge, player, device } = deps;
  let state: ReadAloudState = IDLE;
  const listeners = new Set<() => void>();
  let readId = '';
  let route: ReadAloudTier = 'basic';
  let lastTier: ReadAloudTier | null = null;
  let basicVoice: string | undefined;
  let deviceVoice: string | null = null;
  /** Talking speed of the reading being started (the saved choice, 1 = normal). */
  let speed = 1;
  let sentences: string[] = [];
  /** The person's own chosen basic voice, whatever language the message is in. */
  let ownVoice = BASIC_DEFAULT_VOICE;
  let pending: { key: string; sessionId: string | null; sentences: string[]; /** the words before the skipped-code notes were put in the voice's language */ asWritten?: string[] } | null = null;
  let scheduled = 0, ended = 0, genDone = false, sentence = 0;
  let waiters: Array<() => void> = [];
  let lastAsk: { key: string; text: string; sessionId: string | null; override?: Partial<ReadAloudSettings> } | null = null;
  const set = (patch: Partial<ReadAloudState>) => { state = { ...state, ...patch }; for (const l of listeners) l(); };
  const reset = () => { readId = ''; scheduled = ended = sentence = 0; genDone = false; waiters.forEach((w) => w()); waiters = []; };
  const newId = () => `r_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  const fail = (message: string) => { player.stop(); reset(); set({ ...IDLE, phase: 'failed', key: state.key, sessionId: state.sessionId, error: message }); };
  // WHY player.stop() at the end: it closes the reading's audio context, so no audio device stays open once nothing is being read (nothing is playing, so nothing is cut off).
  const finishIfDone = () => { if (genDone && ended >= scheduled) { player.stop(); reset(); set({ ...IDLE }); } };

  const onEvent = (e: TtsEvent | DeviceTtsEvent) => {
    if (e.type === 'readiness') {
      if (state.phase !== 'downloading' || e.lang !== state.offer?.lang) return;
      if (e.state.state === 'downloading') set({ percent: e.state.percent });
      return;
    }
    if (!readId || (e as { readId?: string }).readId !== readId) return; // an older reading's leftovers
    // WHY the route check: this device's engine and the computer's built-in/cloud voice report through one handler. An event from the engine that is NOT speaking this reading
    // (a device-engine failure during a Built-in reading) must never end it, nor a built-in sound chunk touch a device reading.
    const deviceEvent = e.type === 'device-sentence' || e.type === 'device-done' || e.type === 'device-error';
    if (deviceEvent !== (route === 'device')) return;
    if (e.type === 'chunk') {
      scheduled++;
      const seq = e.seq, id = readId;
      void player.schedule({ samples: new Float32Array(e.samples), sampleRate: e.sampleRate }, () => {
        if (readId !== id) return;
        bridge.ack(id, seq); ended++; finishIfDone();
      });
    } else if (e.type === 'done') { genDone = true; finishIfDone(); }
    else if (e.type === 'error') fail(e.message);
    else if (e.type === 'device-sentence') sentence = e.sentence;
    else if (e.type === 'device-done') { reset(); set({ ...IDLE }); }
    else if (e.type === 'device-error') fail(e.message);
  };
  // WHY both: the page's own engine reports here directly; a phone app's host reports through the backend bridge (remote-tts-bridge forwards speech:event).
  bridge.onEvent(onEvent);
  device.onEvent(onEvent);

  async function begin(key: string, list: string[], from = 0) {
    const sessionId = state.sessionId ?? undefined;
    if (route === 'device') {
      if (!readId) readId = newId();
      sentence = from;
      const id = readId;
      const r = await device.speak({ readId: id, sentences: list, from, voice: deviceVoice, speed });
      if (readId !== id) return; // stopped while it was starting
      if (!r.ok) fail(r.error);
      return;
    }
    readId = newId();
    const id = readId;
    if (route === 'cloud') { void runCloud(id, list, sessionId); return; }
    const r = await bridge.speak({ readId: id, sessionId, sentences: list, from: 0, tier: 'basic', basicVoice, speed });
    if (readId !== id) return;
    if (!r.ok) { if ('needs' in r) { reset(); set({ ...IDLE, phase: 'offer', key, sessionId: state.sessionId, offer: { engine: 'basic', lang: basicLangOf(basicVoice), sizeMb: r.sizeMb, instead: null } }); pending = { key, sessionId: state.sessionId, sentences: list }; } else fail(r.error); }
  }

  /** A cloud voice is paid per part, so the next part is asked for only when the one playing is nearly finished: what is paid for is
   *  about what was heard, and Stop never leaves a long paid backlog behind. */
  async function runCloud(id: string, list: string[], sessionId: string | undefined) {
    let from = 0;
    let gate: Promise<void> = Promise.resolve();
    for (;;) {
      await gate;
      if (readId !== id) return;
      const r = await bridge.speak({ readId: id, sessionId, sentences: list, from, tier: 'cloud', speed }); // WHY tier on every part: each part is paid, and says so
      if (readId !== id) return;
      if (!r.ok) { if ('error' in r && r.kind === 'stopped') return; fail('error' in r ? r.error : 'The voice could not start.'); return; }
      if (r.via !== 'cloud') { fail('The voice could not start.'); return; }
      scheduled++;
      let open!: () => void;
      gate = new Promise<void>((res) => { open = res; });
      waiters.push(open); // a Stop opens it too, so nothing waits forever
      void player.schedule({ encoded: r.audio }, () => {
        if (readId !== id) return;
        ended++; open(); finishIfDone();
      }, open).catch((e: Error) => { if (readId === id) fail(`The sound could not be played: ${e.message}`); });
      if (r.done) { genDone = true; return; }
      from = r.to + 1;
    }
  }

  const self = {
    get: () => state,
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    readingKey: () => (state.phase === 'reading' ? state.key : null),

    /** `override` is for the setting card's per-voice play buttons: read with THAT voice without saving it as the choice. */
    async start(key: string, text: string, sessionId: string | null = null, override?: Partial<ReadAloudSettings>) {
      lastAsk = { key, text, sessionId, override };
      // WHY first and synchronous: some browsers (iPhone Safari) only let a page speak when a tap has asked for speech, and everything below awaits.
      // WHY only until the choice is known: the warm-up is for the device's own voice (and only iPhone Safari acts on it); once this window knows the choice is
      // Built-in or Cloud, the device engine is not touched at all.
      if (lastTier === null || lastTier === 'device') device.prime();
      await self.stop();
      let list = sentencesOf(text);
      if (list.length === 0) { set({ ...IDLE, phase: 'failed', key, sessionId, error: 'There is nothing to read.' }); return; }
      let prefs: ReadAloudSettings;
      try { prefs = await deps.prefs.get(); } catch (e) { set({ ...IDLE, phase: 'failed', key, sessionId, error: `Reading aloud could not start: ${(e as Error).message}` }); return; }
      if (override) prefs = { ...prefs, ...override };
      ownVoice = prefs.basicVoice ?? BASIC_DEFAULT_VOICE; basicVoice = ownVoice; deviceVoice = prefs.deviceVoice; speed = clampSpeed(prefs.speed);
      // WHY the computer is asked only when the device's own voice is not simply chosen: that voice needs nothing from the computer (and works with it unreachable).
      let st: TtsStatus | null = null;
      if (prefs.mode !== 'device') {
        try { st = await bridge.status(); } catch (e) { set({ ...IDLE, phase: 'failed', key, sessionId, error: `Reading aloud could not start: ${(e as Error).message}` }); return; }
      }
      route = prefs.mode === 'device' ? 'device' : effectiveTier(prefs.mode, st?.defaultTier ?? 'device');
      lastTier = route;
      if (route === 'device') {
        const ds = await device.status();
        if (!ds.available) { set({ ...IDLE, phase: 'failed', key, sessionId, error: `${ds.reason ?? 'This device has no voice the app can use.'} ${CHOOSE_ANOTHER}` }); return; }
      } else if (route === 'cloud') {
        if (!st!.cloud.ready) { set({ ...IDLE, phase: 'failed', key, sessionId, error: st!.cloud.reason }); return; }
      } else {
        // The YouCoded basic voice runs on the computer.
        // The voice follows the message's language (owner, 2026-12-22); a sample is always the voice that was pressed, and "not sure" is the person's own voice.
        const own = basicLangOf(ownVoice);
        const lang = override?.basicVoice ? own : messageLanguage(list.filter((s) => s !== CODE_NOTE && s !== TABLE_NOTE).join(' ')) ?? own;
        basicVoice = lang === own ? ownVoice : prefs.basicByLang?.[lang] ?? basicDefaultFor(lang);
        const asWritten = list;
        list = notesIn(lang, list);
        const stateOf = (l: BasicLang) => (l === 'en' ? st!.basic : st!.basicLangs?.[l] ?? st!.basic);
        const which = stateOf(lang);
        // WHY a notice and not the device voice: this device cannot run the voice (the Android app, a phone browser) and the saved choice is that voice.
        if (!which) { set({ ...IDLE, phase: 'failed', key, sessionId, error: NO_BASIC_HERE }); return; }
        if (which.state === 'unavailable') { set({ ...IDLE, phase: 'failed', key, sessionId, error: which.reason }); return; }
        if (which.state !== 'ready') {
          pending = { key, sessionId, sentences: list, asWritten }; sentences = list;
          set({ ...IDLE, phase: 'offer', key, sessionId, offer: { engine: 'basic', lang, sizeMb: which.state === 'needs-download' ? which.sizeMb : lang === 'en' ? BASIC_VOICE_DOWNLOAD_MB : BASIC_PACK_MB, instead: lang !== own && stateOf(own)?.state === 'ready' ? ownVoice : null } });
          return;
        }
      }
      sentences = list;
      set({ ...IDLE, phase: 'reading', key, sessionId, playing: true });
      await begin(key, list);
    },

    /** The first-time card's Download: get the voice, then read what was asked for. */
    async download() {
      const p = pending; if (!p) return;
      set({ phase: 'downloading', percent: 0, error: null, downloadFailed: false }); // `offer` stays, so the card keeps saying which voice
      const r = await bridge.download(state.offer?.lang ?? 'en').catch((e: Error) => ({ ok: false, error: e.message }));
      // WHY `pending !== p` too (review, 2026-12-22): another message may have asked for another language meanwhile; this finish must not start or fail that one.
      if (pending !== p || state.phase !== 'downloading') return; // Not now was pressed meanwhile
      if (!r.ok) { set({ phase: 'offer', error: r.error ?? 'The voice download did not finish.', downloadFailed: true }); return; }
      pending = null;
      route = 'basic';
      set({ ...IDLE, phase: 'reading', key: p.key, sessionId: p.sessionId, playing: true });
      await begin(p.key, p.sentences);
    },
    /** The first-time card's way out of a wrong guess: read this message with the person's own voice, downloading nothing. */
    async readWithOwnVoice() {
      const p = pending; if (!p || !state.offer?.instead) return;
      pending = null; route = 'basic'; basicVoice = ownVoice;
      sentences = notesIn(basicLangOf(ownVoice), p.asWritten ?? p.sentences);
      set({ ...IDLE, phase: 'reading', key: p.key, sessionId: p.sessionId, playing: true });
      await begin(p.key, sentences);
    },
    dismissOffer() { pending = null; set({ ...IDLE }); },
    /** The failure notice's Try again: ask for the same message again. */
    retry() { return lastAsk ? self.start(lastAsk.key, lastAsk.text, lastAsk.sessionId, lastAsk.override) : Promise.resolve(); },
    dismissFailure() { if (state.phase === 'failed') set({ ...IDLE }); },

    toggle() {
      if (state.phase !== 'reading') return;
      if (state.frozen) { set({ frozen: false, playing: false }); return; }
      if (state.playing) {
        set({ playing: false });
        if (route === 'device') void device.stop(readId); else player.pause();
      } else {
        set({ playing: true });
        if (route === 'device') void begin(state.key!, sentences, sentence); else player.resume();
      }
    },

    async stop() {
      const id = readId, was = state.phase;
      if (was === 'idle') return;
      pending = null;
      player.stop(); reset();
      set({ ...IDLE });
      if (id) await (route === 'device' ? device.stop(id) : bridge.stop(id)).catch(() => {}); // benign: stopping is best effort; the reading is already over on this screen
    },

    /** A chat was hidden or closed: whatever belongs to it (a reading, its first-time card, its download card, a failure notice) goes. One reading, one card, in one chat. */
    onChatHidden(sessionId: string) { if (state.phase !== 'idle' && state.sessionId === sessionId) void self.stop(); },

    /** Workbench pictures only: show a reading part-way through, frozen. */
    showFrozen(key: string, sessionId: string | null = null) { set({ ...IDLE, phase: 'reading', key, sessionId, playing: true, frozen: true }); },
  };
  return self;
}

export type ReadAloudStore = ReturnType<typeof createReadAloudStore>;

export function useReadAloud(store: ReadAloudStore): ReadAloudState {
  return React.useSyncExternalStore(store.subscribe, store.get, store.get);
}
