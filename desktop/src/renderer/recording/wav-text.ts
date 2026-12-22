// A recording as text, for the Android app's own page only: its socket to the engine carries text, not bytes (computer windows hand the bytes over as they are).
// WHY a Blob and a FileReader (review 2026-12-13): building the whole recording as a one-character-per-byte string first was a second 19 MB copy for a ten-minute
// recording; the reader encodes it outside the page's own memory and off its thread.
export function wavToText(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart]));
  });
}
