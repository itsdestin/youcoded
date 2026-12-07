// watch-not-sent.ts — "this typed message did not go: the device running the chat dropped" for a chat this device only WATCHES (Destin, watching deck W-6..W-7:
// "Not sent. Desktop went offline." in the band above the message box, the text staying in the box).
//
// WHY a small store here and not a field in the chat reducer: the typed-text path (state/submit-outgoing.ts) learns it from the host's answer
// (`notSent.reason`, shared/claude-control-types.ts) and only the strip above the message box needs to read it. The path calls `noteNotSent` when a send comes
// back unsent and `clearNotSent` when one is delivered; this file draws nothing and decides nothing about the text, which the message box keeps.
import { useSyncExternalStore } from 'react';

const by = new Map<string, string>();
const subs = new Set<() => void>();
const emit = (): void => { for (const cb of [...subs]) cb(); };

/** A typed message to this watched chat was refused or not confirmed; `reason` is the engine's own word (host-offline, connecting, no-answer, update-needed, ...). */
export function noteNotSent(sessionId: string, reason: string): void {
  if (by.get(sessionId) === reason) return;
  by.set(sessionId, reason); emit();
}
/** A later message was delivered (or the person moved on): the note no longer holds. */
export function clearNotSent(sessionId: string): void { if (by.delete(sessionId)) emit(); }

const subscribe = (cb: () => void): (() => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
/** The reason the chat's last typed message was not sent, or undefined. */
export function useNotSent(sessionId: string | null | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => (sessionId ? by.get(sessionId) : undefined));
}
/** For tests: forget everything. */
export function resetNotSent(): void { by.clear(); emit(); }
