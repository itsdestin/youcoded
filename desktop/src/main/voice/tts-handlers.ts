// The basic read-aloud voice's host wiring (card 267 task 9): builds the TtsService on first use with Electron's own pieces.
// WHY lazy: nothing about reading aloud should cost anything at startup (performance rule 1); the speaking process starts only on a first Read aloud.
import { app, utilityProcess, webContents } from 'electron';
import * as path from 'path';
import type { TtsEvent } from '../../shared/tts-types';
import { VoiceAssets } from './voice-assets';
import { pickRuntime, unsupportedReason as runtimeReason } from './voice-pin';
import { basicFileSet, packFileSet, packMb, speechDataFileSet } from './tts-pin';
import { BASIC_VOICE_DOWNLOAD_MB } from '../../shared/tts-types';
import { TtsService, type TtsWorkerHandle } from './tts-service';
import { removeLeftoverKokoro } from './kokoro-cleanup';
import type { TtsWorkerOut } from './tts-worker';

const TTS_EVENT_CHANNEL = 'tts:chunk';
// One service: the YouCoded basic voice (KittenTTS). Kokoro, which had its own, was dropped 2026-12-21.
let service: TtsService | null = null;

/** WHY Linux only: a Linux desktop very often has no speech voice installed at all, so a computer that never chose reads with the basic voice there; Windows and macOS always ship one. */
export function basicDefaultsToThisComputer(): boolean { return process.platform === 'linux'; }

/** The sentence for a computer the basic voice cannot run on, or null. The Android backend has no Electron: its voice is the phone's own. */
function unsupported(): string | null {
  if (!process.versions.electron) return 'The basic voice runs on computers. A phone reads with its own voice.';
  if (pickRuntime(process.platform, process.arch)) return null;
  return runtimeReason(process.platform, process.arch)?.replace('Voice typing is', 'Reading aloud with the basic voice is') ?? null;
}

export function getTtsService(): TtsService {
  if (service) return service;
  const userData = app.getPath('userData');
  const assets = new VoiceAssets(userData);
  const svc = new TtsService({
    sizeMb: BASIC_VOICE_DOWNLOAD_MB,
    fileSet: basicFileSet(userData),
    pack: (lang) => {
      // WHY asked of the disk: the English voice already carries the pronunciation data, so a computer that has it downloads only the language itself.
      const hasData = assets.fileSetInstalled(basicFileSet(userData));
      const data = speechDataFileSet(userData);
      return { sets: hasData ? [packFileSet(userData, lang)] : [data, packFileSet(userData, lang)], sizeMb: packMb(lang, !hasData && !assets.fileSetInstalled(data)) };
    },
    assets,
    // WHY the runtime check: the voice runs on the sherpa-onnx runtime voice typing also uses, so a computer with no published runtime cannot run it.
    unsupportedReason: () => unsupported(),
    spawnWorker: (): TtsWorkerHandle => {
      // WHY utilityProcess (as voice typing): Electron's own Node, which the speech add-on was built for, with its lifetime tied to the app's.
      const child = utilityProcess.fork(path.join(__dirname, 'tts-worker.js'), [userData], { serviceName: 'youcoded-read-aloud-basic', stdio: 'pipe' });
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
  service = svc;
  return svc;
}

/** Once the window is up: delete the old Kokoro voice's ~104 MB, if this computer still has it (dropped 2026-12-21). WHY delayed 20 s and unref'd: nobody waits for housekeeping (performance rules 1 and 14); async fs; a failure is logged and ignored. */
export function scheduleKokoroCleanup(): void {
  const t = setTimeout(() => { void removeLeftoverKokoro(app.getPath('userData'), (m) => console.log(m)); }, 20_000);
  (t as { unref?: () => void }).unref?.();
}

/** Quit: let go of the speaking process so it cannot outlive the app. */
export function shutdownTts(): void { service?.shutdown(); service = null; }
