// Clipboard helpers. The remote browser is served over plain http, where navigator.clipboard is
// unavailable, so writes fall back to execCommand('copy').

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the execCommand path (insecure origin / denied permission)
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    // Keep it out of view and out of the layout while still selectable.
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    ta.setAttribute('readonly', '');
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// Null when unavailable (insecure origin, denied): the caller no-ops.
export async function readText(): Promise<string | null> {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {
    // insecure origin or permission denied
  }
  return null;
}

// Copy a picture from the page, for a phone or remote browser (the computer's windows use
// shell.pictureAction). A cross-origin picture can't be read (no CORS), so this can fail.
// The clipboard only takes PNG.
export function canCopyImageHere(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.clipboard?.write;
}

export async function copyImageFromPage(src: string): Promise<boolean> {
  try {
    if (!canCopyImageHere()) return false;
    const res = await fetch(src);
    if (!res.ok) return false;
    let blob = await res.blob();
    if (blob.type !== 'image/png') {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width; canvas.height = bmp.height;
      canvas.getContext('2d')?.drawImage(bmp, 0, 0);
      blob = await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('no png'))), 'image/png'));
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  } catch {
    return false;
  }
}
