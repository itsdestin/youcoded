// The one Read aloud store of this window, made on first use (nothing about reading aloud costs anything until someone asks for it).
import type { TtsBridge } from '../../../shared/tts-types';
import { createReadAloudStore, type ReadAloudStore } from './store';
import { createWebPlayer } from './player';
import { createDeviceVoice, type DeviceVoice } from './device-voice';
import { readAloudPrefs } from './prefs';

let store: ReadAloudStore | null = null;
let device: DeviceVoice | null = null;
/** This page's device-voice engine (the store's, and the setting card's list of voices). */
export function deviceVoiceEngine(): DeviceVoice { return (device ??= createDeviceVoice()); }
// WHY a thin wrapper: window.claude.tts is the bridge for whichever door this page uses (Electron preload, a remote browser, the Android app);
// it is looked up at call time so the store never holds a bridge that was swapped or not yet installed.
const bridge: TtsBridge = {
  status: () => window.claude.tts.status(),
  // WHY the engine is passed on: without it a basic-voice download fetched Kokoro (the main side reads which voice from this argument).
  download: (engine) => window.claude.tts.download(engine),
  speak: (r) => window.claude.tts.speak(r),
  stop: (id) => window.claude.tts.stop(id),
  ack: (id, seq) => window.claude.tts.ack(id, seq),
  // WHY the guards: a page without the bridge (a test, a stripped build) must not fail merely because a chat drew a message.
  onEvent: (cb) => window.claude?.tts?.onEvent?.(cb) ?? (() => {}),
};
export function readAloud(): ReadAloudStore {
  return (store ??= createReadAloudStore({ bridge, player: createWebPlayer(), device: deviceVoiceEngine(), prefs: readAloudPrefs }));
}
