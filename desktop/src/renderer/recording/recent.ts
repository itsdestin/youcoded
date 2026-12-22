// The last few recordings this window made, kept as their bytes (card 267 task 10).
// WHY: the bubble that shows a just-sent recording plays it from these instead of asking the computer to read it back, so it works even for a chat with no
// project folder (where the read-back would be refused) and is instant. Anything older, or from before a restart, is read from the file.
// WHY so few and so small (review 2026-12-13): ten minutes of sound is 19 MB, and a long recording is read back from its file instead of being held for the life of the window.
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
