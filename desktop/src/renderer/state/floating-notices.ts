// floating-notices.ts — the app's two floating notice slots.
//
// Two slots, so a later toast can never wipe an unread notice:
//   routine     quick self-closing notices; a new one replaces the old.
//   needs-you   stay until closed; nothing is dropped, one shows at a time.
// A tiny store, not App state: deep callers have no prop path, and only <FloatingNotices>
// re-renders.
import type { ToastAction } from '../components/ui/Toast';

interface RoutineToastObject {
  message: string; durationMs?: number | null; action?: ToastAction; actions?: ToastAction[]; dismissible?: boolean;
  tone?: 'default' | 'error';
}
/** What callers hand `showRoutineToast`: a plain sentence, a sentence with options, or null to clear the routine slot. */
export type RoutineToastInput = string | RoutineToastObject | null;

interface RoutineSlot extends RoutineToastObject {
  /** Counts every show: the toast's key, so a repeated sentence restarts its timer. */
  n: number;
}
export interface NeedsYouNotice {
  id: number; message: string; tone?: 'default' | 'error';
  /** Its own button (drawn filled, rightmost; Dismiss is the outlined one on the left). */
  action?: { label: string; onClick: () => void };
}
export interface FloatingState { routine: RoutineSlot | null; needsYou: NeedsYouNotice[] }

let state: FloatingState = { routine: null, needsYou: [] };
let shows = 0;
let nextId = 1;
const listeners = new Set<() => void>();
function set(next: FloatingState): void { state = next; for (const l of [...listeners]) l(); }

export const subscribeFloatingNotices = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getFloatingNotices = (): FloatingState => state;

/** `null` clears only the routine slot, never a notice that needs you. */
export function showRoutineToast(input: RoutineToastInput): void {
  if (input == null) { if (state.routine) set({ ...state, routine: null }); return; }
  const obj: RoutineToastObject = typeof input === 'string' ? { message: input } : input;
  set({ ...state, routine: { ...obj, n: ++shows } });
}

/** Queues a notice that needs you and returns its id. An identical waiting sentence is not added twice. */
export function showNeedsYou(n: Omit<NeedsYouNotice, 'id'>): number {
  const same = state.needsYou.find((x) => x.message === n.message && x.action?.label === n.action?.label);
  if (same) return same.id;
  const id = nextId++;
  set({ ...state, needsYou: [...state.needsYou, { ...n, id }] });
  return id;
}

/** Closes exactly this one; the others keep their places. */
export function closeNeedsYou(id: number): void {
  if (state.needsYou.some((x) => x.id === id)) set({ ...state, needsYou: state.needsYou.filter((x) => x.id !== id) });
}

/** Test and practice-screen reset. */
export function resetFloatingNotices(): void { shows = 0; nextId = 1; set({ routine: null, needsYou: [] }); }
