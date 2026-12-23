// The id each sent chat message carries, and what the computer's answer means on screen.
import type { SendOutcome } from '../../shared/send-outcome-types';

let counter = 0;
/** Short, URL-safe, unique across devices and reloads (rule: shared/send-outcome-types.ts). */
export function newSendId(): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function'
    ? Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')
    : Math.random().toString(16).slice(2, 14).padEnd(12, '0');
  return `s${Date.now().toString(36)}-${rand}-${(++counter).toString(36)}`;
}

/** A message kept on screen that is not a send of this screen's (a dismissed one): the computer's record has never
 *  heard of the id, so asking would claim "didn't send" about something that may have. */
export const KEPT_ID_PREFIX = 'kept-';

/** `received` shows nothing. */
export function noteFor(outcome: SendOutcome): 'unsure' | 'not-sent' | null {
  return outcome === 'received' ? null : outcome === 'not-received' ? 'not-sent' : 'unsure';
}
