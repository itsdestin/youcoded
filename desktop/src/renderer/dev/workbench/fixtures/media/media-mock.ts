// The workbench's pretend maker (card #267 task 6): answers media:info / media:read for the two fixture ids the media conversations name, with the
// SAME shapes and error words as main/media/wiring.ts, so the real renderer code runs unmodified against it.
import type { MediaInfoResult, MediaReadResult } from '../../../../../shared/media-types';
import pictureData from './picture-landscape.png?inline';
import attachedData from './attached-photo.png?inline';

/** Made on this computer. */
const MEDIA_ID_HERE = 'm_a1b2c3d4e5f60718';
/** Made on another computer: the record exists, the file does not. */
const MEDIA_ID_ELSEWHERE = 'm_0e1f2a3b4c5d6e7f';
/** The picture an edit card is changing (the file index records it as kind 'reference'; the card shows its thumbnail). */
const MEDIA_ID_EDIT_SOURCE = 'm_5e1f2a3b4c5d6e7f';

export function mockMediaInfo(_sessionId: string, mediaId: string): MediaInfoResult {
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
  if (mediaId === MEDIA_ID_EDIT_SOURCE) {
    const b64 = attachedData.slice(attachedData.indexOf(',') + 1);
    return { ok: true, mime: 'image/png', base64: b64, sizeBytes: Math.floor(b64.length * 0.75) };
  }
  if (mediaId !== MEDIA_ID_HERE) return { ok: false, error: mediaId === MEDIA_ID_ELSEWHERE ? 'not on this computer' : 'no such file' };
  const base64 = pictureData.slice(pictureData.indexOf(',') + 1);
  return { ok: true, mime: 'image/png', base64, sizeBytes: Math.floor(base64.length * 0.75) };
}
