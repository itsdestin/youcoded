// The built-in read-aloud voice's host wiring (card 267 task 9): builds the TtsService on first use with Electron's own pieces.
// WHY lazy: nothing about reading aloud should cost anything at startup (performance rule 1); the speaking process starts only on a first Read aloud.
import { app, utilityProcess, webContents } from 'electron';
import * as path from 'path';
import type { TtsEvent } from '../../shared/tts-types';
import { VoiceAssets } from './voice-assets';
import { pickRuntime, unsupportedReason as runtimeReason } from './voice-pin';
import { ttsFileSet, basicFileSet } from './tts-pin';
import { BASIC_VOICE_DOWNLOAD_MB } from '../../shared/tts-types';
import { TtsService, type TtsWorkerHandle } from './tts-service';
import type { TtsWorkerOut } from './tts-worker';

const TTS_EVENT_CHANNEL = 'tts:chunk';
// WHY two services (Kokoro, the YouCoded basic voice = KittenTTS): separate downloads and separate speaking processes (the same tts-worker.js, each loading only its own model), so one never waits on or breaks the other.
const services: { kokoro: TtsService | null; basic: TtsService | null } = { kokoro: null, basic: null };

/** WHY Linux only: a Linux desktop very often has no speech voice installed at all, so a computer that never chose reads with the basic voice there; Windows and macOS always ship one. */
export function basicDefaultsToThisComputer(): boolean { return process.platform === 'linux'; }

/** The sentence for a computer the built-in voice cannot run on, or null. The Android backend has no Electron: its voice is the phone's own. */
function unsupported(kind: 'kokoro' | 'basic' = 'kokoro'): string | null {
  const name = kind === 'basic' ? 'basic' : 'built-in';
  if (!process.versions.electron) return `The ${name} voice runs on computers. A phone reads with its own voice.`;
  if (pickRuntime(process.platform, process.arch)) return null;
  return runtimeReason(process.platform, process.arch)?.replace('Voice typing is', `Reading aloud with the ${name} voice is`) ?? null;
}

export function getTtsService(kind: 'kokoro' | 'basic' = 'kokoro'): TtsService {
  const have = services[kind];
  if (have) return have;
  const userData = app.getPath('userData');
  const assets = new VoiceAssets(userData);
  const svc = new TtsService({
    kind,
    sizeMb: kind === 'basic' ? BASIC_VOICE_DOWNLOAD_MB : undefined,
    fileSet: kind === 'basic' ? basicFileSet(userData) : ttsFileSet(userData),
    assets,
    // WHY the same check for both: the basic voice (Kitten) runs on the same sherpa-onnx runtime as Kokoro, so a computer that has no published runtime has neither.
    unsupportedReason: () => unsupported(kind),
    spawnWorker: (): TtsWorkerHandle => {
      // WHY utilityProcess (as voice typing): Electron's own Node, which the speech add-on was built for, with its lifetime tied to the app's.
      const child = utilityProcess.fork(path.join(__dirname, 'tts-worker.js'), [userData, kind], { serviceName: kind === 'basic' ? 'youcoded-read-aloud-basic' : 'youcoded-read-aloud', stdio: 'pipe' });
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
  services[kind] = svc;
  return svc;
}

/** Quit: let go of the speaking process so it cannot outlive the app. */
export function shutdownTts(): void { for (const k of ['kokoro', 'basic'] as const) { services[k]?.shutdown(); services[k] = null; } }
