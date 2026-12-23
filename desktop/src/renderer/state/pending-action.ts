// pending-action.ts: "do it on the screen now, undo it if the computer says no".
//
// Instant buttons on a phone: draw the change at once, marked waiting, then:
//   - computer says yes, or the record agrees  -> drop the mark;
//   - refused or errored                       -> undo, and say so;
//   - no answer (dropped, timed out)           -> wait, then ask the record; it decides.
// Holds only this screen's unconfirmed handles, never session state, and never resends.
// Used only in remote mode (local IPC is instant), except an Antigravity Stop.
import { useSyncExternalStore } from 'react';
import { isRemoteMode } from '../platform';

/** `absent`: never answered and the record does not show it; `redirected`: taken in another shape (queued). */
type PendingUndo = { kind: 'refused'; detail?: string } | { kind: 'absent' } | { kind: 'redirected' };

/** `sent` = a channel with no reply: the record will say. */
type SendResult = 'answered' | 'sent' | { undo: PendingUndo };

export interface PendingAction {
  /** e.g. `stop:<session>`: a second press while one is unconfirmed does nothing. */
  key: string;
  /** Resumed before a check when the answer was lost. */
  sessionId?: string;
  /** Draw the change now. */
  apply(): void;
  /** A rejection with `outcomeUnknown` means the computer may have it; any other is a refusal. */
  send(): Promise<SendResult> | SendResult;
  /** The change stays. */
  confirm?(): void;
  /** Put the screen back, and say so. */
  undo(reason: PendingUndo): void;
  /** Does the record show the change? Asked after a lost answer. */
  check(): 'present' | 'absent' | Promise<'present' | 'absent'>;
  /** Another path settles a lost answer: forget this handle after calling it. */
  handOff?(): void;
  /** The record is the only evidence (a permission answer): a failed resume counts as a failed
   *  check, so nothing stays "given" because the computer could not be asked. */
  needsResume?: boolean;
  /** How long a reply-less channel waits before asking the record. */
  settleAfterMs?: number;
  /** Lets the record settle the change without a reply; a fact with no store calls `confirmPending`. */
  observe?: { done(): boolean; subscribe?(notify: () => void): () => void };
}

export type PendingEnd = 'confirmed' | 'undone' | 'waiting' | 'duplicate';

interface Entry { a: PendingAction; phase: 'sending' | 'waiting'; timer?: ReturnType<typeof setTimeout>; unsub?: () => void; failedChecks?: number }

const live = new Map<string, Entry>();
const subs = new Set<() => void>();
let version = 0;
const emit = () => { version++; for (const cb of [...subs]) cb(); };

const DEFAULT_SETTLE_MS = 8000;
const MAX_FAILED_CHECKS = 3;

/** Refills a conversation without resetting what the record agrees with; App registers it. */
let resumeSession: ((sessionId: string) => Promise<unknown>) | null = null;
export function registerPendingResume(fn: ((sessionId: string) => Promise<unknown>) | null): void { resumeSession = fn; }

/** A phone, or the Android app paired to a computer. */
export function optimisticScreen(): boolean { return isRemoteMode(); }

/** Only a screen with a real socket can be disconnected. */
export function connected(): boolean {
  const s = typeof window !== 'undefined' ? (window as { claude?: { session?: { canSend?: () => boolean } } }).claude?.session : undefined;
  return s?.canSend?.() !== false;
}

function end(e: Entry, how: 'confirmed' | 'undone', reason?: PendingUndo): PendingEnd {
  if (live.get(e.a.key) !== e) return how; // already ended by another path: never end twice
  if (e.timer) clearTimeout(e.timer);
  e.unsub?.();
  live.delete(e.a.key);
  // Mark first, so the undo's redraw never shows a stale "waiting".
  emit();
  if (how === 'confirmed') e.a.confirm?.(); else e.a.undo(reason ?? { kind: 'absent' });
  return how;
}

/** Resume, then keep or undo from the record. */
async function settle(e: Entry, opts: { resume: boolean }): Promise<PendingEnd> {
  if (live.get(e.a.key) !== e) return 'confirmed';
  let resumeFailed = false;
  try {
    if (opts.resume && e.a.sessionId && resumeSession) resumeFailed = (await resumeSession(e.a.sessionId)) === 'failed';
  } catch { resumeFailed = true; } // the strip says how the fill went
  let seen: 'present' | 'absent';
  try {
    if (resumeFailed && e.a.needsResume) throw new Error('the record could not be read');
    seen = await e.a.check();
  } catch {
    // Retry later; after a few failures put it back rather than show something unconfirmed.
    e.failedChecks = (e.failedChecks ?? 0) + 1;
    return e.failedChecks < MAX_FAILED_CHECKS ? wait(e) : end(e, 'undone', { kind: 'absent' });
  }
  if (live.get(e.a.key) !== e) return 'confirmed';
  return seen === 'present' ? end(e, 'confirmed') : end(e, 'undone', { kind: 'absent' });
}

function wait(e: Entry): PendingEnd {
  e.phase = 'waiting';
  const ms = e.a.settleAfterMs ?? DEFAULT_SETTLE_MS;
  // Offline: reconcilePending settles it on reconnect.
  e.timer = setTimeout(() => { if (connected()) void settle(e, { resume: true }); }, ms);
  return 'waiting';
}

/** Applies a change now and sees it through. `waiting`: answer lost, the record settles it.
 *  A key in flight returns `duplicate`. */
export async function runPending(a: PendingAction): Promise<PendingEnd> {
  if (live.has(a.key)) return 'duplicate';
  const e: Entry = { a, phase: 'sending' };
  live.set(a.key, e);
  a.apply();
  if (a.observe?.subscribe) e.unsub = a.observe.subscribe(() => { if (a.observe!.done()) end(e, 'confirmed'); });
  emit();
  // The record may already show it (a Stop on a turn that had ended).
  if (a.observe?.done()) end(e, 'confirmed');
  let result: SendResult;
  try {
    result = await a.send();
  } catch (err) {
    if ((err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown) {
      if (a.handOff) { if (live.get(a.key) === e) { e.unsub?.(); live.delete(a.key); emit(); } a.handOff(); return 'waiting'; }
      return wait(e);
    }
    return end(e, 'undone', { kind: 'refused', detail: (err as { message?: string } | null)?.message });
  }
  if (result === 'answered') return end(e, 'confirmed');
  if (result === 'sent') return wait(e);
  return end(e, 'undone', result.undo);
}

/** The record showed it: drop the mark. Safe for a key that is not live. */
export function confirmPending(key: string): void {
  const e = live.get(key);
  if (e) end(e, 'confirmed');
}

/** After reconnect fills: settle every lost answer against the record. Sends nothing.
 *  `resume` refills first. */
export async function reconcilePending(opts: { resume?: boolean } = {}): Promise<void> {
  const waiting = [...live.values()].filter((e) => e.phase === 'waiting' || (e.phase === 'sending' && !connected()));
  await Promise.all(waiting.map((e) => settle(e, { resume: opts.resume === true })));
}

export function isPending(key: string): boolean { return live.has(key); }

// Keys of unconfirmed changes starting with `prefix`.
const cache = new Map<string, { v: number; set: ReadonlySet<string> }>();
function keysWith(prefix: string): ReadonlySet<string> {
  // The same Set while contents are unchanged: useSyncExternalStore needs stable snapshots.
  const before = cache.get(prefix);
  if (before && before.v === version) return before.set;
  const keys = [...live.keys()].filter((k) => k.startsWith(prefix));
  if (before && before.set.size === keys.length && keys.every((k) => before.set.has(k))) { before.v = version; return before.set; }
  const set = new Set(keys);
  cache.set(prefix, { v: version, set });
  return set;
}

const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };

/** For drawing the waiting mark. */
export function usePendingKeys(prefix: string): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => keysWith(prefix), () => keysWith(prefix));
}

/** Tests only. */
export function resetPendingForTests(): void {
  for (const e of live.values()) if (e.timer) clearTimeout(e.timer);
  live.clear(); subs.clear(); cache.clear(); version = 0; resumeSession = null;
}
