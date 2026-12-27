// chat-draft.ts — ONE draft per chat on this device, and which tabs are views of it.
//
// THE RULE: words a person typed or sent in a chat's box on this device are either in that device's box for that chat (with "Your message wasn't sent. It's back in the box." when a send was DEFINITELY refused),
// or recorded once in the chat. Never lost, never doubled, never shown in another chat. An unknown outcome stays unknown (submit-outgoing.ts keeps its own "unsure" handling).
//
// HOW (replaces the earlier stranded-words map, the swap-time carry and the "longer text wins" merge, which brought deleted text back): the draft is stored under a DRAFT KEY, not a tab id.
// A tab's key is its own id until the MAIN PROCESS says another tab is its replacement (a chat moved to another device: the new watch tab is created with `replacesTab`; a watch tab replaced by this
// device's own session is named by the end-of-tab event). `shareDraft(old, new)` then gives the new tab the old tab's key: the two tabs are two views of one draft, so the swap has nothing to carry.
// WHY not the Mesh chat id as the key: the renderer has none for a local tab (the chat's id is only learned later, and a watch tab is filed under the OTHER device's session id). The main process naming the
// replacement is the one authoritative link, and nothing here ever guesses one (the old "tab made while the old one lingered" guess is gone).
import { readComposerDraft, writeComposerDraft, moveStoredDraft } from '../components/composer-draft-recovery';
import { clearRecoveryDraft } from './draft-recovery';
import { getChatNotice, showChatNotice, clearChatNotice } from './chat-notice-store';

/** `have` and `add` joined: if the box is empty the words are set; otherwise they go on a new line, unless the box already ENDS with exactly those words (a repeat of the same refusal). Never over what is there, never dropped.
 *  WHY ends-with and not "contains" (review 7): a short refused word that happened to sit inside a longer draft was swallowed and reported as back in the box while it was nowhere. */
export function mergeWords(have: string, add: string): string {
  if (!add.trim()) return have;
  if (!have.trim()) return add;
  return have.endsWith(add) ? have : `${have}\n${add}`;
}

const LIMIT = 200;
const keyOf = new Map<string, string>();     // tab -> draft key (absent: the tab's own id)
const shownBy = new Map<string, string>();   // draft key -> the tab that shows it now (the replacement), for the "back in the box" sentence
const ended = new Set<string>();             // tabs whose session the engine has ended (a send in one is refused; it is not a session any more)
const bound = <T,>(m: Map<string, T> | Set<string>): void => { if (m.size > LIMIT) m.delete(m.keys().next().value as string); };

/** The key a tab's words are stored under. */
export function draftKeyOf(tab: string): string { return keyOf.get(tab) ?? tab; }
/** The tab that shows the chat's draft now (the replacement of `tab` when the main process named one, else `tab`). Where the "back in the box" sentence belongs. */
export function tabShowing(tab: string): string { return shownBy.get(draftKeyOf(tab)) ?? tab; }

/** The message box registers here so a put-back reaches the LIVE draft (it owns the text; writing the saved copy under a mounted box would be overwritten by the box's own next save). */
export interface ComposerPort { append(key: string, text: string, paths: string[]): void }
const ports = new Set<ComposerPort>();
export function registerComposer(port: ComposerPort): () => void { ports.add(port); return () => { ports.delete(port); }; }

/** Add words to a chat's draft (`tabOrKey`: any tab of the chat, or its key): into the live box when it shows that draft, else into the saved copy the box reads when it shows it. */
export function appendDraft(tabOrKey: string, text: string, paths: string[]): void {
  const key = draftKeyOf(tabOrKey);
  if (ports.size > 0) { for (const p of [...ports]) p.append(key, text, paths); return; }
  const have = readComposerDraft(`composer:${key}`);
  writeComposerDraft(`composer:${key}`, { text: mergeWords(have?.text ?? '', text), attachments: [...new Set([...(have?.attachments ?? []), ...paths])] });
}

/** Move one tab's saved words to another's, for a screen with no message box. Two tabs of one draft have nothing to move (moving would clear it). */
export function moveDraft(from: string, to: string): void {
  if (draftKeyOf(from) !== draftKeyOf(to)) moveStoredDraft(draftKeyOf(from), draftKeyOf(to));
}

/** The main process named `to` as the replacement of `from`: both are views of `from`'s draft from now on, and `from`'s "not sent, back in the box" sentence moves to `to`. Safe to call twice. */
export function shareDraft(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const key = draftKeyOf(from);
  const own = draftKeyOf(to);
  if (own !== key) {
    // WHY: a replacement that already holds its own words (a local session started before the old watch tab was named away) must not lose them: they join the shared draft, once, before the tab changes key.
    const mine = readComposerDraft(`composer:${own}`);
    if (mine && (mine.text.trim() !== '' || (mine.attachments ?? []).length > 0)) appendDraft(key, mine.text, mine.attachments ?? []);
    clearRecoveryDraft(`composer:${own}`);
    keyOf.set(to, key); bound(keyOf);
  }
  shownBy.set(key, to); bound(shownBy);
  // the strip sentences about this draft's words ("back in the box", "can't tell if it was sent") are about the chat, not the tab: they follow the draft
  const n = getChatNotice(from);
  if (n && (n.key === 'send-restored' || n.key === 'send-unconfirmed')) { showChatNotice(to, n); clearChatNotice(from, n.key); }
}

// A leftover tab closed with words in its box (its replacement never came): the draft stays under the chat's key and the chat's NEXT tab claims it, so "Open chat" or a late automatic open shows the words.
const ORPHANS = 'youcoded-draft-orphans';
const savedOrphans = (): Array<[string, string]> => { try { return JSON.parse(window.sessionStorage.getItem(ORPHANS) ?? '[]') as Array<[string, string]>; } catch { return []; /* benign: no storage: kept in memory only */ } };
const orphans = new Map<string, string>(savedOrphans());   // chat id -> draft key
// (saved beside the drafts themselves, so a reloaded window still hands them over)
const saveOrphans = (): void => { try { window.sessionStorage.setItem(ORPHANS, JSON.stringify([...orphans])); } catch { /* benign: kept in memory */ } };
/** `claude-code:<id>` and a resumed conversation's `<id>` name one chat's draft. */
const chatName = (chat: string | undefined): string | undefined => chat?.slice(chat.indexOf(':') + 1);
/** The tab `tab` of chat `chat` is being closed: remember which draft is the chat's, for the tab that shows the chat next. */
export function keepDraftForChat(chat: string | undefined, tab: string): void { const name = chatName(chat); if (name) { orphans.set(name, draftKeyOf(tab)); bound(orphans); saveOrphans(); } }
/** A new tab shows chat `chat`: it takes over a kept draft, if there is one. */
export function claimDraftForChat(chat: string | undefined, tab: string): void {
  const name = chatName(chat);
  const key = name ? orphans.get(name) : undefined;
  if (!name || !key) return;
  orphans.delete(name); saveOrphans();
  shareDraft(key, tab);
}

/** The engine ended tab `id`. */
export function noteEnded(id: string): void { if (id) { ended.add(id); bound(ended); tellEnded(); } }
// WHY a subscription: a chip that names where the chat runs must redraw when a tab that stays on screen loses its session (a hand-over)
const endedListeners = new Set<() => void>();
const tellEnded = (): void => { for (const l of [...endedListeners]) l(); };
export function subscribeEnded(l: () => void): () => void { endedListeners.add(l); return () => { endedListeners.delete(l); }; }
/** True when the engine ended this tab's session and nothing has started under the id since. */
export function isGone(id: string): boolean { return ended.has(id); }

// WHY ONE place for "this tab is alive again" (review 6): the mark used to be cleared only in the sessionCreated handler, so a tab that came back by hydrate, adopt, restore or a remote session:open kept
// the mark and every send in it was refused. App calls this with its tab list after every change; any id that was not in the list before is a new tab, whatever path added it.
let known = new Set<string>();
export function syncTabs(ids: readonly string[]): void {
  const now = new Set(ids);
  for (const id of now) if (!known.has(id)) ended.delete(id);
  // WHY a removed tab KEEPS its key (bounded by LIMIT): a send made in it can still be answered after it is gone (a chat moved twice, A to B and back: the first watch tab was replaced by the local session). The late refusal must still land in the shared draft, with its sentence on the tab that shows that draft now.
  for (const id of known) if (!now.has(id)) ended.delete(id);
  known = now;
}
/** A session was announced under an id that is already listed (a resumed chat reusing its id): it is running, whatever an earlier end said. */
export function noteStarted(id: string): void { if (ended.delete(id)) tellEnded(); }

/** Test seam: forget everything. */
export function resetChatDraftForTests(): void { keyOf.clear(); shownBy.clear(); ended.clear(); ports.clear(); orphans.clear(); saveOrphans(); known = new Set(); }
