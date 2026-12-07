// Read a past chat first, continue it only by sending (phone layout, built 2026-12-06; youcoded-dev
// docs/active/design/2026-11-04-narrow-screens/phone-menu.json D-3, and Destin on U-6: "i wouldn't want a
// session to actually count as 'resumed' until a user sends a new message in that chat, and i would
// still expect users to manually hit the X on active sessions to 'end' them").
//
// Two small stores, outside React state so the session list (inside the memoised header) can open the
// reader without a prop threaded through App → HeaderBar → SessionStrip:
//   1. which past chat is open to read (PastChatReader draws it, App mounts it);
//   2. the message typed in the reader, waiting for the restarted chat's own message box to send it.
//
// WHY the message box sends it, not this file: InputBar's submit already handles every case a send can
// hit (a Claude Code pop-up still open, a built-in chat not ready, attachments, the queue, the sendId
// that stops a double send). The words wait here until that box exists and is ready, then it submits
// them exactly as if they had been typed there.
import { useSyncExternalStore } from 'react';
import type { PastSession } from '../../shared/types';

export type PastChat = Pick<PastSession, 'sessionId' | 'name' | 'projectSlug' | 'projectPath' | 'provider'>;

let reading: PastChat | null = null;
// Words to put back in the reader's box when a continue did not happen (code review F2, 2026-12-07).
let draft = '';
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// WHY the menu stays open under the reader: Back is then just "close the reader" and the menu is where
// it was, scroll position and search included. Continuing closes both; `continued` counts those so the
// session list (which owns the menu) can close it.
let continued = 0;
export function openPastChat(chat: PastChat, words = ''): void { reading = chat; draft = words; emit(); }
/** The words the reader opens with: empty, or a message whose continue did not happen. */
export function pastChatDraft(): string { return draft; }
export function closePastChat(): void { if (reading) { reading = null; emit(); } }
/** Close the reader because its chat is being continued: the menu under it closes too. */
export function continuePastChat(): void { reading = null; continued += 1; emit(); }
export function usePastChatReading(): PastChat | null {
  return useSyncExternalStore(subscribe, () => reading, () => null);
}
export function usePastChatContinued(): number {
  return useSyncExternalStore(subscribe, () => continued, () => 0);
}

// Conversation id (Claude Code's / the built-in runtime's) → words, until the restart names its tab;
// then tab id → words, until that tab's message box takes them. One entry each: a newer send for the
// same conversation replaces an older one that never got out.
const byConversation = new Map<string, string>();
const byTab = new Map<string, string>();
const tabListeners = new Set<() => void>();

/** The reader's Send: hold the words for the chat about to be restarted. */
export function holdFirstMessage(conversationId: string, text: string): void { byConversation.set(conversationId, text); }

/** The continue did not happen (declined takeover, failed restart, cancelled model picker): give the words
 *  back, so the caller can reopen the reader with them, and nothing stale is sent by a LATER restart of the
 *  same chat (code review F2). */
export function releaseFirstMessage(conversationId: string): string | undefined {
  const text = byConversation.get(conversationId);
  byConversation.delete(conversationId);
  return text;
}

/** The restart named its tab (App.handleResumeSession). Moves any held words onto that tab. */
export function claimFirstMessage(conversationId: string, tabId: string): void {
  const text = byConversation.get(conversationId);
  if (text === undefined) return;
  byConversation.delete(conversationId);
  byTab.set(tabId, text);
  tabListeners.forEach((l) => l());
}

/** The tab's message box, once ready: takes the words (once) to send them. */
export function takeFirstMessage(tabId: string): string | undefined {
  const text = byTab.get(tabId);
  if (text !== undefined) byTab.delete(tabId);
  return text;
}

/** Re-render a message box when words arrive for its tab after it mounted (the restart is async). */
export function useFirstMessagePending(tabId: string): boolean {
  return useSyncExternalStore(
    (l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; },
    () => byTab.has(tabId),
    () => false,
  );
}
