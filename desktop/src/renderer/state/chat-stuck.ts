// chat-stuck.ts — a chat that moved to THIS device and cannot run yet, for the strip above its message box (mesh deck rounds 4 and 5). DATA ONLY.
import { useSyncExternalStore } from 'react';

/** `from` = the device the chat came from, when it can still be sent back there. `engine` = read from the Mesh's record, which also takes it away. */
type Known = { chatId: string; from?: { id: string; name: string }; engine?: true };
export type ChatStuck =
  | ({ kind: 'signed-out' } & Known)
  /** A program that is not installed, or Antigravity not signed in. */
  | ({ kind: 'missing'; missing: import('../../shared/mesh-devices-types').MissingToStart } & Known)
  | { kind: 'downloading'; engine?: true }
  /** A failed start. `detail` = the real words the program gave. */
  | ({ kind: 'failed'; detail?: string } & Known);

const by = new Map<string, ChatStuck>();
const subs = new Set<() => void>();
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
/** `null` = the chat runs (or left): the strip goes. */
export function setChatStuck(sessionId: string, stuck: ChatStuck | null): void {
  if (stuck) by.set(sessionId, stuck); else if (!by.delete(sessionId)) return;
  for (const cb of [...subs]) cb();
}
export function useChatStuck(sessionId: string | null | undefined): ChatStuck | undefined {
  return useSyncExternalStore(subscribe, () => (sessionId ? by.get(sessionId) : undefined));
}
/** Takes away only what the Mesh's record put there. */
export function dropEngineStuck(sessionId: string): void { if (by.get(sessionId)?.engine) setChatStuck(sessionId, null); }
