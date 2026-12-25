// What a person can do with a made file: Copy image, Save image as, Open file, View in folder.
// By media id, never by path: main resolves it from its own index, so no screen or transcript can open an
// arbitrary file. Open, View in folder and the save dialog act on the COMPUTER's files, so a paired phone or
// browser is not offered them; a browser's Save downloads the bytes the page already has. The phone app has no Save.
import { getCapabilities, isAndroid } from '../../platform';
import { canCopyImageHere, copyImageFromPage } from '../context-menu/clipboard';

interface FileActionsBridge {
  openFile?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean }>;
  revealFile?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean }>;
  saveAs?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean; canceled?: boolean }>;
  clearUnconfirmed?: (sessionId: string, chargeId: string) => Promise<{ ok: boolean }>;
  stopVideo?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean }>;
}
const bridge = (): FileActionsBridge => ((window as any).claude?.media ?? {}) as FileActionsBridge;
/** True on the computer's own windows (the only place the OS can open a file or show a folder). */
const onComputer = (): boolean => !!getCapabilities().openInOs;

// Open is wider than View in folder: the Android app opens a made file in the phone's viewer, but Android's
// Files app cannot see the app's private folder.
export const canOpenMedia = (): boolean => (onComputer() || !!getCapabilities().mediaOwner) && typeof bridge().openFile === 'function';
export const canRevealMedia = (): boolean => onComputer() && typeof bridge().revealFile === 'function';
export const canClearUnconfirmed = (): boolean => typeof bridge().clearUnconfirmed === 'function';
export const canCopyMadePicture = (): boolean => canCopyImageHere();
// The phone app's WebView (Android, and iPhone: isAndroid() is true for both) ignores a page-made download, so a Save
// there would do nothing (WebViewUrlRouter.onDownloadRequested).
export const canSaveMadeCopy = (): boolean => onComputer() || !isAndroid();

export async function openMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().openFile?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own "could not open" notice when this returns false
}
export async function revealMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().revealFile?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own notice when this returns false
}
export function copyMadePicture(src: string): Promise<boolean> { return copyImageFromPage(src); }

/** Save a copy where the person chooses: on the computer only through main's save dialog (never a silent
 *  download), in a browser the browser's download. Cancelling is not a failure. */
export async function saveMadePicture(sessionId: string, mediaId: string, src: string, name: string): Promise<boolean> {
  if (onComputer()) {
    const save = bridge().saveAs;
    if (typeof save !== 'function') return false;
    const r = await save(sessionId, mediaId).catch(() => null); // benign: a null answer is handled just below
    return !!r && (r.ok || !!(r as { canceled?: boolean }).canceled);
  }
  try {
    const a = document.createElement('a');
    a.href = src; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    return true;
  } catch { return false; }
}
/** 'gone' = main says there is no such charge: it was already cleared (another window, or the phone), which is what the person wanted. */
export async function clearUnconfirmedCharge(sessionId: string, chargeId: string): Promise<'cleared' | 'gone' | 'failed'> {
  const r = await bridge().clearUnconfirmed?.(sessionId, chargeId).catch(() => null) as { ok?: boolean; error?: string } | null | undefined; // benign: a null answer is handled just below
  if (r?.ok) return 'cleared';
  return r?.error === 'no such charge' ? 'gone' : 'failed';
}
/** Stop on a video being made: the app stops watching and the charge becomes "may have been charged". */
export async function stopVideo(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().stopVideo?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own notice when this returns false
}
