// stranded-text.ts — where the words of a refused send go, and which tab a chat's words belong to now.
//
// ONE SOURCE OF TRUTH for "the words in this chat's box on this device" (rig f46c8ffa0..2f23180ce, run 19): the DRAFT OF THE CHAT'S CURRENT TAB, shown by the live box and mirrored in the saved copy `composer:<tab>`.
// Every path that has words for a chat goes through `appendDraft` below, and nothing else keeps words:
//   typing / the tab swap (carry)  -> the live box and its saved copy (InputBar, state/swap-tab.ts)
//   a refused send, an ended tab    -> appendDraft: into the live box when it shows that tab, else into that tab's saved copy; never over what is there, never dropped, never twice
//   a saved send awaiting an answer -> recovery for an UNKNOWN outcome only; a refusal is definite, so it is cleared the moment the words are back (submit-outgoing.ts)
// The earlier separate "stranded words" map is gone: it outlived its tab and handed old words to a later box (rig K4, K5).
import { raiseNotice } from './raise-notice';
import { clearChatNotice } from './chat-notice-store';
import { MESSAGE_NOT_SENT_BACK_IN_BOX } from '../utils/notice-words';
import { readComposerDraft, writeComposerDraft } from '../components/composer-draft-recovery';

/** `have` and `add` joined: add is never dropped, never repeated (an identical or already-contained text is left as it is), never over what is there. */
export function mergeWords(have: string, add: string): string {
  if (!add.trim()) return have;
  if (!have.trim()) return add;
  return have.includes(add) ? have : `${have}\n${add}`;
}

/** The message box registers here so a put-back reaches the LIVE draft (it owns the text; writing the saved copy under a mounted box would be overwritten by the box's own next save). */
export interface ComposerPort { append(tab: string, text: string, paths: string[]): void }
const ports = new Set<ComposerPort>();
export function registerComposer(port: ComposerPort): () => void { ports.add(port); return () => { ports.delete(port); }; }

/** Add words to the draft of the chat's CURRENT tab (the tab that replaced `id`, if it was replaced). */
export function appendDraft(id: string, text: string, paths: string[]): void {
  const tab = currentTabFor(id);
  if (ports.size > 0) { for (const p of [...ports]) p.append(tab, text, paths); return; }
  // no box mounted at all: the saved copy is what the box reads when it appears
  const have = readComposerDraft(`composer:${tab}`);
  writeComposerDraft(`composer:${tab}`, { text: mergeWords(have?.text ?? '', text), attachments: [...new Set([...(have?.attachments ?? []), ...paths])] });
}
const movedTo = new Map<string, string>();      // a tab that ended in a hand-over -> the tab that replaced it
const ended = new Set<string>();                 // tabs the engine has ended (a hand-over names their replacement a moment later)
const noticed = new Map<string, number>();       // tab -> when (ms)
const NOTICE_FOLLOWS_MS = 5000;               // a swap follows within a couple of seconds; after that the sentence is old news            // tabs that were told "not sent, back in the box" and may still be replaced: the sentence follows them
const LIMIT = 50;
const bound = <T,>(m: Map<string, T>): void => { if (m.size > LIMIT) m.delete(m.keys().next().value as string); };

/** The engine ended tab `id`. WHY: an answer for a send made in it can still arrive, and must not be thrown away just because the replacement tab has not been named yet. */
export function noteEnded(id: string): void { if (id) { ended.add(id); if (ended.size > LIMIT) ended.delete(ended.values().next().value as string); } }

/** True when the tab `id` is known to be gone (ended, or replaced by another tab). */
export function isGone(id: string): boolean { return ended.has(id) || movedTo.has(id); }

/** WHY (run 19, rig 715dde35f: the sentence showed in only 1 of 4 returns): a refusal that arrives while the old tab is still on screen puts its sentence on THAT tab, and the tab is then replaced by the watch tab, taking the sentence with it. Remembering it lets the replacement say it again. */
export function noteNoticed(id: string): void { noticed.set(id, Date.now()); if (noticed.size > LIMIT) noticed.delete(noticed.keys().next().value as string); }

/** A tab that is being shown again (a resumed chat reuses its id): it is no longer gone. */
export function noteStarted(id: string): void { ended.delete(id); movedTo.delete(id); noticed.delete(id); clearChatNotice(id, 'send-restored'); }

/** The tab `id` ended in a hand-over and `to` replaced it: words kept for `id` (before or after this call) belong to `to`. */
export function noteHandedOver(id: string, to: string): void {
  if (!id || !to || id === to) return;
  movedTo.set(id, to); bound(movedTo);
  const at = noticed.get(id); noticed.delete(id);
  clearChatNotice(id, 'send-restored'); // the old tab's sentence goes with it (it was about THAT tab's box)
  if (at !== undefined && Date.now() - at < NOTICE_FOLLOWS_MS) raiseNotice(to, 'warn', 'send-restored', MESSAGE_NOT_SENT_BACK_IN_BOX, { leave: 'resolved' });
}

/** True when `to` is the tab that replaced `id` in a hand-over (or in the replacement of a watch tab). */
export function isReplacementOf(id: string, to: string): boolean { return currentTabFor(id) === to && id !== to; }

/** Where words meant for tab `id` belong now: the tab that replaced it (following a chain of hand-overs), else `id` itself. */
export function currentTabFor(id: string): string {
  let at = id;
  for (let i = 0; i < 5; i++) { const next = movedTo.get(at); if (!next || next === at) break; at = next; }
  return at;
}

/** Test seam: forget everything. */
export function resetStrandedForTests(): void { movedTo.clear(); ended.clear(); noticed.clear(); ports.clear(); }
