// The Read aloud store: which message is being read, from the menu click to the last sentence. One reading
// per window. All three tiers (device voice, YouCoded basic voice, cloud voice) end up as phase 'reading';
// which one is read from THIS device's saved choice.
import React from 'react';
import { BASIC_DEFAULT_VOICE, BASIC_PACK_MB, BASIC_VOICE_DOWNLOAD_MB, basicDefaultFor, basicLangOf, clampSpeed, parseTier } from '../../../shared/tts-types';
import type { BasicLang, TtsBridge, TtsEvent, DeviceTtsEvent, TtsStatus, ReadAloudSettings, ReadAloudTier, TtsHelp } from '../../../shared/tts-types';
import type { DeviceVoice } from './device-voice';
import { CODE_NOTE, TABLE_NOTE, notesIn, sentencesOf } from './speakable';
import { messageLanguage } from './message-language';

export interface ReadAloudBuffer { samples?: Float32Array; sampleRate?: number; encoded?: { mime: string; base64: string } }
export interface ReadAloudPlayer {
  /** Queue one piece of sound to play right after the last; resolves once queued, calls onEnd when it has been heard. */
  schedule(b: ReadAloudBuffer, onEnd: () => void, onNearEnd?: () => void): Promise<void>;
  pause(): void; resume(): void; stop(): void;
  /** Called inside the tap, before anything is awaited: iPhone and iPad Safari only let sound out of an output woken there. */
  prime?(): void;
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
  /** A button the failure notice offers besides Try again. */
  help: TtsHelp | null;
  /** The card's own "Try again" is only for a failed download. */
  downloadFailed: boolean;
  /** The basic voice the first-time card offers and its size in MB. `instead`: the person's own ready voice,
   *  when only the message's language asked for another (a wrong guess never blocks hearing it). */
  offer: { engine: 'basic'; lang: BasicLang; sizeMb: number; instead: string | null } | null;
  /** frozen: a photo's reading shows as playing but nothing runs (workbench pictures only). */
  frozen: boolean;
}
const IDLE: ReadAloudState = { phase: 'idle', key: null, sessionId: null, playing: false, percent: 0, error: null, help: null, downloadFailed: false, offer: null, frozen: false };

/** The tier a reading uses. A device that never chose reads with `defaultTier`; never cloud (paid). An
 *  explicit choice is not rewritten: one that cannot be used says why, with no silent fallback. */
export function effectiveTier(mode: ReadAloudTier | null, defaultTier: 'basic' | 'device'): ReadAloudTier {
  // parseTier: an old saved 'builtin' reads as the basic voice.
  return parseTier(mode) ?? defaultTier;
}

// With no fallback, the person's next step is to pick a voice that works.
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
  /** The sentence of each sound received and not yet heard (basic voice), and of the last one heard. */
  let unheard: number[] = [], lastHeard = 0;
  /** A free voice that stops is started again once per asking. */
  let resumed = false;
  /** `skip`: sentences already heard of a cloud reading, so Try again does not pay for them twice. */
  let lastAsk: { key: string; text: string; sessionId: string | null; override?: Partial<ReadAloudSettings>; skip: number } | null = null;
  const set = (patch: Partial<ReadAloudState>) => { state = { ...state, ...patch }; for (const l of listeners) l(); };
  const reset = () => { readId = ''; unheard = []; lastHeard = 0; scheduled = ended = sentence = 0; genDone = false; waiters.forEach((w) => w()); waiters = []; };
  const newId = () => `r_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  const fail = (message: string, help?: TtsHelp) => { player.stop(); reset(); set({ ...IDLE, phase: 'failed', key: state.key, sessionId: state.sessionId, error: message, help: help ?? null }); };
  // player.stop() closes the audio context, so no audio device stays open with nothing being read.
  const finishIfDone = () => { if (genDone && ended >= scheduled) { player.stop(); reset(); set({ ...IDLE }); } };

  /** A voice process or device engine that stopped part way carries on from the sentence being heard, once.
   *  Never a cloud voice (paid), and not while paused. */
  const stopped = (message: string) => {
    if (resumed || route === 'cloud' || !state.playing) { fail(message); return; }
    resumed = true;
    const from = route === 'device' ? sentence : unheard[0] ?? lastHeard;
    player.stop(); reset();
    void begin(state.key!, sentences, from);
  };

  const onEvent = (e: TtsEvent | DeviceTtsEvent) => {
    if (e.type === 'readiness') {
      if (state.phase !== 'downloading' || e.lang !== state.offer?.lang) return;
      if (e.state.state === 'downloading') set({ percent: e.state.percent });
      return;
    }
    if (!readId || (e as { readId?: string }).readId !== readId) return; // an older reading's leftovers
    // Both engines report through one handler: an event from the engine NOT speaking this reading must not
    // end it, nor a built-in sound chunk touch a device reading.
    const deviceEvent = e.type === 'device-sentence' || e.type === 'device-done' || e.type === 'device-error';
    if (deviceEvent !== (route === 'device')) return;
    if (e.type === 'chunk') {
      scheduled++;
      const seq = e.seq, id = readId;
      unheard.push(e.sentence);
      void player.schedule({ samples: new Float32Array(e.samples), sampleRate: e.sampleRate }, () => {
        if (readId !== id) return;
        lastHeard = unheard.shift() ?? lastHeard;
        bridge.ack(id, seq); ended++; finishIfDone();
      });
    } else if (e.type === 'done') { genDone = true; finishIfDone(); }
    else if (e.type === 'error') stopped(e.message);
    else if (e.type === 'device-sentence') sentence = e.sentence;
    else if (e.type === 'device-done') { reset(); set({ ...IDLE }); }
    else if (e.type === 'device-error') stopped(e.message);
  };
  // Both: the page's engine reports here directly; a phone app's host reports through the backend bridge.
  bridge.onEvent(onEvent);
  device.onEvent(onEvent);

  /** A call that is rejected (a dropped connection, a timeout) is an answer too, or the chip says Reading forever. */
  const ask = (req: Parameters<TtsBridge['speak']>[0]) => bridge.speak(req).catch((e: Error): Awaited<ReturnType<TtsBridge['speak']>> => ({ ok: false, error: `Reading aloud failed: ${e.message}`, kind: 'failed' }));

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
    const r = await ask({ readId: id, sessionId, sentences: list, from, tier: 'basic', basicVoice, speed });
    if (readId !== id) return;
    if (!r.ok) { if ('needs' in r) { reset(); set({ ...IDLE, phase: 'offer', key, sessionId: state.sessionId, offer: { engine: 'basic', lang: basicLangOf(basicVoice), sizeMb: r.sizeMb, instead: null } }); pending = { key, sessionId: state.sessionId, sentences: list }; } else fail(r.error); }
  }

  /** A cloud voice is paid per part, so the next part is asked for only when the one playing is nearly finished: what is paid for is
   *  about what was heard, and Stop never leaves a long paid backlog behind. */
  async function runCloud(id: string, list: string[], sessionId: string | undefined) {
    let from = 0;
    let gate: Promise<void> = Promise.resolve();
    let playing: Promise<void> = Promise.resolve(); // the part now being heard
    const base = lastAsk?.skip ?? 0;
    for (;;) {
      await gate;
      if (readId !== id) return;
      const r = await ask({ readId: id, sessionId, sentences: list, from, tier: 'cloud', speed }); // WHY tier on every part: each part is paid, and says so
      if (readId !== id) return;
      if (!r.ok) {
        if ('error' in r && r.kind === 'stopped') return;
        await playing; // already paid for: hear it out before the notice stops the sound
        if (readId === id) { if ('error' in r) fail(r.error, r.help); else fail('The voice could not start.'); }
        return;
      }
      if (r.via !== 'cloud') { fail('The voice could not start.'); return; }
      scheduled++;
      let open!: () => void;
      gate = new Promise<void>((res) => { open = res; });
      let heard!: () => void;
      playing = new Promise<void>((res) => { heard = res; });
      waiters.push(open, heard); // a Stop opens them too, so nothing waits forever
      const through = r.to + 1;
      void player.schedule({ encoded: r.audio }, () => {
        if (readId !== id) return;
        if (lastAsk) lastAsk.skip = base + through;
        ended++; open(); heard(); finishIfDone();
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
    async start(key: string, text: string, sessionId: string | null = null, override?: Partial<ReadAloudSettings>, skip = 0) {
      lastAsk = { key, text, sessionId, override, skip };
      // First and synchronous: iPhone Safari only lets a page speak when a tap asked, and all below awaits.
      // Only while the choice could be the device voice; else that engine is not touched.
      if (lastTier === null || lastTier === 'device') device.prime();
      // stop() closes the old output before its first await; the new one is woken while still inside the tap.
      const stopping = self.stop();
      if (lastTier !== 'device') player.prime?.();
      await stopping;
      resumed = false;
      // Every way out below that reads nothing lets go of the output woken above, or it stays open with nothing on it.
      const refuse = (error: string, help: TtsHelp | null = null) => { player.stop(); set({ ...IDLE, phase: 'failed', key, sessionId, error, help }); };
      let list = sentencesOf(text).slice(skip);
      if (list.length === 0) { refuse('There is nothing to read.'); return; }
      let prefs: ReadAloudSettings;
      try { prefs = await deps.prefs.get(); } catch (e) { refuse(`Reading aloud could not start: ${(e as Error).message}`); return; }
      if (override) prefs = { ...prefs, ...override };
      ownVoice = prefs.basicVoice ?? BASIC_DEFAULT_VOICE; basicVoice = ownVoice; deviceVoice = prefs.deviceVoice; speed = clampSpeed(prefs.speed);
      // The device voice needs nothing from the computer (and works with it unreachable), so only ask otherwise.
      let st: TtsStatus | null = null;
      if (prefs.mode !== 'device') {
        try { st = await bridge.status(); } catch (e) { refuse(`Reading aloud could not start: ${(e as Error).message}`); return; }
      }
      route = prefs.mode === 'device' ? 'device' : effectiveTier(prefs.mode, st?.defaultTier ?? 'device');
      lastTier = route;
      if (route === 'device') {
        player.stop(); // nothing of ours will play: let go of the output woken above
        const ds = await device.status();
        if (!ds.available) { refuse(`${ds.reason ?? 'This device has no voice the app can use.'} ${CHOOSE_ANOTHER}`); return; }
      } else if (route === 'cloud') {
        if (!st!.cloud.ready) { refuse(st!.cloud.reason, 'providers'); return; }
      } else {
        // The YouCoded basic voice runs on the computer.
        // The voice follows the message's language; a sample is always the pressed voice; "not sure" is their own.
        const own = basicLangOf(ownVoice);
        const lang = override?.basicVoice ? own : messageLanguage(list.filter((s) => s !== CODE_NOTE && s !== TABLE_NOTE).join(' ')) ?? own;
        basicVoice = lang === own ? ownVoice : prefs.basicByLang?.[lang] ?? basicDefaultFor(lang);
        const asWritten = list;
        list = notesIn(lang, list);
        const stateOf = (l: BasicLang) => (l === 'en' ? st!.basic : st!.basicLangs?.[l] ?? st!.basic);
        const which = stateOf(lang);
        // A notice, not the device voice: this device cannot run the saved voice.
        if (!which) { refuse(NO_BASIC_HERE); return; }
        if (which.state === 'unavailable') { refuse(which.reason); return; }
        if (which.state !== 'ready') {
          pending = { key, sessionId, sentences: list, asWritten }; sentences = list;
          player.stop(); // Download is its own tap and wakes it again
          set({ ...IDLE, phase: 'offer', key, sessionId, offer: { engine: 'basic', lang, sizeMb: which.state === 'needs-download' ? which.sizeMb : lang === 'en' ? BASIC_VOICE_DOWNLOAD_MB : BASIC_PACK_MB, instead: lang !== own && stateOf(own)?.state === 'ready' ? ownVoice : null } });
          // Already on its way (asked for before the card was closed): no second offer, show that download.
          if (which.state !== 'needs-download') await self.download();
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
      player.prime?.(); // the Download press is its own tap
      set({ phase: 'downloading', percent: 0, error: null, downloadFailed: false }); // `offer` stays, so the card keeps saying which voice
      const r = await bridge.download(state.offer?.lang ?? 'en').catch((e: Error) => ({ ok: false, error: e.message }));
      // `pending !== p`: another message may have asked for another language meanwhile.
      if (pending !== p || state.phase !== 'downloading') return; // Not now was pressed meanwhile
      if (!r.ok) { set({ phase: 'offer', error: r.error ?? 'The voice download did not finish.', downloadFailed: true }); return; }
      pending = null;
      route = 'basic';
      set({ ...IDLE, phase: 'reading', key: p.key, sessionId: p.sessionId, playing: true });
      await begin(p.key, p.sentences);
    },
    /** The download card's Cancel: the card goes and the download itself stops. */
    cancelDownload() {
      const lang = state.offer?.lang ?? 'en';
      self.dismissOffer();
      void bridge.cancelDownload(lang).catch(() => {}); // benign: it then finishes by itself and is ready next time
    },
    /** The first-time card's way out of a wrong guess: read this message with the person's own voice, downloading nothing. */
    async readWithOwnVoice() {
      const p = pending; if (!p || !state.offer?.instead) return;
      pending = null; route = 'basic'; basicVoice = ownVoice;
      sentences = notesIn(basicLangOf(ownVoice), p.asWritten ?? p.sentences);
      set({ ...IDLE, phase: 'reading', key: p.key, sessionId: p.sessionId, playing: true });
      await begin(p.key, sentences);
    },
    dismissOffer() { pending = null; player.stop(); set({ ...IDLE }); },
    /** The failure notice's Try again: ask for the same message again. */
    retry() { return lastAsk ? self.start(lastAsk.key, lastAsk.text, lastAsk.sessionId, lastAsk.override, lastAsk.skip) : Promise.resolve(); },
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
