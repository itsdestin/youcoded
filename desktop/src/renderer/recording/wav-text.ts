// A recording as text, for the Android app's page only (its socket to the engine carries text). A Blob and
// FileReader avoid building a second one-character-per-byte string copy off the page's memory and thread.
export function wavToText(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart]));
  });
}
