import { isUnsupportedHere } from './ipc-error';
import { closeNeedsYouKey } from '../state/floating-notices';
// A one-line notice from anywhere to the app's one <Toast>, by window event (App subscribes).
export const APP_NOTICE_EVENT = 'youcoded:notice';

export interface AppNoticeDetail {
  message: string;
  /** Toast default is 3s. */
  durationMs?: number;
  /** One button in the toast's action slot. */
  action?: { label: string; onClick: () => void };
  /** Stays until acted on or dismissed. */
  untilClosed?: boolean;
  /** Red dot (a failure). */
  tone?: 'default' | 'error';
  /** With `untilClosed`: what it is about (floating-notices.ts). */
  key?: string;
}

export function announce(message: string, opts: Omit<AppNoticeDetail, 'message'> = {}): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<AppNoticeDetail>(APP_NOTICE_EVENT, { detail: { message, ...opts } }));
}

/** "Couldn't <what>." toast for a failed button with no notice of its own. States only the
*  fact; the real reason goes to the console. */
export function announceFailed(what: string, cause?: unknown): void {
  // "Unsupported here" was already said by the remote shim.
  if (isUnsupportedHere(cause)) { console.warn(`[app] ${what}: not available on this client`); return; }
  console.warn(`[app] couldn't ${what}:`, cause instanceof Error ? cause.message : cause);
  // Failures float for 5s.
  announce(`Couldn't ${what}.`, { durationMs: 5000 });
}

const noteKey = (chatId: string): string => `note:${chatId}`;

/** A refused note: the field goes back to the old words, so the typed ones stay here until saved or dismissed.
 *  One notice per chat, holding the latest words. */
export function announceNoteNotSaved(chatId: string, cause: unknown, again: () => void): void {
  if (isUnsupportedHere(cause)) { announceFailed('save the note', cause); return; }
  console.warn('[app] couldn\'t save the note:', cause instanceof Error ? cause.message : cause);
  announce("Couldn't save the note.", { key: noteKey(chatId), untilClosed: true, action: { label: 'Try again', onClick: again } });
}

/** A later save worked: an older "Try again" must not put its words back over it. */
export function announceNoteSaved(chatId: string): void {
  closeNeedsYouKey(noteKey(chatId));
}
