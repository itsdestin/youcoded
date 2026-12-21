// hand-over-follow.ts — what THIS window does with its tabs when a chat is taken to another device (two-computer runs 11 and 12).
//
// The engine tells the losing window in two steps: the chat's own tab ends (`session:destroyed [old, 0]`), the new watch tab is created (the window selects every new tab), then it names the new tab
// (`session:destroyed [old, 0, new]`). Two rules follow, both about the PERSON's place:
//  * the typed-but-unsent text of the old tab goes to the new tab (never overwriting text there, never sent);
//  * the new tab comes to the front ONLY if the old tab was the one on screen. A person looking at a different chat is put back on it: the window's own "select every new tab" had moved them, and the text just waits in the new tab.
// WHY here and not inside App.tsx: App is far too big to drive in a test; the real message box and these rules are driven together in tests/mesh-move-draft-flow.test.tsx.
import { carryDraft } from './swap-tab';
import { noteEnded, noteHandedOver, keep as keepStranded } from './stranded-text';
import { readComposerDraft } from '../components/composer-draft-recovery';
import { clearRecoveryDraft } from './draft-recovery';

type Box = Parameters<typeof carryDraft>[0];
export interface HandOverFollow {
  /** A new tab was created; `previous` is the tab that was selected just before the window selected it. Returns false when the window must NOT select it (a hand-over already said the person is on a different chat). */
  created(id: string, previous: string | null): boolean;
  /** One `session:destroyed` event. Returns the tab to select now (or null: leave the choice to the usual rule) and a tab to show as soon as it appears. */
  destroyed(i: { id: string; focusId: string | null; selected: string | null; existingIds: string[]; box: Box; /** the first half of a hand-over, the old tab is kept on screen until the new one is named */ handingOver?: boolean }): { select: string | null; wait: string | null };
}

export function createHandOverFollow(): HandOverFollow {
  const wasOnScreen = new Set<string>();       // old tabs that ended while on screen
  const keepOff = new Set<string>();           // new tabs named by a hand-over before they existed, while a different chat was on screen: never select them on creation
  const holdOn = new Set<string>();            // old tabs kept on screen until their replacement is named: the replacement is created but NOT selected meanwhile, so the box (and the words in it) stays put
  const before = new Map<string, string | null>(); // new tab -> the tab selected before it
  const bounded = <T,>(s: Set<T> | Map<T, unknown>) => { if (s.size > 50) s.delete(s.keys().next().value as T); };
  return {
    created(id, previous) { before.set(id, previous); bounded(before); if (holdOn.size > 0) return false; return !keepOff.delete(id); },
    destroyed(i) {
      if (!i.focusId) {
        // the first event: the old tab ends. Noted while it is still known whether it was on screen.
        noteEnded(i.id);
        if (i.selected === i.id) { wasOnScreen.add(i.id); bounded(wasOnScreen); }
        if (i.handingOver && i.selected === i.id) holdOn.add(i.id); else holdOn.delete(i.id);
        return { select: null, wait: null };
      }
      holdOn.delete(i.id);
      const onScreen = wasOnScreen.delete(i.id) || i.selected === i.id;
      // WHY the saved copy when the box cannot be asked (run 19: tries 1, 2, 3, 8 and 9 lost words that were typed but not yet sent): the window may have no message box mounted at this very moment (it shows none between the old tab ending
      // and the new one appearing), and then nothing is carried. Every change of a draft is saved under its tab's id, so the saved words go to the new tab's box when it appears. Nothing is sent.
      if (!carryDraft(i.box, i.id, i.focusId)) {
        const saved = readComposerDraft(`composer:${i.id}`);
        if (saved && (saved.text.trim() !== '' || (saved.attachments ?? []).length > 0)) { keepStranded(i.focusId, { text: saved.text, paths: saved.attachments ?? [], sent: false }); clearRecoveryDraft(`composer:${i.id}`); }
      }
      // WHY (run 19 chunk B): a refused send may still hand its words back for the OLD tab after this point; from now on they belong to the new tab
      noteHandedOver(i.id, i.focusId);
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

/** WHY (run 19, make before break): a chat handed to another device ends its tab and opens the watch tab a moment later; the old tab must stay on screen (message box and all) until the new one is named. True when this end-of-tab event is the first half of such a hand-over for a tab the window still has. */
export function lingersAtHandOver(i: { handingOver?: boolean; replacedBy: string | null; lingerOver?: boolean; remote: boolean; known: boolean }): boolean {
  return !!i.handingOver && !i.replacedBy && !i.lingerOver && !i.remote && i.known;
}
/** How long an ended tab waits for its replacement before it goes anyway (no replacement means the hand-over did not open a watch tab). */
export const HAND_OVER_LINGER_MS = 2500;
