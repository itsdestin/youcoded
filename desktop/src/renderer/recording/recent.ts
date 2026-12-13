// The last few recordings this window made, kept as their bytes (card 267 task 10).
// WHY: the bubble that shows a just-sent recording plays it from these instead of asking the computer to read it back, so it works even for a chat with no
// project folder (where the read-back would be refused) and is instant. Anything older, or from before a restart, is read from the file.
const MAX = 4;
const kept = new Map<string, Uint8Array>();
export function rememberRecording(path: string, wav: Uint8Array): void {
  kept.delete(path); kept.set(path, wav);
  while (kept.size > MAX) kept.delete(kept.keys().next().value as string);
}
export function recentRecording(path: string): Uint8Array | undefined { return kept.get(path); }
