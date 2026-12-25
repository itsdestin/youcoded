// hand-over-follow.ts — what THIS window does with its tabs when a chat is taken to another device (two-computer runs 11, 12 and 19).
//
// The engine tells the losing window in steps: the chat's own tab ends (`session:destroyed [old, 0, null, true]`); the new watch tab is created WITH `replacesTab: old` (the main process names the replacement
// in the creation itself); then it says so again (`session:handed-over [old, new]`), which is when the old tab goes. Rules, all about the PERSON's place and words:
//  * the words in the old tab's box need no carrying: main's naming makes the two tabs views of ONE draft (state/chat-draft.ts shareDraft), so the box never changes under the person's hands;
//  * a tab that is named as the replacement of a tab still on screen is NOT selected when it appears (the old tab stays until the swap, so box and focus do not jump); it is selected when the old tab goes, only if the old one was on screen;
//  * a person looking at a DIFFERENT chat is never moved. Every other new tab is selected as usual: nothing is held back for a replacement that was never named.
// WHY here and not inside App.tsx: App is far too big to drive in a test; the real message box and these rules are driven together in tests/mesh-move-draft-flow.test.tsx.
import { noteEnded, shareDraft, isGone, keepDraftForChat } from './chat-draft';
import { showChatNotice } from './chat-notice-store';
import { CHAT_MOVED_AWAY } from '../utils/notice-words';
import { openWhereItRuns } from '../components/mesh/resume-elsewhere';
import { beginOpening } from '../components/mesh/chat-opening';

export interface HandOverFollow {
  /** A new tab was created; `previous` is the tab that was selected just before the window selected it, `replaces` the old tab the main process named as its predecessor (and `oldListed`: that tab is still in the window's list). Returns false when the window must NOT select it. */
  created(id: string, previous: string | null, replaces?: string | null, oldListed?: boolean): boolean;
  /** One end-of-tab event. Returns the tab to select now (or null: leave the choice to the usual rule) and a tab to show as soon as it appears. */
  destroyed(i: { id: string; focusId: string | null; selected: string | null; existingIds: string[] }): { select: string | null; wait: string | null };
}

export function createHandOverFollow(): HandOverFollow {
  const wasOnScreen = new Set<string>();       // old tabs that ended while on screen
  const keepOff = new Set<string>();           // new tabs named by a hand-over before they existed, while a different chat was on screen: never select them on creation
  const before = new Map<string, string | null>(); // new tab -> the tab selected before it
  const bounded = <T,>(s: Set<T> | Map<T, unknown>) => { if (s.size > 50) s.delete(s.keys().next().value as T); };
  return {
    created(id, previous, replaces, oldListed) {
      before.set(id, previous); bounded(before);
      if (replaces && oldListed) { shareDraft(replaces, id); return false; }
      return !keepOff.delete(id);
    },
    destroyed(i) {
      if (!i.focusId) {
        // the first event: the old tab ends. Noted while it is still known whether it was on screen.
        noteEnded(i.id);
        if (i.selected === i.id) { wasOnScreen.add(i.id); bounded(wasOnScreen); }
        return { select: null, wait: null };
      }
      const onScreen = wasOnScreen.delete(i.id) || i.selected === i.id;
      shareDraft(i.id, i.focusId); // (already shared when the new tab was created with `replacesTab`; this covers a replacement named only here)
      const prev = before.get(i.focusId) ?? null;
      before.delete(i.focusId);
      if (onScreen) return i.existingIds.includes(i.focusId) ? { select: i.focusId, wait: null } : { select: null, wait: i.focusId };
      // a different chat was on screen: the window selected the new tab on creation; put the person back
      if (i.selected === i.focusId && prev && prev !== i.id && i.existingIds.includes(prev)) return { select: prev, wait: null };
      // WHY (review): the new tab does not exist yet and the person is on a different chat; remember it so its creation does not select it and pull them away.
      if (!i.existingIds.includes(i.focusId)) { keepOff.add(i.focusId); bounded(keepOff); }
      return { select: null, wait: null };
    },
  };
}

/** The replacement tab a `session:destroyed` names. WHY only on a computer's own window: for a phone or the web the third value is the DESKTOP's focused tab (batch 2 §3), which has nothing to do with a moved chat; those learn of a move from `session:handed-over`. */
export function tabNamedByDestroy(remote: boolean, third: string | null | undefined): string | null { return remote ? null : (third ?? null); }

/** How long an ended old tab waits to be named before it SAYS so (it is never removed or replaced on a timer). About the time the main process keeps asking for the new device's copy after a brief "gone". */
export const MOVED_NOTICE_MS = 4000;
/** WHY (run 19, make before break): a chat handed to another device ends its tab and opens the watch tab a moment later; the old tab must stay on screen (message box and all) until the new one is named. True when this end-of-tab event is the first half of such a hand-over for a tab the window still has. There is no timer: a replacement that never comes leaves the old tab, which says so (App.tsx). */
export function lingersAtHandOver(i: { handingOver?: boolean; replacedBy: string | null; known: boolean }): boolean {
  return !!i.handingOver && !i.replacedBy && i.known;
}

/** The old tab of a moved chat whose replacement was never named says so, and (when the chat's id is known) offers to open the chat where it runs now. Shown by a timer ({@link MOVED_NOTICE_MS}); the timer never removes or replaces the tab. */
/** The swap of an old tab for its named replacement happens ONCE, on whichever of its two announcements arrives first (the new tab created with `replacesTab`, or `session:handed-over`); the other finds it done. */
export function createSwapGate(): { claim(oldId: string, newId: string): boolean } {
  const done = new Set<string>();
  return { claim(oldId, newId) { const k = `${oldId}>${newId}`; if (done.has(k)) return false; done.add(k); if (done.size > 100) done.delete(done.values().next().value as string); return true; } };
}
/** A tab created with `replacesTab` swaps at once when the old tab is still listed and its session has ended: then it cannot linger as a duplicate if `session:handed-over` never comes. */
export function swapsOnCreate(replacesTab: string | undefined, oldListed: boolean): boolean { return !!replacesTab && oldListed && isGone(replacesTab); }

/** The old tab's "Open chat". WHY it never ends in an error: the computer the chat went to may be off or removed, and the Resume list's own row is where "Continue here" is. */
export async function openMovedChat(chat: string, d: { openChat?: (chat: string) => Promise<{ ok: boolean; sessionId?: string; reason?: string } | undefined>; show: (sessionId: string) => void; showList: () => void }): Promise<void> {
  const run = beginOpening(chat, 'Opening chat…');
  if (!run) return;   // pressed again while it waits
  const r = await d.openChat?.(chat).catch(() => undefined /* benign: the list says why */).finally(() => run.done());
  if (r?.ok && r.sessionId) { d.show(r.sessionId); return; }
  if (r?.reason === 'id-clash') return; // the automatic open got there first: the chat IS open, and that open swaps this tab out
  await openWhereItRuns(chat, async () => r, d.showList);
}

export function raiseMovedAway(id: string, chat: string | undefined, open: (oldId: string, chat: string) => void): void {
  showChatNotice(id, { key: 'chat-moved-away', text: CHAT_MOVED_AWAY, tone: 'warn', leave: 'resolved',
    actions: chat ? [{ label: 'Open chat', primary: true, onClick: () => open(id, chat) }] : undefined });
}

/** Closing a tab whose session the engine already ended (a leftover view). WHY (review 5): it must NOT be a "the person closed this chat" close (`userClose` tells the person's other devices, and the chat may now run on one of them), and the engine has no session left to send an end-of-tab event for, so the tab is removed here. True when it was such a tab (nothing more to do). */
export function closeLeftoverTab(id: string, d: { destroy: (id: string) => unknown; removeLocally: (id: string) => void; /** the chat's id when known: its draft is kept for the chat's next tab */ chat?: string }): boolean {
  if (!isGone(id)) return false;
  keepDraftForChat(d.chat, id);   // words left in its box are the chat's draft, not the tab's: they stay (item: closing a leftover tab must not lose them)
  void d.destroy(id);       // a plain local teardown: no `userClose`
  d.removeLocally(id);
  return true;
}
