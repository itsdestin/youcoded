// Wires the basic read-aloud voice to Electron. Lazy: nothing runs until the first
// Read aloud.
import { app, utilityProcess, webContents } from 'electron';
import * as path from 'path';
import type { TtsEvent } from '../../shared/tts-types';
import { sharedVoiceAssets } from './voice-assets';
import { pickRuntime, unsupportedReason as runtimeReason } from './voice-pin';
import { basicFileSet, packFileSet, packMb, speechDataFileSet } from './tts-pin';
import { BASIC_VOICE_DOWNLOAD_MB } from '../../shared/tts-types';
import { TtsService, type TtsWorkerHandle } from './tts-service';
import { removeLeftoverKokoro } from './kokoro-cleanup';
import type { TtsWorkerOut } from './tts-worker';

const TTS_EVENT_CHANNEL = 'tts:chunk';
let service: TtsService | null = null;

/** Linux often has no system speech voice; Windows and macOS always do. */
export function basicDefaultsToThisComputer(): boolean { return process.platform === 'linux'; }

/** Why the basic voice can't run here, or null. The Android backend has no Electron. */
function unsupported(): string | null {
  if (!process.versions.electron) return 'The basic voice runs on computers. A phone reads with its own voice.';
  if (pickRuntime(process.platform, process.arch)) return null;
  return runtimeReason(process.platform, process.arch)?.replace('Voice typing is', 'Reading aloud with the basic voice is') ?? null;
}

export function getTtsService(): TtsService {
  if (service) return service;
  const userData = app.getPath('userData');
  const assets = sharedVoiceAssets(userData);
  const svc = new TtsService({
    sizeMb: BASIC_VOICE_DOWNLOAD_MB,
    fileSet: basicFileSet(userData),
    pack: (lang) => {
      // An English voice already carries the pronunciation data.
      const hasData = assets.fileSetInstalled(basicFileSet(userData));
      const data = speechDataFileSet(userData);
      return { sets: hasData ? [packFileSet(userData, lang)] : [data, packFileSet(userData, lang)], sizeMb: packMb(lang, !hasData && !assets.fileSetInstalled(data)) };
    },
    assets,
    // Needs voice typing's sherpa-onnx runtime.
    unsupportedReason: () => unsupported(),
    spawnWorker: (): TtsWorkerHandle => {
      // utilityProcess: the Node the add-on was built for, and dies with the app.
      const child = utilityProcess.fork(path.join(__dirname, 'tts-worker.js'), [userData], { serviceName: 'youcoded-read-aloud-basic', stdio: 'pipe' });
      // Drain: an unread pipe fills and blocks the child.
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
  service = svc;
  return svc;
}

/** Delayed and unref'd housekeeping. */
export function scheduleKokoroCleanup(): void {
  const t = setTimeout(() => { void removeLeftoverKokoro(app.getPath('userData'), (m) => console.log(m)); }, 20_000);
  (t as { unref?: () => void }).unref?.();
}

/** So the speaking process can't outlive the app. */
export function shutdownTts(): void { service?.shutdown(); service = null; }
