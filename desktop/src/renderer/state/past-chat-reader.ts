// A past chat opened on the phone, continued only by sending (phone layout; youcoded-dev
// docs/archive/design/2026-11-04-narrow-screens/phone-menu.json D-3, and Destin on U-6: "i wouldn't want a
// session to actually count as 'resumed' until a user sends a new message in that chat").
//
// WHY a tab on the real chat screen (Destin, 2026-12-07, replacing the separate reader page: "the resume
// preview is bad and does not feel like a real chat. the transition from resumable to active should feel
// pretty much seamless"): App opens the past chat as a tab of its own, `past:<conversation id>`, drawn by
// the same ChatView, header, message box and status bar as any chat, but kept out of the session lists. The
// first Send draws its bubble at once and restarts the chat behind it; the new session takes over that
// tab's timeline in place (SESSION_STATE_MOVE), and the bubble's send id is reused by the real send, so the
// bubble is never drawn twice.
//
// Two small stores, outside React state so the session list (inside the memoised header) can ask for a past
// chat without a prop threaded through App → HeaderBar → SessionStrip:
//   1. which past chat was asked for (App turns it into the tab);
//   2. the first message, waiting for the restarted chat's own message box to send it.
import { useSyncExternalStore } from 'react';
import type { PastSession } from '../../shared/types';

// lastUsedModel: the status bar shows it before the chat is continued (Destin, 2026-12-07: "model unknown" should
// "be pre-filled with hte known last model").
export type PastChat = Pick<PastSession, 'sessionId' | 'name' | 'projectSlug' | 'projectPath' | 'provider' | 'lastUsedModel'>;

const PAST_PREFIX = 'past:';
/** The renderer-only tab a past chat is read in. */
export const pastTabId = (conversationId: string) => `${PAST_PREFIX}${conversationId}`;
export const isPastTabId = (id: string | null | undefined): boolean => !!id && id.startsWith(PAST_PREFIX);

let asked: PastChat | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// Counts openings, so the session list (which owns the phone menu) closes the menu: the tab opens under it.
let opened = 0;
/** The menu's "previous chats" row was tapped. */
/** keepMenu: the app opened it by itself (the phone's open-on-last-chat), so the menu is left as it is. */
export function openPastChat(chat: PastChat, opts?: { keepMenu?: boolean }): void { asked = chat; if (!opts?.keepMenu) opened += 1; emit(); }
/** App has opened (or dropped) the tab for the chat asked for. */
export function clearPastChatRequest(): void { if (asked) { asked = null; emit(); } }
export function usePastChatRequest(): PastChat | null {
  return useSyncExternalStore(subscribe, () => asked, () => null);
}
export function usePastChatContinued(): number {
  return useSyncExternalStore(subscribe, () => opened, () => 0);
}

/** The first message: its words, attached files, and the id of the bubble already drawn for it. */
export interface HeldMessage { words: string; paths: string[]; sendId: string }

// Conversation id → message, until the restart names its tab; then tab id → message, until that tab's box
// sends it. One entry each: a newer send for the same conversation replaces an older one that never got out.
const byConversation = new Map<string, HeldMessage>();
const byTab = new Map<string, HeldMessage>();
const tabListeners = new Set<() => void>();

/** The past tab's Send: hold the message for the chat about to be restarted. */
export function holdFirstMessage(conversationId: string, message: HeldMessage): void { byConversation.set(conversationId, message); }

/** The continue did not happen (declined takeover, failed restart, cancelled model picker): give the message
 *  back, so the caller can put it back in the box, and nothing stale is sent by a LATER restart (code review F2). */
export function releaseFirstMessage(conversationId: string): HeldMessage | undefined {
  const m = byConversation.get(conversationId);
  byConversation.delete(conversationId);
  return m;
}

/** The restart named its tab (App.handleResumeSession). Moves any held message onto that tab. */
export function claimFirstMessage(conversationId: string, tabId: string): void {
  const m = byConversation.get(conversationId);
  if (m === undefined) return;
  byConversation.delete(conversationId);
  byTab.set(tabId, m);
  tabListeners.forEach((l) => l());
}

/** The tab's message box, once ready: takes the message (once) to send it. */
export function takeFirstMessage(tabId: string): HeldMessage | undefined {
  const m = byTab.get(tabId);
  if (m !== undefined) byTab.delete(tabId);
  return m;
}

/** Re-render a message box when a message arrives for its tab after it mounted (the restart is async). */
export function useFirstMessagePending(tabId: string): boolean {
  return useSyncExternalStore(
    (l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; },
    () => byTab.has(tabId),
    () => false,
  );
}

/** A model picked on an inactive chat's chip (the shape ModelPicker hands back). */
export type PastModelPick = { runtime: 'claude'; alias: string } | { runtime: 'native'; providerId: string; modelId: string };

/**
 * The model an inactive chat is continued on. WHY (Destin, 2026-12-11: "i dont like that it asks me for a model when
 * i try to send a message/resume a session. the model should already be selected, as i can see the right model in
 * the chip"): the pick made on the chip wins; with none, the chat's own last model. `ask` is true only for a chat on
 * YouCoded's own engine whose model is not set up on this device (`resolved` null): then, and only then, the app
 * still asks. A pick for the other engine is ignored: a chat cannot move between Claude Code and the built-in engine.
 */
export function pastResumeModel(
  provider: string | undefined, pick: PastModelPick | null, resolved: { providerId: string; modelId: string } | null,
): { resumeModel?: string; binding?: { providerId: string; modelId: string }; ask: boolean } {
  if (provider === 'native') {
    const binding = pick?.runtime === 'native' ? { providerId: pick.providerId, modelId: pick.modelId } : resolved ?? undefined;
    return { binding, ask: !binding };
  }
  return { resumeModel: pick?.runtime === 'claude' ? pick.alias : undefined, ask: false };
}
