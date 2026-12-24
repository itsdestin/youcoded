// Which chats on this screen are waiting for the computer to shrink a sent picture: it can take tens of seconds,
// with nothing else to show for it.
import { useSyncExternalStore } from 'react';

/** A small picture is answered well inside this, so the words never flash. */
const SHOW_AFTER_MS = 700;

const waiting = new Set<string>();
const subs = new Set<() => void>();
const emit = () => { for (const cb of [...subs]) cb(); };
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };

/** Call when a picture send leaves; call the result when it is answered. */
export function notePreparingPicture(sessionId: string): () => void {
  const timer = setTimeout(() => { waiting.add(sessionId); emit(); }, SHOW_AFTER_MS);
  return () => { clearTimeout(timer); if (waiting.delete(sessionId)) emit(); };
}

export function usePreparingPicture(sessionId: string): boolean {
  return useSyncExternalStore(subscribe, () => waiting.has(sessionId), () => false);
}
