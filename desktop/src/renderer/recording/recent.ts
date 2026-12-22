// The last few recordings this window made, kept as bytes, so a just-sent bubble plays them instantly without a
// read-back (which a chat with no project folder would refuse). So few and small because ten minutes of sound is
// 19 MB; anything older is read from the file.
const MAX = 2;
const MAX_BYTES = 2 * 1024 * 1024;
const kept = new Map<string, Uint8Array>();
export function rememberRecording(path: string, wav: Uint8Array): void {
  kept.delete(path);
  if (wav.byteLength > MAX_BYTES) return;
  kept.set(path, wav);
  while (kept.size > MAX) kept.delete(kept.keys().next().value as string);
}
export function recentRecording(path: string): Uint8Array | undefined { return kept.get(path); }
