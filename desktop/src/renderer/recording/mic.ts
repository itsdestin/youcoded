// The microphone for a recording (card 267 task 10). Three places it can run:
//   - a computer, or the Android app: voice-capture.ts, the same path voice typing uses (the Android app first asks its host for the microphone permission,
//     exactly as voice typing's start does, then the page's own getUserMedia opens it);
//   - the UI Workbench: a fake that sends a made-up quiet tone. WHY: a design review must never open a real microphone, and a headless screenshot rig has none.
import { isWorkbenchDocument } from '../workbench-mode';
import { hasAndroidHost, invokeAndroidHost } from '../android-local-bridge';
import { open as openCapture, type CaptureHandle, type ChunkHandler, type LostHandler } from '../voice-capture';

export type OpenMic = (onChunk: ChunkHandler, onLost?: LostHandler) => Promise<CaptureHandle>;

function fakeMic(onChunk: ChunkHandler): CaptureHandle {
  let n = 0;
  const id = setInterval(() => {
    const a = new Int16Array(1600);
    const loud = 0.25 + 0.2 * Math.sin(n / 3);
    for (let i = 0; i < a.length; i++) a[i] = Math.round(Math.sin((n * 1600 + i) / 14) * 9000 * loud);
    n++;
    onChunk(a.buffer, loud * 0.3);
  }, 100);
  const close = () => clearInterval(id);
  return { close, finish: async () => close() };
}

export const openRecordingMic: OpenMic = async (onChunk, onLost) => {
  if (isWorkbenchDocument()) return fakeMic(onChunk);
  if (hasAndroidHost()) {
    // WHY here and not in voice-capture: only a recording needs the page's own microphone on a phone (voice typing there uses Android's recogniser).
    const answer = await invokeAndroidHost('recording:ensure-mic').catch(() => null) as { granted?: boolean } | null; // benign: no answer is treated as permission not granted just below
    if (!answer?.granted) throw Object.assign(new Error('Microphone permission was not given.'), { name: 'NotAllowedError' });
  }
  return openCapture(onChunk, onLost);
};
