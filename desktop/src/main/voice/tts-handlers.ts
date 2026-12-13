// The built-in read-aloud voice's host wiring (card 267 task 9): builds the TtsService on first use with Electron's own pieces.
// WHY lazy: nothing about reading aloud should cost anything at startup (performance rule 1); the speaking process starts only on a first Read aloud.
import { app, utilityProcess, webContents } from 'electron';
import * as path from 'path';
import type { TtsEvent } from '../../shared/tts-types';
import { VoiceAssets } from './voice-assets';
import { pickRuntime, unsupportedReason as runtimeReason } from './voice-pin';
import { ttsFileSet } from './tts-pin';
import { TtsService, type TtsWorkerHandle } from './tts-service';
import type { TtsWorkerOut } from './tts-worker';

const TTS_EVENT_CHANNEL = 'tts:chunk';
let service: TtsService | null = null;

/** The sentence for a computer the built-in voice cannot run on, or null. The Android backend has no Electron: its voice is the phone's own. */
function unsupported(): string | null {
  if (!process.versions.electron) return 'The built-in voice runs on computers. A phone reads with its own voice.';
  if (pickRuntime(process.platform, process.arch)) return null;
  return runtimeReason(process.platform, process.arch)?.replace('Voice typing is', 'Reading aloud with the built-in voice is') ?? null;
}

export function getTtsService(): TtsService {
  if (service) return service;
  const userData = app.getPath('userData');
  const assets = new VoiceAssets(userData);
  service = new TtsService({
    fileSet: ttsFileSet(userData),
    assets,
    unsupportedReason: unsupported,
    spawnWorker: (): TtsWorkerHandle => {
      // WHY utilityProcess (as voice typing): Electron's own Node, which the speech add-on was built for, with its lifetime tied to the app's.
      const child = utilityProcess.fork(path.join(__dirname, 'tts-worker.js'), [userData], { serviceName: 'youcoded-read-aloud', stdio: 'pipe' });
      // WHY drained: stdio is piped, and a pipe nobody reads fills up and blocks the process that writes to it (the engine prints while it loads).
      child.stdout?.on('data', () => {});
      child.stderr?.on('data', () => {});
      return {
        send: (m) => child.postMessage(m),
        kill: () => { child.kill(); },
        onMessage: (cb) => { child.on('message', (m: TtsWorkerOut) => cb(m)); },
        onExit: (cb) => { child.on('exit', (c: number) => cb(c)); },
      };
    },
    deliver: (id: number, e: TtsEvent) => { const wc = webContents.fromId(id); if (wc && !wc.isDestroyed()) wc.send(TTS_EVENT_CHANNEL, e); },
    isWindowAlive: (id: number) => { const wc = webContents.fromId(id); return !!wc && !wc.isDestroyed(); },
  });
  return service;
}

/** Quit: let go of the speaking process so it cannot outlive the app. */
export function shutdownTts(): void { service?.shutdown(); service = null; }
