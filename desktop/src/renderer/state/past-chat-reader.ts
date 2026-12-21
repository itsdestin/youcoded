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
import { isClaudeCode } from '../../shared/session-capabilities';
import { clearRecoveryDraft, flushRecoveryDrafts, readRecoveryDraft, recoveryDraftIds, writeRecoveryDraft } from './draft-recovery';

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

// WHO OWNS THE WORDS while a past chat reopens: the past chat, until the computer has said the chat is open. Not the session the computer
// announces on the way: Antigravity and the built-in assistant announce one BEFORE they start, and take it away again when the start fails.
//   - opened: App.adoptPast moves them, once. The sent message goes out (claimFirstMessage), the unsent draft lands in the new chat's box.
//   - failed: App.giveBackPastMessage puts the sent message back in the past chat's box, ahead of anything typed since. Nothing sends itself later.

// Conversation id → message, until the restart names its tab; then tab id → message, until that tab's box
// sends it. One entry each: App refuses a second send while one waits here (it stays in the box).
const byConversation = new Map<string, HeldMessage>();
const byTab = new Map<string, HeldMessage & { conversationId: string }>();
// WHY a saved copy too: both maps are gone when the window reloads (a phone browser does that by itself to a background tab), and the message
// with them. It sits beside the saved drafts until the message is given back or handed to the box that sends it.
const SAVED = 'waiting:';
const tabListeners = new Set<() => void>();

/** The past tab's Send: hold the message for the chat about to be restarted. */
export function holdFirstMessage(conversationId: string, message: HeldMessage): void {
  byConversation.set(conversationId, message);
  writeRecoveryDraft(`${SAVED}${conversationId}`, { text: message.words, attachments: message.paths });
  flushRecoveryDrafts(); // now, not with the next batch: this is written once, and the window may go at any moment
}

/** After a reload: the messages that were waiting. Each is read once, and becomes unsent text: nothing here sends itself. */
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

/** The continue did not happen (declined takeover, failed restart, cancelled model picker): give the message
 *  back, so the caller can put it back in the box, and nothing stale is sent by a LATER restart (code review F2). */
export function releaseFirstMessage(conversationId: string): HeldMessage | undefined {
  const m = byConversation.get(conversationId);
  byConversation.delete(conversationId);
  if (m) clearRecoveryDraft(`${SAVED}${conversationId}`);
  return m;
}

/** The restart named its tab (App.handleResumeSession). Moves any held message onto that tab. */
export function claimFirstMessage(conversationId: string, tabId: string): void {
  const m = byConversation.get(conversationId);
  if (m === undefined) return;
  byConversation.delete(conversationId);
  byTab.set(tabId, { ...m, conversationId });
  tabListeners.forEach((l) => l());
}

/** The tab's message box, once ready: takes the message (once) to send it. */
export function takeFirstMessage(tabId: string): HeldMessage | undefined {
  const m = byTab.get(tabId);
  if (m !== undefined) { byTab.delete(tabId); clearRecoveryDraft(`${SAVED}${m.conversationId}`); }
  return m;
}

/** The message waiting for this tab, left where it is. */
export const peekFirstMessage = (tabId: string): HeldMessage | undefined => byTab.get(tabId);
/** The tabs with a message waiting to go out (ids joined, so the value only changes when the set does). */
export function useTabsWithWaitingMessage(): string {
  return useSyncExternalStore((l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; }, () => [...byTab.keys()].join('\n'), () => '');
}

/** Re-render a message box when a message arrives for its tab after it mounted (the restart is async). */
export function useFirstMessagePending(tabId: string): boolean {
  return useSyncExternalStore(
    (l) => { tabListeners.add(l); return () => { tabListeners.delete(l); }; },
    () => byTab.has(tabId),
    () => false,
  );
}

/** Tests only: what a reload of the window does to the messages held in memory. */
export function resetHeldMessages(): void { byConversation.clear(); byTab.clear(); }

/** A model picked on an inactive chat's chip (the shape ModelPicker hands back). */
// WHY the antigravity member (merge): ModelPicker's choice has three engines on this branch. The chip on an unopened
// Antigravity chat offers Antigravity's own families, so that pick is carried into the resume below, like the others.
export type PastModelPick = { runtime: 'claude'; alias: string } | { runtime: 'native'; providerId: string; modelId: string } | { runtime: 'antigravity'; modelId?: string };

/**
 * Whether a model picked on an inactive chat's chip belongs to that chat's own engine. WHY its own function (review
 * fix after the merge with master, which compared only "built-in or not"): with Antigravity there are three engines,
 * and a Claude pick must not land on an Antigravity chat (nor the reverse); a pure check is what a test can pin.
 */
export function pastPickFits(provider: string | undefined, pick: PastModelPick): boolean {
  switch (pick.runtime) {
    case 'native': return provider === 'native';
    case 'antigravity': return provider === 'antigravity';
    case 'claude': return isClaudeCode(provider);
  }
}

/**
 * The model an inactive chat is continued on. WHY (Destin, 2026-12-11: "i dont like that it asks me for a model when
 * i try to send a message/resume a session. the model should already be selected, as i can see the right model in
 * the chip"): the pick made on the chip wins; with none, the chat's own last model. `ask` is true only for a chat on
 * YouCoded's own engine whose model is not set up on this device (`resolved` null): then, and only then, the app
 * still asks. A pick for the other engine is ignored: a chat cannot move between Claude Code and the built-in engine.
 */
export function pastResumeModel(
  provider: string | undefined, pick: PastModelPick | null, resolved: { providerId: string; modelId: string } | null, agyEffort?: string,
): { resumeModel?: string; binding?: { providerId: string; modelId: string; effort?: string }; ask: boolean } {
  if (provider === 'native') {
    const binding = pick?.runtime === 'native' ? { providerId: pick.providerId, modelId: pick.modelId } : resolved ?? undefined;
    return { binding, ask: !binding };
  }
  // WHY a binding with providerId 'antigravity' (review fix, was: no model at all, so a chip pick was silently dropped):
  // the resume's Claude-alias slot also carries the Resume list's Claude model for Antigravity rows, so the family
  // rides in the binding slot, which no other caller fills for Antigravity. No pick (or agy's "default" row, which
  // has no id) means none: main then reopens the chat on its saved family. The Effort level picked on the same chip
  // rides with it (`effort`; modelId '' = keep the saved family), as the live chip sends both on one channel.
  if (provider === 'antigravity') {
    const modelId = pick?.runtime === 'antigravity' && pick.modelId ? pick.modelId : '';
    return { ...(modelId || agyEffort ? { binding: { providerId: 'antigravity', modelId, ...(agyEffort ? { effort: agyEffort } : {}) } } : {}), ask: false };
  }
  return { resumeModel: pick?.runtime === 'claude' ? pick.alias : undefined, ask: false };
}
