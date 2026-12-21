import { clearRecoveryDraft, readRecoveryDraft, writeRecoveryDraft } from '../state/draft-recovery';
import { expandDraftTokens, makeDraftToken, splitComposeRefs } from './context-menu/compose-ref';

/** Turns sent-form reference markers back into composer chips (draft tokens). */
export function tokenizeComposeRefs(text: string): string {
  return splitComposeRefs(text).map((part) =>
    part.type === 'ref' ? makeDraftToken(part.ref) : part.value).join('');
}

export function readComposerDraft(key: string) {
  const saved = readRecoveryDraft(key);
  if (!saved) return null;
  // WHY: display tokens refer to the vanished renderer's registry. Rebuild their
  // chips from self-contained markers, preserving the exact reference sent later.
  return { ...saved, text: tokenizeComposeRefs(saved.text) };
}

/** Two unsent texts as one, in the order they were written. Nothing is dropped: neither side ever replaces the other. */
export function joinDrafts(first: { text: string; attachments: string[] }, then: { text: string; attachments: string[] }): { text: string; attachments: string[] } {
  return {
    text: [first.text, then.text].filter((t) => t.trim()).join('\n\n'),
    attachments: [...new Set([...first.attachments, ...then.attachments])],
  };
}

export function writeComposerDraft(key: string, draft: { text: string; attachments: string[] }): void {
  writeRecoveryDraft(key, { ...draft, text: expandDraftTokens(draft.text) });
}

/** For a chat whose message box is not on screen at all: put words ahead of its saved draft. */
export function addToStoredDraft(id: string, first: { text: string; attachments: string[] }): void {
  const saved = readComposerDraft(`composer:${id}`);
  writeComposerDraft(`composer:${id}`, joinDrafts(first, { text: saved?.text ?? '', attachments: saved?.attachments ?? [] }));
}

/** The same, for a whole saved draft that now belongs to another chat. */
export function moveStoredDraft(from: string, to: string): void {
  const saved = readComposerDraft(`composer:${from}`);
  if (saved) addToStoredDraft(to, { text: saved.text, attachments: saved.attachments ?? [] });
  clearRecoveryDraft(`composer:${from}`);
}
