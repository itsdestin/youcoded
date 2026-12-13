// The Read aloud store (card 267 task 9): which message is being read, and the whole path from the menu click to the last sentence.
// One reading at a time, in the whole window (design §9). The three voices (the built-in one on this computer, a cloud voice, the phone's own)
// are the same to the chip: they all end up as phase 'reading' with Pause / Play / Stop.
import React from 'react';
import type { TtsBridge, TtsEvent, PhoneTtsEvent, TtsStatus } from '../../../shared/tts-types';
import { sentencesOf } from './speakable';

export interface ReadAloudBuffer { samples?: Float32Array; sampleRate?: number; encoded?: { mime: string; base64: string } }
export interface ReadAloudPlayer {
  /** Queue one piece of sound to play right after the last; resolves once queued, calls onEnd when it has been heard. */
  schedule(b: ReadAloudBuffer, onEnd: () => void): Promise<void>;
  pause(): void; resume(): void; stop(): void;
}

type ReadAloudPhase = 'idle' | 'offer' | 'downloading' | 'reading' | 'failed';
export interface ReadAloudState {
  phase: ReadAloudPhase;
  key: string | null;
  playing: boolean;
  /** 0-100 while the voice downloads. */
  percent: number;
  error: string | null;
  /** The card's own "Try again" is only for a failed download. */
  downloadFailed: boolean;
  /** frozen: a photo's reading shows as playing but nothing runs (workbench pictures only). */
  frozen: boolean;
}
const IDLE: ReadAloudState = { phase: 'idle', key: null, playing: false, percent: 0, error: null, downloadFailed: false, frozen: false };

/** WHY two groups ahead at most: a cloud voice is paid per group, so a reading must not spend the whole message before it is heard. */
const CLOUD_AHEAD = 1;

export function createReadAloudStore(deps: { bridge: TtsBridge; player: ReadAloudPlayer }) {
  const { bridge, player } = deps;
  let state: ReadAloudState = IDLE;
  const listeners = new Set<() => void>();
  let readId = '';
  let route: TtsStatus['route'] = 'builtin';
  let sentences: string[] = [];
  let pending: { key: string; sentences: string[] } | null = null;
  let scheduled = 0, ended = 0, genDone = false, sentence = 0;
  let waiters: Array<() => void> = [];
  let lastAsk: { key: string; text: string } | null = null;
  const set = (patch: Partial<ReadAloudState>) => { state = { ...state, ...patch }; for (const l of listeners) l(); };
  const reset = () => { readId = ''; scheduled = ended = sentence = 0; genDone = false; waiters.forEach((w) => w()); waiters = []; };
  const newId = () => `r_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  const fail = (message: string) => { player.stop(); reset(); set({ ...IDLE, phase: 'failed', key: state.key, error: message }); };
  const finishIfDone = () => { if (genDone && ended >= scheduled) { reset(); set({ ...IDLE }); } };

  bridge.onEvent((e: TtsEvent | PhoneTtsEvent) => {
    if (e.type === 'readiness') {
      if (state.phase !== 'downloading') return;
      if (e.state.state === 'downloading') set({ percent: e.state.percent });
      return;
    }
    if (!readId || (e as { readId?: string }).readId !== readId) return; // an older reading's leftovers
    if (e.type === 'chunk') {
      scheduled++;
      const seq = e.seq, id = readId;
      void player.schedule({ samples: new Float32Array(e.samples), sampleRate: e.sampleRate }, () => {
        if (readId !== id) return;
        bridge.ack(id, seq); ended++; finishIfDone();
      });
    } else if (e.type === 'done') { genDone = true; finishIfDone(); }
    else if (e.type === 'error') fail(e.message);
    else if (e.type === 'phone-sentence') sentence = e.sentence;
    else if (e.type === 'phone-done') { reset(); set({ ...IDLE }); }
    else if (e.type === 'phone-error') fail(e.message);
  });

  async function begin(key: string, list: string[], from = 0) {
    if (route === 'phone') {
      if (!readId) readId = newId();
      sentence = from;
      const r = await bridge.speak({ readId, sentences: list, from, via: 'phone' });
      if (!r.ok) fail('error' in r ? r.error : 'The voice could not start.');
      return;
    }
    readId = newId();
    const id = readId;
    if (route === 'cloud') { void runCloud(id, list); return; }
    const r = await bridge.speak({ readId: id, sentences: list, from: 0 });
    if (readId !== id) return;
    if (!r.ok) { if ('needs' in r) { reset(); set({ ...IDLE, phase: 'offer', key }); } else fail(r.error); }
  }

  async function runCloud(id: string, list: string[]) {
    let from = 0;
    for (;;) {
      // Hold while two groups are already queued and unheard.
      while (readId === id && scheduled - ended > CLOUD_AHEAD) await new Promise<void>((res) => waiters.push(res));
      if (readId !== id) return;
      const r = await bridge.speak({ readId: id, sentences: list, from });
      if (readId !== id) return;
      if (!r.ok) { if ('error' in r && r.kind === 'stopped') return; fail('error' in r ? r.error : 'The voice could not start.'); return; }
      if (r.via !== 'cloud') { fail('The voice could not start.'); return; }
      scheduled++;
      void player.schedule({ encoded: r.audio }, () => {
        if (readId !== id) return;
        ended++; waiters.splice(0).forEach((w) => w()); finishIfDone();
      }).catch((e: Error) => { if (readId === id) fail(`The sound could not be played: ${e.message}`); });
      if (r.done) { genDone = true; return; }
      from = r.to + 1;
    }
  }

  const self = {
    get: () => state,
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    readingKey: () => (state.phase === 'reading' ? state.key : null),

    async start(key: string, text: string) {
      lastAsk = { key, text };
      await self.stop();
      const list = sentencesOf(text);
      if (list.length === 0) { set({ ...IDLE, phase: 'failed', key, error: 'There is nothing to read.' }); return; }
      let st: TtsStatus;
      try { st = await bridge.status(); } catch (e) { set({ ...IDLE, phase: 'failed', key, error: `Reading aloud could not start: ${(e as Error).message}` }); return; }
      route = st.route;
      if (route === 'none') { set({ ...IDLE, phase: 'failed', key, error: st.cloud.ready ? 'No voice is available.' : st.cloud.reason }); return; }
      if (route === 'cloud' && !st.cloud.ready) { set({ ...IDLE, phase: 'failed', key, error: st.cloud.reason }); return; }
      if (route === 'builtin' && st.builtin) {
        if (st.builtin.state === 'unavailable') { set({ ...IDLE, phase: 'failed', key, error: st.builtin.reason }); return; }
        if (st.builtin.state !== 'ready') { pending = { key, sentences: list }; sentences = list; set({ ...IDLE, phase: 'offer', key }); return; }
      }
      sentences = list;
      set({ ...IDLE, phase: 'reading', key, playing: true });
      await begin(key, list);
    },

    /** The first-time card's Download: get the voice, then read what was asked for. */
    async download() {
      const p = pending; if (!p) return;
      set({ phase: 'downloading', percent: 0, error: null, downloadFailed: false });
      const r = await bridge.download().catch((e: Error) => ({ ok: false, error: e.message }));
      if (state.phase !== 'downloading') return; // Not now was pressed meanwhile
      if (!r.ok) { set({ phase: 'offer', error: r.error ?? 'The voice download did not finish.', downloadFailed: true }); return; }
      pending = null;
      route = 'builtin';
      set({ ...IDLE, phase: 'reading', key: p.key, playing: true });
      await begin(p.key, p.sentences);
    },
    dismissOffer() { pending = null; set({ ...IDLE }); },
    /** The failure notice's Try again: ask for the same message again. */
    retry() { return lastAsk ? self.start(lastAsk.key, lastAsk.text) : Promise.resolve(); },
    dismissFailure() { if (state.phase === 'failed') set({ ...IDLE }); },

    toggle() {
      if (state.phase !== 'reading') return;
      if (state.frozen) { set({ frozen: false, playing: false }); return; }
      if (state.playing) {
        set({ playing: false });
        if (route === 'phone') void bridge.stop(readId, 'phone'); else player.pause();
      } else {
        set({ playing: true });
        if (route === 'phone') void begin(state.key!, sentences, sentence); else player.resume();
      }
    },

    async stop() {
      const id = readId, was = state.phase;
      if (was === 'idle') return;
      pending = null;
      player.stop(); reset();
      set({ ...IDLE });
      if (id) await bridge.stop(id, route === 'phone' ? 'phone' : undefined).catch(() => {});
    },

    /** Another chat was opened: its messages are not the ones being read. */
    onSessionChanged() { if (state.phase === 'reading') void self.stop(); },

    /** Workbench pictures only: show a reading part-way through, frozen. */
    showFrozen(key: string) { set({ ...IDLE, phase: 'reading', key, playing: true, frozen: true }); },
  };
  return self;
}

export type ReadAloudStore = ReturnType<typeof createReadAloudStore>;

export function useReadAloud(store: ReadAloudStore): ReadAloudState {
  return React.useSyncExternalStore(store.subscribe, store.get, store.get);
}
