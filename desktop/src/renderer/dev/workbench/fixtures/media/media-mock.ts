// The workbench's pretend maker (card #267 task 6): answers media:info / media:read for the two fixture ids the media conversations name, with the
// SAME shapes and error words as main/media/wiring.ts, so the real renderer code runs unmodified against it.
import type { MediaInfoResult, MediaReadResult } from '../../../../../shared/media-types';
import pictureData from './picture-landscape.png?inline';
import attachedData from './attached-photo.png?inline';
import clipData from './video-clip.mp4?inline';
import soundData from './sound-clip.wav?inline';
import { rememberRecording } from '../../../../recording/recent';

/** Made on this computer. */
const MEDIA_ID_HERE = 'm_a1b2c3d4e5f60718';
/** Made on another computer: the record exists, the file does not. */
const MEDIA_ID_ELSEWHERE = 'm_0e1f2a3b4c5d6e7f';
/** The picture an edit card is changing (the file index records it as kind 'reference'; the card shows its thumbnail). */
const MEDIA_ID_EDIT_SOURCE = 'm_5e1f2a3b4c5d6e7f';

/** Card #267 task 7: the four video conversations. Making has its progress from the seeded `media-jobs` fact (seed-chat.ts); the rest come from the file index. */
export const VIDEO_IDS = { done: 'm_c1000000000000d1', making: 'm_c2000000000000a2', failed: 'm_c3000000000000f3', unconfirmed: 'm_c4000000000000e4' } as const;
/** Card #267 task 8: the sound conversations. `here` plays (31 s); `about` has a price that rests on a guess; `elsewhere` was made on another computer; `large` is too big to bring to a phone. */
const SOUND_IDS = { here: 'm_d1000000000000a1', about: 'm_d2000000000000a2', elsewhere: 'm_d3000000000000a3', large: 'm_d4000000000000a4' } as const;
const soundInfo = (mediaId: string): MediaInfoResult | null => {
  const base = { kind: 'sound', name: 'Rain on a tin roof', maker: 'Google Gemini voice', costUsd: 0.04, costComputed: true, madeAt: '2026-12-13T12:00:00.000Z', mime: 'audio/wav', durationSec: 31, onThisComputer: true, sizeBytes: 124_044 };
  switch (mediaId) {
    case SOUND_IDS.here: return { ok: true, info: { mediaId, ...base } };
    case SOUND_IDS.about: return { ok: true, info: { mediaId, ...base, maker: 'OpenAI GPT-4o mini voice', costUsd: 0.04, costComputed: false, costApproximate: true } };
    case SOUND_IDS.elsewhere: return { ok: true, info: { mediaId, ...base, onThisComputer: false } };
    case SOUND_IDS.large: return { ok: true, info: { mediaId, ...base, sizeBytes: 14_000_000 } };
    default: return null;
  }
};

/** `?soundDemo=playing` (workbench only): a stand-in player that is frozen 12 s into the sound as soon as Play is pressed, so the playing state can be photographed. */
function installSoundDemo(): void {
  if (typeof location === 'undefined' || new URLSearchParams(location.search).get('soundDemo') !== 'playing' || (window as any).__soundDemo) return;
  (window as any).__soundDemo = true;
  class DemoAudio {
    currentTime = 12; duration = 31; paused = true; private on: Record<string, Array<() => void>> = {};
    constructor(public src: string) {}
    addEventListener(t: string, f: () => void) { (this.on[t] ??= []).push(f); }
    removeEventListener() {}
    async play() { this.paused = false; for (const t of ['play', 'timeupdate']) this.on[t]?.forEach((f) => f()); }
    pause() { this.paused = true; this.on.pause?.forEach((f) => f()); }
    removeAttribute() {} load() {}
  }
  (window as any).Audio = DemoAudio;
}

const videoInfo = (mediaId: string): MediaInfoResult | null => {
  switch (mediaId) {
    case VIDEO_IDS.done: return { ok: true, info: { mediaId, kind: 'video', name: 'ocean-loop.mp4', maker: 'Google Veo 3.1 Lite', costUsd: 0.8, costComputed: false, madeAt: '2026-12-13T12:00:00.000Z', mime: 'video/mp4', durationSec: 8, onThisComputer: true, sizeBytes: 2650 } };
    case VIDEO_IDS.making: return { ok: true, info: { mediaId, kind: 'video', name: '', jobState: 'making', onThisComputer: false } };
    case VIDEO_IDS.failed: return { ok: true, info: { mediaId, kind: 'video', name: 'ocean-loop.mp4', jobState: 'failed', jobReason: 'failed', jobDetail: 'The request was blocked by the service’s safety filter.', chargeId: 'ch_0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9', service: 'openrouter', onThisComputer: false } };
    case VIDEO_IDS.unconfirmed: return { ok: true, info: { mediaId, kind: 'video', name: 'ocean-loop.mp4', jobState: 'unconfirmed', jobReason: 'timed-out', chargeId: 'ch_1a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9', service: 'openrouter', onThisComputer: false } };
    default: return null;
  }
};

export function mockMediaInfo(_sessionId: string, mediaId: string): MediaInfoResult {
  const v = videoInfo(mediaId) ?? soundInfo(mediaId); if (v) return v;
  if (mediaId === MEDIA_ID_HERE) {
    return { ok: true, info: { mediaId, kind: 'picture', name: 'valley-sunset.png', maker: 'Google Nano Banana 2.1', costUsd: 0.03, costComputed: false, madeAt: '2026-12-13T12:00:00.000Z', width: 1024, height: 640, mime: 'image/png', onThisComputer: true, sizeBytes: 812_000 } };
  }
  if (mediaId === MEDIA_ID_EDIT_SOURCE) {
    return { ok: true, info: { mediaId, kind: 'reference', name: 'cabin.png', madeAt: '2026-12-13T12:00:00.000Z', mime: 'image/png', onThisComputer: true } };
  }
  if (mediaId === MEDIA_ID_ELSEWHERE) {
    return { ok: true, info: { mediaId, kind: 'picture', name: 'old-sunset.png', maker: 'Google Nano Banana 2.1', costUsd: 0.03, madeAt: '2026-12-01T09:00:00.000Z', width: 1024, height: 640, mime: 'image/png', onThisComputer: false } };
  }
  return { ok: false, error: 'no such file' };
}

export function mockMediaRead(_sessionId: string, mediaId: string): MediaReadResult {
  if (mediaId === SOUND_IDS.here || mediaId === SOUND_IDS.about) {
    installSoundDemo();
    const b64 = soundData.slice(soundData.indexOf(',') + 1);
    return { ok: true, mime: 'audio/wav', base64: b64, sizeBytes: Math.floor(b64.length * 0.75) };
  }
  if (mediaId === SOUND_IDS.large) return { ok: false, error: 'too large to send here' };
  if (mediaId === SOUND_IDS.elsewhere) return { ok: false, error: 'not on this computer' };
  if (mediaId === VIDEO_IDS.done) {
    const b64 = clipData.slice(clipData.indexOf(',') + 1);
    return { ok: true, mime: 'video/mp4', base64: b64, sizeBytes: Math.floor(b64.length * 0.75) };
  }
  if (mediaId === MEDIA_ID_EDIT_SOURCE) {
    const b64 = attachedData.slice(attachedData.indexOf(',') + 1);
    return { ok: true, mime: 'image/png', base64: b64, sizeBytes: Math.floor(b64.length * 0.75) };
  }
  if (mediaId !== MEDIA_ID_HERE) return { ok: false, error: mediaId === MEDIA_ID_ELSEWHERE ? 'not on this computer' : 'no such file' };
  const base64 = pictureData.slice(pictureData.indexOf(',') + 1);
  return { ok: true, mime: 'image/png', base64, sizeBytes: Math.floor(base64.length * 0.75) };
}

/** Card #267 task 10 (workbench only): the sent-recording screens play the stand-in clip, as the bytes this window "just recorded" (recording/recent.ts). */
if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('seed') === 'bubbles-recording-sent') {
  rememberRecording('/home/you/project/Recordings/Recording 2026-12-13 14.05.09.wav', Uint8Array.from(atob(soundData.slice(soundData.indexOf(',') + 1)), (c) => c.charCodeAt(0)));
}
