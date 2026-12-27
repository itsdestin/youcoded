// Hosts the voice service (channels in main/ipc/voice.ts).
// The mic permission is asked in main (ipc/voice.ts) before the mic opens: macOS
// KILLS an Electron app that touches the mic without asking.
import { registerPrefRows, keptIn } from '../synced-prefs/bus';
import { vocabularyRow } from '../synced-prefs/rows';
import { app, utilityProcess, webContents } from 'electron';
import { voiceVocabularyAssetPath } from './voice-recognizer-vocabulary';
import type { VoiceEvent } from '../../shared/voice-types';
import { sharedVoiceAssets } from './voice-assets';
import { VoiceVocabularyStore } from './voice-vocabulary';
import {
  VoiceService, voiceWorkerPath,
  type VoiceWorkerHandle, type VoiceWorkerToService,
} from './voice-service';

const EVENT_CHANNEL = 'voice:event';

let service: VoiceService | null = null;
let vocabulary: VoiceVocabularyStore | null = null;
export function getVoiceVocabularyStore(): VoiceVocabularyStore {
  if (!vocabulary) throw new Error('Voice vocabulary is not ready.');
  return vocabulary;
}

/** null before main starts it. */
export function getVoiceService(): VoiceService | null { return service; }

/** utilityProcess: the Node the add-on was built for, tied to the app's lifetime.
 *  stderr is piped: its last line is what we show on a forced close. */
function spawnVoiceWorker(userDataPath: string, vocabulary: readonly string[] = []): VoiceWorkerHandle {
  // The fork has no app API, and native reads need a real file outside asar.
  const asset = voiceVocabularyAssetPath(app.getAppPath(), app.isPackaged ? process.resourcesPath : undefined);
  const child = utilityProcess.fork(voiceWorkerPath(), [userDataPath, asset], {
    serviceName: 'youcoded-voice',
    stdio: 'pipe',
  });
  // Long lists exceed Windows' argv limit, so send them as one message before start.
  const snapshot = Object.freeze([...vocabulary]);
  let configured = false;
  return {
    send: (msg) => {
      // Register lifecycle callbacks before this send can throw, so the fork stays owned.
      if (!configured && snapshot.length) child.postMessage({ type: 'vocabulary', phrases: snapshot });
      configured = true;
      child.postMessage(msg);
    },
    kill: () => { child.kill(); },
    onMessage: (cb) => { child.on('message', (m: VoiceWorkerToService) => cb(m)); },
    onExit: (cb) => { child.on('exit', (code: number) => cb(code)); },
    onStderr: (cb) => {
      child.stderr?.on('data', (d: Buffer | string) => {
        for (const line of String(d).split('\n')) cb(line);
      });
    },
  };
}

/** Called once from main.ts. */
export function startVoice(userDataPath: string): void {
  // Shut down the previous engine, or a reload leaks a 1.14 GB process.
  service?.shutdown();

  // Preferences are per install, not synced.
  vocabulary = new VoiceVocabularyStore(userDataPath);
  registerPrefRows(...keptIn(() => vocabulary!.file, vocabularyRow(vocabulary)));
  const assets = sharedVoiceAssets(userDataPath);
  const instance = new VoiceService({
    assets,
    spawnWorker: (phrases) => spawnVoiceWorker(userDataPath, phrases),
    deliver: (id: number, event: VoiceEvent) => {
      const wc = webContents.fromId(id);
      if (wc && !wc.isDestroyed()) wc.send(EVENT_CHANNEL, event);
    },
    isWindowAlive: (id: number) => {
      const wc = webContents.fromId(id);
      return !!wc && !wc.isDestroyed();
    },
    onWindowGone: (id: number, cb: () => void) => {
      const wc = webContents.fromId(id);
      if (!wc) { cb(); return () => {}; }
      wc.once('destroyed', cb);
      return () => { wc.removeListener('destroyed', cb); };
    },
  });
  service = instance;
}

/** So a 1.14 GB process can't outlive Quit. */
export function shutdownVoiceHandlers(): void {
  service?.shutdown();
  service = null;
}
