import { clearRecoveryDraft, readRecoveryDraft, recoveryDraftIds, writeRecoveryDraft } from '../state/draft-recovery';
import { peekFirstMessage } from '../state/past-chat-reader';
import { expandDraftTokens, makeDraftToken, splitComposeRefs } from './context-menu/compose-ref';

/** Turns sent-form reference markers back into composer chips (draft tokens). */
export function tokenizeComposeRefs(text: string): string {
  return splitComposeRefs(text).map((part) =>
    part.type === 'ref' ? makeDraftToken(part.ref) : part.value).join('');
}

export function readComposerDraft(key: string) {
  const saved = readRecoveryDraft(key);
  if (!saved) return null;
  // Display tokens pointed into the old renderer's registry: rebuild chips from the markers.
  return { ...saved, text: tokenizeComposeRefs(saved.text) };
}

/** Join two unsent texts in order; nothing is dropped. */
export function joinDrafts(first: { text: string; attachments: string[] }, then: { text: string; attachments: string[] }): { text: string; attachments: string[] } {
  return {
    text: [first.text, then.text].filter((t) => t.trim()).join('\n\n'),
    attachments: [...new Set([...first.attachments, ...then.attachments])],
  };
}

// Which saved conversation each chat is showing. A Claude Code chat gets a new id every time it is opened, so
// after a quit its unsent words are found again by conversation.
const conversations = new Map<string, string>();

export function noteDraftConversation(chatId: string, conversationId: string | undefined): void {
  if (!chatId || !conversationId || conversations.get(chatId) === conversationId) return;
  conversations.set(chatId, conversationId);
  const saved = readRecoveryDraft(`composer:${chatId}`);
  if (saved) writeRecoveryDraft(`composer:${chatId}`, { ...saved, conversation: conversationId });
}

/** The saved conversation behind an open chat, once known. */
export const conversationOf = (chatId: string): string | undefined => conversations.get(chatId);

/** A conversation was reopened as `chatId`: hand `move` every draft left under an earlier id of it. */
export function bringBackDrafts(conversationId: string, chatId: string, move: (from: string, to: string) => void): void {
  noteDraftConversation(chatId, conversationId);
  for (const from of recoveryDraftIds('composer:')) {
    if (from !== chatId && readRecoveryDraft(`composer:${from}`)?.conversation === conversationId) move(from, chatId);
  }
}

export function writeComposerDraft(key: string, draft: { text: string; attachments: string[] }): void {
  // After a window reload the map is empty; the saved copy still knows its conversation.
  const conversation = conversations.get(key.slice('composer:'.length)) ?? readRecoveryDraft(key)?.conversation;
  writeRecoveryDraft(key, { ...draft, text: expandDraftTokens(draft.text), ...(conversation ? { conversation } : {}) });
}

/** For a chat with no message box on screen: put text ahead of its saved draft. */
export function addToStoredDraft(id: string, first: { text: string; attachments: string[] }): void {
  // The main box, when there is one, holds its own newer copy of other chats' drafts and would write over storage.
  if (boxAdd) { boxAdd(id, first.text, first.attachments); return; }
  const saved = readComposerDraft(`composer:${id}`);
  writeComposerDraft(`composer:${id}`, joinDrafts(first, { text: saved?.text ?? '', attachments: saved?.attachments ?? [] }));
}

/** The same, for a whole saved draft that now belongs to another chat. */
export function moveStoredDraft(from: string, to: string): void {
  const saved = readComposerDraft(`composer:${from}`);
  if (saved) addToStoredDraft(to, { text: saved.text, attachments: saved.attachments ?? [] });
  clearRecoveryDraft(`composer:${from}`);
}

// A chat moving to another window takes its unsent words: the computer asks this window for them
// (main/ipc/detach.ts). The main message box offers its own, which is newer than the stored copy.
type Draft = { text: string; attachments: string[] };
let box: ((sessionId: string) => Draft) | null = null;
let boxAdd: ((sessionId: string, text: string, attachments: string[]) => void) | null = null;
export function offerMovingDraft(read: (sessionId: string) => Draft, add?: NonNullable<typeof boxAdd>): () => void {
  box = read;
  boxAdd = add ?? null;
  return () => { if (box === read) { box = null; boxAdd = null; } };
}
function movingDraft(sessionId: string): Draft {
  const saved = box ? box(sessionId) : readComposerDraft(`composer:${sessionId}`);
  // Sent form: chip tokens mean nothing to another window.
  const draft = { text: expandDraftTokens(saved?.text ?? ''), attachments: saved?.attachments ?? [] };
  // A message waiting for the chat to start is still unsent, so it goes too (App takes it down once the chat has left).
  const waiting = peekFirstMessage(sessionId);
  return waiting ? joinDrafts({ text: waiting.words, attachments: waiting.paths }, draft) : draft;
}
if (typeof window !== 'undefined') (window as { __youcodedMovingDraft?: typeof movingDraft }).__youcodedMovingDraft = movingDraft;
