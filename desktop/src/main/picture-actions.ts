// "Copy image" / "Save image as…" for a chat picture. Main fetches the bytes because the window cannot read
// another origin's pixels. The address is untrusted chat content: fetch only through net-guard (http/https,
// public hosts), cap while streaming, accept only real picture bytes, and never accept file: addresses.
import fs from 'fs';
import path from 'path';
import { clipboard, ClipboardItem, dialog, nativeImage, type BrowserWindow } from 'electron';
import { imageToPng } from './png-encode';
import { guardedFetch, readBytesCapped } from './harness/tools/net-guard';

const MAX_PICTURE_BYTES = 50 * 1024 * 1024;
/** For the whole fetch, redirects and body included. */
const PICTURE_TIMEOUT_MS = 30_000;

export interface PictureResult { ok: boolean; canceled?: boolean; reason?: string }

/** Judged from the FIRST BYTES, never the name or declared type. SVG is left out on purpose (it can script). */
export function sniffPictureType(b: Uint8Array): { type: string; ext: string } | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { type: 'image/png', ext: '.png' };
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return { type: 'image/jpeg', ext: '.jpg' };
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return { type: 'image/gif', ext: '.gif' };
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { type: 'image/webp', ext: '.webp' };
  if (b.length >= 2 && at(0, 0x42, 0x4d)) return { type: 'image/bmp', ext: '.bmp' };
  if (b.length >= 12 && at(4, 0x66, 0x74, 0x79, 0x70) && at(8, 0x61, 0x76, 0x69, 0x66)) return { type: 'image/avif', ext: '.avif' };
  return null;
}

/** A safe name from the address with NO ending: the ending comes from the picture's bytes. */
function stemFromAddress(url: URL): string {
  let name = '';
  try { name = decodeURIComponent(path.posix.basename(url.pathname)); } catch { name = path.posix.basename(url.pathname); }
  name = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9 _-]/g, '_').replace(/^[._ ]+/, '').slice(0, 80);
  // Windows cannot save these device names, even with an ending.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `picture-${name}`;
  return name || 'picture';
}

async function loadPicture(src: string, timeoutMs: number): Promise<{ bytes: Buffer; stem: string; kind: { type: string; ext: string } } | PictureResult> {
  let url: URL;
  try { url = new URL(src); } catch { return { ok: false, reason: 'bad-address' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'unsupported-address' };
  const { res } = await guardedFetch(url.toString(), {
    signal: new AbortController().signal,
    timeoutMs,
    headers: { accept: 'image/*' },
  });
  // Cancel on every early return: an unread body holds its connection until the timeout.
  const drop = async () => { await res.body?.cancel().catch(() => {}); };
  if (!res.ok) { await drop(); return { ok: false, reason: 'fetch-failed' }; }
  const declaredType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!declaredType.startsWith('image/')) { await drop(); return { ok: false, reason: 'not-a-picture' }; }
  const declaredLength = Number(res.headers.get('content-length') ?? 0);
  if (declaredLength > MAX_PICTURE_BYTES) { await drop(); return { ok: false, reason: 'too-large' }; }
  // Capped as it arrives: the declared length may be missing or wrong.
  const { bytes, truncated } = await readBytesCapped(res, MAX_PICTURE_BYTES);
  if (truncated) return { ok: false, reason: 'too-large' };
  const kind = sniffPictureType(bytes);
  if (!kind) return { ok: false, reason: 'not-a-picture' };
  return { bytes, stem: stemFromAddress(url), kind };
}

export async function runPictureAction(action: unknown, src: unknown, window: BrowserWindow | null, timeoutMs = PICTURE_TIMEOUT_MS): Promise<PictureResult> {
  if ((action !== 'copy' && action !== 'save') || typeof src !== 'string' || src.length === 0 || src.length > 4096) return { ok: false, reason: 'bad-request' };
  try {
    const pic = await loadPicture(src, timeoutMs);
    if (!('bytes' in pic)) return pic;
    if (action === 'copy') {
      const img = nativeImage.createFromBuffer(pic.bytes);
      if (img.isEmpty()) return { ok: false, reason: 'not-a-picture' };
      // Not toPNG(), which blocks. Only a picture we drew ourselves goes onto the clipboard.
      const png = await imageToPng(img);
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
      return { ok: true };
    }
    // Save keeps the picture's own bytes.
    const opts = { defaultPath: `${pic.stem}${pic.kind.ext}` };
    const chosen = window ? await dialog.showSaveDialog(window, opts) : await dialog.showSaveDialog(opts);
    if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
    await fs.promises.writeFile(chosen.filePath, pic.bytes);
    return { ok: true };
  } catch {
    // No cause is guessed: the renderer says only that it could not.
    return { ok: false, reason: 'failed' };
  }
}
