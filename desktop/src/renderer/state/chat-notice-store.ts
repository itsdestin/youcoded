// The one notice a chat may show above its message box. Per chat, so it never follows you into
// another and is still there when you return. A small store, not App state: only the visible
// strip reads it, and the code that raises notices has no prop path.

import { forgetLastChat } from '../android-local-bridge';
import type { SessionChatState } from './chat-types';
import { isTurnBusy } from '../hooks/useStreamingGate';

interface ChatNoticeAction {
  label: string;
  onClick: () => void;
  /** The one filled button, drawn last (rightmost). */
  primary?: boolean;
}

export interface ChatNotice {
  /** So the raiser clears exactly its own notice. */
  key: string;
  text: string;
  /** warn: held back / can't do it now (amber dot). error: something failed (red dot). */
  tone: 'warn' | 'error';
  /**
   *  resolved: only when the raiser says the reason is gone (or you send / Dismiss).
   *  next-action: also on your next typing, send or chat switch.
   */
  leave: 'resolved' | 'next-action';
  /** Buttons after Dismiss, the filled main one last. */
  actions?: ChatNoticeAction[];
  /** Is the reason still true? The strip asks on chat or pop-up changes and removes the notice
   *  when false. A plain function, never a hook. */
  stillTrue?: () => boolean;
  /** Also ask every second while shown: only where nothing announces a pop-up closing (the
   *  Android app's own runtime). */
  recheckEverySecond?: boolean;
}

// The shared "reason is gone" tests.

/** A reply is being written (the Stop button's test). */
export const stillBusy = (getSession: () => SessionChatState | undefined) => (): boolean => {
  const session = getSession();
  return !!session && isTurnBusy(session);
};
/** The chat is not running. */
export const stillNotLive = (isLive: () => boolean) => (): boolean => !isLive();
/** A transfer step has not completed. */
export const stillTransferring = (inProgress: () => boolean) => (): boolean => inProgress();

const notices = new Map<string, ChatNotice>();
const listeners = new Map<string, Set<() => void>>();
const notify = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };

export function getChatNotice(sessionId: string | null | undefined): ChatNotice | undefined {
  return sessionId ? notices.get(sessionId) : undefined;
}

export function subscribeChatNotice(sessionId: string | null | undefined, listener: () => void): () => void {
  if (!sessionId) return () => {};
  let set = listeners.get(sessionId);
  if (!set) { set = new Set(); listeners.set(sessionId, set); }
  set.add(listener);
  return () => { set!.delete(listener); if (set!.size === 0) listeners.delete(sessionId); };
}

/** Closed chats: a late answer must not raise a notice nobody can see. */
const closedChats = new Set<string>();

/** The chat closed: drop its notice and dot, accept nothing more until reopened (a resumed chat
 *  reuses its id). */
export function markChatClosed(sessionId: string): void {
  closedChats.add(sessionId);
  forgetLastChat();
  clearChatNotice(sessionId);
  dropUnseenFailure(sessionId);
}

/** Open chats accept notices again. */
export function markChatsOpen(ids: readonly string[]): void {
  for (const id of ids) closedChats.delete(id);
}

/** Replaces whatever that chat showed. */
export function showChatNotice(sessionId: string, notice: ChatNotice): void {
  if (!sessionId || closedChats.has(sessionId)) return;
  const previous = notices.get(sessionId);
  notices.set(sessionId, notice);
  // The dot points at a RED notice: a warning replacing an error drops it.
  if (previous?.tone === 'error' && notice.tone !== 'error') dropUnseenFailure(sessionId);
  // A failure in a chat nobody is looking at gets a dot in the list.
  if (notice.tone === 'error' && !isViewed(sessionId)) addUnseenFailure(sessionId);
  notify(sessionId);
}

/** With `key`, only if it is still that notice. */
export function clearChatNotice(sessionId: string, key?: string): void {
  const current = notices.get(sessionId);
  if (!current || (key && current.key !== key)) return;
  notices.delete(sessionId);
  dropUnseenFailure(sessionId);
  notify(sessionId);
}

/** Removes the notice if its reason no longer holds; true if it did. */
export function recheckChatNotice(sessionId: string): boolean {
  const notice = notices.get(sessionId);
  if (!notice?.stillTrue || notice.stillTrue()) return false;
  clearChatNotice(sessionId, notice.key);
  return true;
}

/** Typing, sending or switching away. */
export function chatNoticeUserActed(sessionId: string): void {
  if (notices.get(sessionId)?.leave === 'next-action') clearChatNotice(sessionId);
}

// ---- The amber dot for a failure in a chat you are not looking at ----
// One App subscription reads the whole set, replaced only on change, so no chat's streaming
// reaches the list. Per window.

let unseenFailures: ReadonlySet<string> = new Set();
const unseenListeners = new Set<() => void>();
const setUnseen = (next: ReadonlySet<string>) => { unseenFailures = next; for (const l of unseenListeners) l(); };
function addUnseenFailure(id: string): void {
  if (unseenFailures.has(id)) return;
  setUnseen(new Set([...unseenFailures, id]));
}
/** A message of this chat was not sent. Its own bubble says so; a chat nobody is looking at also gets the dot. */
export function noteSendFailed(id: string): void { if (!closedChats.has(id) && !isViewed(id)) addUnseenFailure(id); }
function dropUnseenFailure(id: string): void {
  if (!unseenFailures.has(id)) return;
  const next = new Set(unseenFailures);
  next.delete(id);
  setUnseen(next);
}

/** The chat each window is looking at (null: none, or terminal view). */
const viewers = new Map<string, string | null>();
const isViewed = (id: string): boolean => { for (const seen of viewers.values()) if (seen === id) return true; return false; };

/** Which chat's messages are on screen: chat view, with no full-screen panel over it (the strip
 *  is hidden behind one). */
export function noticeViewerFor(o: { viewMode: string; sessionId: string | null | undefined; covered: boolean }): string | null {
  return o.viewMode === 'chat' && !o.covered ? (o.sessionId ?? null) : null;
}

/** Opening a chat also clears its dot. */
export function setNoticeViewer(windowKey: string, sessionId: string | null): void {
  viewers.set(windowKey, sessionId);
  if (sessionId) dropUnseenFailure(sessionId);
}

/** The chat was looked at. */
export function markFailureSeen(sessionId: string): void { dropUnseenFailure(sessionId); }

export function getUnseenFailureIds(): ReadonlySet<string> { return unseenFailures; }
export function subscribeUnseenFailures(listener: () => void): () => void {
  unseenListeners.add(listener);
  return () => { unseenListeners.delete(listener); };
}
