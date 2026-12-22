// What a person can do with a made file (card #267, design §8 "Picture menu"): Copy image, Save image as, Open file, View in folder.
// WHY by media id and never by path: main resolves the path from its own file index (media:*), so a screen, a transcript or a phone can never
// make main open an arbitrary file.
// WHY Open, View in folder and the save dialog are for the device that owns the files (Destin: paired phones are allowed, but these act on the COMPUTER's files): on a
// paired phone or remote browser they are not offered at all, so there is no dead button; Save image as there downloads the bytes the page already has.
import { getCapabilities } from '../../platform';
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

// WHY Open is wider than View in folder (card 267 task 11): the Android app opens a made file in the phone's own viewer, but Android's Files app cannot see
// the app's private folder, so there is no honest "View in folder" there. A paired phone or remote browser has neither: the files are on the computer.
export const canOpenMedia = (): boolean => (onComputer() || !!getCapabilities().mediaOwner) && typeof bridge().openFile === 'function';
export const canRevealMedia = (): boolean => onComputer() && typeof bridge().revealFile === 'function';
export const canClearUnconfirmed = (): boolean => typeof bridge().clearUnconfirmed === 'function';
export const canCopyMadePicture = (): boolean => canCopyImageHere();

export async function openMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().openFile?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own "could not open" notice when this returns false
}
export async function revealMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().revealFile?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own notice when this returns false
}
export function copyMadePicture(src: string): Promise<boolean> { return copyImageFromPage(src); }

/** Save a copy where the person chooses. On the computer ONLY through main's save dialog (R9: never a silent download into the Downloads folder);
 *  on a phone, the browser's download of the bytes already here. Cancelling the dialog is not a failure. */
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
/** Stop on a video being made: the app stops watching it and the charge becomes "may have been charged". Allowed on a phone too (it only changes what the app does). */
export async function stopVideo(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().stopVideo?.(sessionId, mediaId).catch(() => null))?.ok; // benign: the caller shows the person its own notice when this returns false
}
