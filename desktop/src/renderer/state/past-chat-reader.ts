// A past chat opened on the phone is not resumed until a message is sent. It is a tab
// `past:<conversation id>` in the real chat screen, kept out of session lists; the first Send
// draws its bubble, restarts the chat, and the new session takes over the timeline
// (SESSION_STATE_MOVE), reusing the send id so the bubble is drawn once.
//
// Stores outside React state, so the memoised header can ask without a prop through App:
// which past chat was asked for, and the first message waiting for the restarted chat.
import { useSyncExternalStore } from 'react';
import type { PastSession } from '../../shared/types';
import { isClaudeCode } from '../../shared/session-capabilities';
import { clearRecoveryDraft, flushRecoveryDrafts, readRecoveryDraft, recoveryDraftIds, writeRecoveryDraft } from './draft-recovery';

// lastUsedModel is shown on the status bar before the chat is continued.
export type PastChat = Pick<PastSession, 'sessionId' | 'name' | 'projectSlug' | 'projectPath' | 'provider' | 'lastUsedModel' | 'missingProject' | 'notSyncedYet' | 'mesh'>;

const PAST_PREFIX = 'past:';
/** The renderer-only tab a past chat is read in. */
export const pastTabId = (conversationId: string) => `${PAST_PREFIX}${conversationId}`;
export const isPastTabId = (id: string | null | undefined): boolean => !!id && id.startsWith(PAST_PREFIX);

let asked: PastChat | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// Counts openings, so the phone menu closes and shows the tab.
let opened = 0;
/** The "previous chats" row was tapped. keepMenu: the app opened it itself. */
export function openPastChat(chat: PastChat, opts?: { keepMenu?: boolean }): void { asked = chat; if (!opts?.keepMenu) opened += 1; emit(); }
/** The row led somewhere else (a chat on another device): the phone menu still closes. */
export function noteLeftForChat(): void { opened += 1; emit(); }
/** App has opened or dropped the requested tab. */
export function clearPastChatRequest(): void { if (asked) { asked = null; emit(); } }
export function usePastChatRequest(): PastChat | null {
  return useSyncExternalStore(subscribe, () => asked, () => null);
}
export function usePastChatContinued(): number {
  return useSyncExternalStore(subscribe, () => opened, () => 0);
}

/** The first message, with the id of the bubble already drawn. */
export interface HeldMessage { words: string; paths: string[]; sendId: string; /** drawn as a "Queued" row instead of a bubble (starting-sends.ts) */ row?: true }

// The past chat owns the words until the computer says the chat is open (not merely
// announced: a start can still fail). Opened: App.adoptPast moves them. Failed:
// App.giveBackPastMessage returns them to the box. Nothing sends itself later.

// Keyed by conversation id until the restart names its tab, then by tab id.
const byConversation = new Map<string, HeldMessage>();
const byTab = new Map<string, HeldMessage & { conversationId: string }>();
// Also saved: a reload (a phone browser does that to background tabs) would lose the message.
const SAVED = 'waiting:';
const tabListeners = new Set<() => void>();

/** The past tab's Send: hold the message for the chat about to be restarted. */
export function holdFirstMessage(conversationId: string, message: HeldMessage): void {
  byConversation.set(conversationId, message);
  writeRecoveryDraft(`${SAVED}${conversationId}`, { text: message.words, attachments: message.paths });
  flushRecoveryDrafts(); // now: the window may go at any moment
}

/** After a reload: waiting messages, each read once, as unsent text. */
export function takeSavedMessages(): Array<{ conversationId: string; words: string; paths: string[] }> {
  const live = new Set([...byConversation.keys(), ...[...byTab.values()].map((m) => m.conversationId)]);
  return recoveryDraftIds(SAVED).filter((id) => !live.has(id)).flatMap((conversationId) => {
    const saved = readRecoveryDraft(`${SAVED}${conversationId}`);
    clearRecoveryDraft(`${SAVED}${conversationId}`);
    return saved ? [{ conversationId, words: saved.text, paths: saved.attachments ?? [] }] : [];
  });
}

/** Is a message already waiting for this conversation to open? */
export const hasFirstMessage = (conversationId: string): boolean => byConversation.has(conversationId);

/** The continue did not happen: give the message back so no later restart sends it. */
export function releaseFirstMessage(conversationId: string): HeldMessage | undefined {
  const m = byConversation.get(conversationId);
  byConversation.delete(conversationId);
  if (m) clearRecoveryDraft(`${SAVED}${conversationId}`);
  return m;
}

/** The restart named its tab: move the held message onto it. */
export function claimFirstMessage(conversationId: string, tabId: string): void {
  const m = byConversation.get(conversationId);
  if (m === undefined) return;
  byConversation.delete(conversationId);
  byTab.set(tabId, { ...m, conversationId });
  tabListeners.forEach((l) => l());
}

// Counts presses that a starting chat held or refused: each one put its notice away (hooks/useStartupNotice.ts).
let startingPresses = 0;
export function noteStartingPress(): void { startingPresses += 1; tabListeners.forEach((l) => l()); }
export function useStartingPresses(): number {
  return useSyncExternalStore((l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; }, () => startingPresses, () => 0);
}

/** A chat that is open but still starting: its first Send waits here until it is ready. One at a time: false when one is
 *  already waiting. */
export function holdForStartingChat(tabId: string, conversationId: string, message: HeldMessage): boolean {
  noteStartingPress();
  if (byTab.has(tabId)) return false;
  holdFirstMessage(conversationId, message);
  claimFirstMessage(conversationId, tabId);
  return true;
}

/** The tab's message box takes the message, once. */
export function takeFirstMessage(tabId: string): HeldMessage | undefined {
  const m = byTab.get(tabId);
  if (m !== undefined) { byTab.delete(tabId); clearRecoveryDraft(`${SAVED}${m.conversationId}`); }
  return m;
}

/** The message waiting for this tab, left where it is. */
export const peekFirstMessage = (tabId: string): HeldMessage | undefined => byTab.get(tabId);
/** Tabs with a message waiting (ids joined, so the value is stable). */
export function useTabsWithWaitingMessage(): string {
  return useSyncExternalStore((l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; }, () => [...byTab.keys()].join('\n'), () => '');
}

/** Re-renders a message box when a message arrives after it mounted. */
export function useFirstMessagePending(tabId: string): boolean {
  return useSyncExternalStore(
    (l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; },
    () => byTab.has(tabId),
    () => false,
  );
}

/** Tests only: a window reload. */
export function resetHeldMessages(): void { byConversation.clear(); byTab.clear(); }

/** A model picked on an inactive chat's chip (ModelPicker's shape). */
export type PastModelPick = { runtime: 'claude'; alias: string } | { runtime: 'native'; providerId: string; modelId: string } | { runtime: 'antigravity'; modelId?: string };

/** A pick must belong to the chat's own engine: a chat cannot move between engines. */
export function pastPickFits(provider: string | undefined, pick: PastModelPick): boolean {
  switch (pick.runtime) {
    case 'native': return provider === 'native';
    case 'antigravity': return provider === 'antigravity';
    case 'claude': return isClaudeCode(provider);
  }
}

/**
 * The model an inactive chat continues on: the chip's pick, else its last model. `ask` only
 * when a native chat's model is not set up on this device.
 */
export function pastResumeModel(
  provider: string | undefined, pick: PastModelPick | null, resolved: { providerId: string; modelId: string } | null, agyEffort?: string,
): { resumeModel?: string; binding?: { providerId: string; modelId: string; effort?: string }; ask: boolean } {
  if (provider === 'native') {
    const binding = pick?.runtime === 'native' ? { providerId: pick.providerId, modelId: pick.modelId } : resolved ?? undefined;
    return { binding, ask: !binding };
  }
  // Antigravity's family and effort ride in the binding slot (the alias slot carries the Resume
  // list's Claude model). No pick = keep the saved family (modelId '').
  if (provider === 'antigravity') {
    const modelId = pick?.runtime === 'antigravity' && pick.modelId ? pick.modelId : '';
    return { ...(modelId || agyEffort ? { binding: { providerId: 'antigravity', modelId, ...(agyEffort ? { effort: agyEffort } : {}) } } : {}), ask: false };
  }
  return { resumeModel: pick?.runtime === 'claude' ? pick.alias : undefined, ask: false };
}
