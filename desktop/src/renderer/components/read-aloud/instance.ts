// The one Read aloud store of this window, made on first use (nothing about reading aloud costs anything until someone asks for it).
import type { TtsBridge } from '../../../shared/tts-types';
import { createReadAloudStore, type ReadAloudStore } from './store';
import { createWebPlayer } from './player';
import { createDeviceVoice, type DeviceVoice } from './device-voice';
import { readAloudPrefs } from './prefs';
import { soundPlaying } from '../media/sound-playing';

let store: ReadAloudStore | null = null;
let device: DeviceVoice | null = null;
/** This page's device-voice engine (the store's, and the setting card's list of voices). */
export function deviceVoiceEngine(): DeviceVoice { return (device ??= createDeviceVoice()); }
// window.claude.tts is looked up at call time so the store never holds a bridge that was swapped or not yet installed.
const bridge: TtsBridge = {
  status: () => window.claude.tts.status(),
  download: (lang) => window.claude.tts.download(lang),
  cancelDownload: (lang) => window.claude.tts.cancelDownload(lang),
  speak: (r) => window.claude.tts.speak(r),
  stop: (id) => window.claude.tts.stop(id),
  ack: (id, seq) => window.claude.tts.ack(id, seq),
  // Guards: a page without the bridge (a test, a stripped build) must not fail because a chat drew a message.
  onEvent: (cb) => window.claude?.tts?.onEvent?.(cb) ?? (() => {}),
};
/** The microphone is opening: the app stops talking. Makes no store if nothing was ever read. */
export function quietForMic(): void {
  soundPlaying.current?.stop();
  const s = store?.get();
  if (s?.phase === 'reading' && s.playing) store!.toggle();
  // Still fetching the voice: it must not start talking into the open mic when it arrives.
  else if (s?.phase === 'downloading') store!.dismissOffer();
}
export function readAloud(): ReadAloudStore {
  return (store ??= createReadAloudStore({ bridge, player: createWebPlayer(), device: deviceVoiceEngine(), prefs: readAloudPrefs }));
}
