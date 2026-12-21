// stranded-text.ts — words a refused send gives back, for a tab that is gone by the time the refusal arrives.
//
// WHY (two-computer run 19, chunk B: five late messages vanished): the person presses Enter on the device that runs a chat a moment after the other device pressed "Continue here". The box clears at once; the
// computer answers "Moving this chat to <device>" and the send's own code puts the words back into THAT chat's box. But by then the window has already replaced the chat's tab with a watch tab (the old tab
// ended), the old tab's box no longer exists, and the put-back event found no listener: the words were in no box, no bubble, no transcript and no log.
// This module keeps such words until the tab that replaced the old one is on screen with an empty box, and the box takes them (never over a draft), saying the usual "back in the box" sentence.
// Nothing here sends anything.
import { raiseNotice } from './raise-notice';
import { MESSAGE_NOT_SENT_BACK_IN_BOX } from '../utils/notice-words';

export interface StrandedText { text: string; paths: string[]; /** true: a send the computer refused (the person is told it is back in the box); false: a draft that was only being typed (nothing to say) */ sent?: boolean }
/** Fired when words were kept or moved to another tab, so a box that is already showing that tab can take them. */
export const STRANDED_EVENT = 'youcoded:stranded-text';

const movedTo = new Map<string, string>();      // a tab that ended in a hand-over -> the tab that replaced it
const ended = new Set<string>();                 // tabs the engine has ended (a hand-over names their replacement a moment later)
const kept = new Map<string, StrandedText>();   // tab -> words waiting for it (two for one tab are joined, never one over the other)
const noticed = new Map<string, number>();       // tab -> when (ms)
const NOTICE_FOLLOWS_MS = 5000;               // a swap follows within a couple of seconds; after that the sentence is old news            // tabs that were told "not sent, back in the box" and may still be replaced: the sentence follows them
const LIMIT = 50;
const bound = <T,>(m: Map<string, T>): void => { if (m.size > LIMIT) m.delete(m.keys().next().value as string); };
const ping = (): void => { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(STRANDED_EVENT)); };

/** The engine ended tab `id`. WHY: an answer for a send made in it can still arrive, and must not be thrown away just because the replacement tab has not been named yet. */
export function noteEnded(id: string): void { if (id) { ended.add(id); if (ended.size > LIMIT) ended.delete(ended.values().next().value as string); } }

/** True when the tab `id` is known to be gone (ended, or replaced by another tab). */
export function isGone(id: string): boolean { return ended.has(id) || movedTo.has(id); }

/** WHY (run 19, rig 715dde35f: the sentence showed in only 1 of 4 returns): a refusal that arrives while the old tab is still on screen puts its sentence on THAT tab, and the tab is then replaced by the watch tab, taking the sentence with it. Remembering it lets the replacement say it again. */
export function noteNoticed(id: string): void { noticed.set(id, Date.now()); if (noticed.size > LIMIT) noticed.delete(noticed.keys().next().value as string); }

/** A tab that is being shown again (a resumed chat reuses its id): it is no longer gone. */
export function noteStarted(id: string): void { ended.delete(id); movedTo.delete(id); noticed.delete(id); }

/** The tab `id` ended in a hand-over and `to` replaced it: words kept for `id` (before or after this call) belong to `to`. */
export function noteHandedOver(id: string, to: string): void {
  if (!id || !to || id === to) return;
  movedTo.set(id, to); bound(movedTo);
  const at = noticed.get(id); noticed.delete(id);
  if (at !== undefined && Date.now() - at < NOTICE_FOLLOWS_MS) raiseNotice(to, 'warn', 'send-restored', MESSAGE_NOT_SENT_BACK_IN_BOX, { leave: 'resolved' });
  const waiting = kept.get(id);
  if (waiting) { kept.delete(id); keep(to, waiting); }
}

/** Where words meant for tab `id` belong now: the tab that replaced it (following a chain of hand-overs), else `id` itself. */
export function currentTabFor(id: string): string {
  let at = id;
  for (let i = 0; i < 5; i++) { const next = movedTo.get(at); if (!next || next === at) break; at = next; }
  return at;
}

/** Keep words for a tab. Two refused sends for one tab are both kept (joined, in order), never one over the other. */
export function keep(id: string, s: StrandedText): void {
  const target = currentTabFor(id);
  const have = kept.get(target);
  kept.set(target, have ? { text: [have.text, s.text].filter((t) => t.trim() !== '').join('\n'), paths: [...new Set([...have.paths, ...s.paths])], sent: !!(have.sent || s.sent) } : { text: s.text, paths: [...s.paths], sent: !!s.sent });
  bound(kept); ping();
}

/** Take the words waiting for this tab (they are forgotten once taken). */
export function takeStranded(id: string): StrandedText | null {
  const s = kept.get(id); if (!s) return null;
  kept.delete(id); return s;
}

/** Test seam: forget everything. */
export function resetStrandedForTests(): void { movedTo.clear(); kept.clear(); ended.clear(); noticed.clear(); }
