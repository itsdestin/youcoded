// What a person can do with a made file (card #267, design §8 "Picture menu"): Copy image, Save image as, Open file, View in folder.
// WHY by media id and never by path: main resolves the path from its own file index (media:*), so a screen, a transcript or a phone can never
// make main open an arbitrary file.
// WHY the three optional bridge calls: window.claude.media today carries answer / info / read. Opening a file and showing it in its folder need the
// path, which only main knows, so they wait for main to add `openFile` / `revealFile` (and `saveAs` for the computer's save dialog); until then the
// menu and the box simply do not offer them, rather than offering a button that does nothing. Copy works now (the bytes are already here).
import { canCopyImageHere, copyImageFromPage } from '../context-menu/clipboard';

interface FileActionsBridge {
  openFile?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean }>;
  revealFile?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean }>;
  saveAs?: (sessionId: string, mediaId: string) => Promise<{ ok: boolean; canceled?: boolean }>;
  clearUnconfirmed?: (sessionId: string, chargeId: string) => Promise<{ ok: boolean }>;
}
const bridge = (): FileActionsBridge => ((window as any).claude?.media ?? {}) as FileActionsBridge;

export const canOpenMedia = (): boolean => typeof bridge().openFile === 'function';
export const canRevealMedia = (): boolean => typeof bridge().revealFile === 'function';
export const canClearUnconfirmed = (): boolean => typeof bridge().clearUnconfirmed === 'function';
export const canCopyMadePicture = (): boolean => canCopyImageHere();

export async function openMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().openFile?.(sessionId, mediaId).catch(() => null))?.ok;
}
export async function revealMedia(sessionId: string, mediaId: string): Promise<boolean> {
  return !!(await bridge().revealFile?.(sessionId, mediaId).catch(() => null))?.ok;
}
export function copyMadePicture(src: string): Promise<boolean> { return copyImageFromPage(src); }

/** Save a copy where the person chooses. The computer's own save dialog when main offers it; otherwise the browser's download of the bytes already here. */
export async function saveMadePicture(sessionId: string, mediaId: string, src: string, name: string): Promise<boolean> {
  const b = bridge();
  if (typeof b.saveAs === 'function') {
    const r = await b.saveAs(sessionId, mediaId).catch(() => null);
    return !!r && (r.ok || !!r.canceled);
  }
  try {
    const a = document.createElement('a');
    a.href = src; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    return true;
  } catch { return false; }
}
export async function clearUnconfirmedCharge(sessionId: string, chargeId: string): Promise<boolean> {
  return !!(await bridge().clearUnconfirmed?.(sessionId, chargeId).catch(() => null))?.ok;
}
