import type { PromptButton } from '../../shared/ink-select-parser';
import { answerInkMenu, type InkMenuResult } from './ink-menu-driver';
import { getVisibleScreenText, onBufferReady } from '../hooks/terminal-registry';
import { nextTerminalUpdate } from '../hooks/usePlanMenu';
import { getWatchState } from './watch-state';

// The one way a PromptCard button answers a Claude Code Ink select menu. Deliberately
// bypasses pty-input-gate.ts: driving the live menu is the point.
//  - numbered menu: type the option's digit (picks and submits wherever the cursor is);
//  - no printed numbers: `pick`, answered by ink-menu-driver.ts;
//  - `submitInput` (a second write after a gap) only comes from state saved or sent by an
//    older build.

/** Gap between the navigation and submit writes: in ONE write Claude Code commits the
 *  previously highlighted option. */
export const PROMPT_SUBMIT_DELAY_MS = 150;

export type PromptAnswerResult = InkMenuResult | { ok: false; reason: 'busy' | 'unreachable'; typed: false };

/** This window's identity for the host's answer lock. */
const LOCK_HOLDER = `w-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

/** Counts terminal updates, so the driver can tell a redraw after Enter from nothing. */
function outputCounter(sessionId: string): { count: () => number; stop: () => void } {
  let n = 0;
  let armed = false; // skip the catch-up call made at subscribe time
  const stop = onBufferReady((sid) => { if (armed && sid === sessionId) n++; });
  queueMicrotask(() => { armed = true; });
  return { count: () => n, stop };
}

/** 'unlocked' = this host has no lock (older desktop or phone runtime). */
async function acquireMenuLock(
  session: { menuLock?: (sid: string, holder: string, action: 'acquire' | 'release') => Promise<boolean> },
  sessionId: string,
): Promise<'held' | 'busy' | 'unlocked' | 'unreachable'> {
  if (!session.menuLock) return 'unlocked';
  try {
    return (await session.menuLock(sessionId, LOCK_HOLDER, 'acquire')) ? 'held' : 'busy';
  } catch (err) {
    return /remote-unsupported/.test(String((err as Error)?.message ?? err)) ? 'unlocked' : 'unreachable';
  }
}

export async function sendPromptInput(sessionId: string, button: PromptButton): Promise<PromptAnswerResult> {
  const session = window.claude?.session;
  if (!session?.sendInput) return { ok: false, reason: 'menu-gone', typed: false };
  if (button.pick) {
    // The host's lock keeps a desktop and a phone from mixing arrows and Enter. Asking must
    // never throw (the card would stick on "sending"): unsupported answers unlocked, a lost
    // connection types nothing and says so.
    const lock = await acquireMenuLock(session, sessionId);
    if (lock === 'busy') return { ok: false, reason: 'busy', typed: false };
    if (lock === 'unreachable') return { ok: false, reason: 'unreachable', typed: false };
    const out = outputCounter(sessionId);
    try {
      return await answerInkMenu(
        { signature: button.pick.signature, index: button.pick.index, label: button.label },
        {
          read: () => getVisibleScreenText(sessionId),
          write: (d) => session.sendInput(sessionId, d),
          settle: (ms) => nextTerminalUpdate(sessionId, ms),
          now: () => Date.now(),
          outputCount: out.count,
        },
      );
    } finally {
      out.stop();
      // Never an unhandled rejection; the host's lease frees a lost release.
      if (lock === 'held') Promise.resolve().then(() => session.menuLock(sessionId, LOCK_HOLDER, 'release')).catch(() => {});
    }
  }
  // Destin, watching deck W-13: full parity. A numbered answer takes the same one-at-a-time lock as the verified ones, held a moment past the digit, so this window and a paired device answering at once cannot send two digits.
  // (A bridge with no menu lock sends at once, as before it existed.)
  const digitLock = typeof session.menuLock === 'function' ? await acquireMenuLock(session, sessionId) : 'unlocked';
  if (digitLock === 'busy') return { ok: false, reason: 'busy', typed: false };
  const typed = typeAnswer(sessionId, button);
  // benign: the lease frees the lock on the host by itself if this release is lost
  if (digitLock === 'held') setTimeout(() => { Promise.resolve(session.menuLock?.(sessionId, LOCK_HOLDER, 'release')).catch(() => {}); }, 400);
  return typed ? { ok: true } : UNREACHABLE;
}

const UNREACHABLE = { ok: false, reason: 'unreachable', typed: false } as const;

/** Type a numbered answer. False when a phone's bridge says nothing left it (a desktop's answers nothing). */
function typeAnswer(sessionId: string, button: PromptButton): boolean {
  const session = window.claude.session;
  if ((session.sendInput(sessionId, button.input) as unknown) === false) return false;
  if (button.submitInput) {
    const submit = button.submitInput;
    setTimeout(() => session.sendInput(sessionId, submit), PROMPT_SUBMIT_DELAY_MS);
  }
  return true;
}

/** Answer a card, calling `complete` when it is true to say so: a digit as soon as it is sent; a verified
 *  answer only on success, since Claude Code may never have received it. */
const session0 = (): { menuLock?: unknown } | undefined => window.claude?.session;
export function answerPrompt(sessionId: string, button: PromptButton, complete: () => void, card?: { promptId: string; instance?: string }): Promise<PromptAnswerResult> | undefined {
  // Destin, watching deck W-13: full parity. A chat another device runs has no terminal here: the pick goes to the running device, which does the typing against ITS card.
  if (card && getWatchState(sessionId)) {
    return window.claude.session.promptAnswer(sessionId, { kind: 'card', promptId: card.promptId, ...(card.instance ? { instance: card.instance } : {}), label: button.label }).then((r): PromptAnswerResult => {
      if (r.status === 'done') { complete(); return { ok: true }; }
      return { ok: false, reason: WATCH_REASON[r.reason] ?? 'unreachable', typed: false };
    }, (): PromptAnswerResult => ({ ok: false, reason: 'unreachable', typed: false }));
  }
  if (button.pick || (session0()?.menuLock)) {
    return sendPromptInput(sessionId, button).then((r) => { if (r.ok) complete(); return r; });
  }
  if (!typeAnswer(sessionId, button)) return Promise.resolve(UNREACHABLE);
  complete();
  return undefined;
}

/** The running device's refusal words, as the card's own failure kinds (PROMPT_FAILURE_COPY says each). */
const WATCH_REASON: Record<string, Exclude<PromptAnswerResult, { ok: true }>['reason']> = {
  'already-answered': 'menu-gone', 'menu-gone': 'menu-gone', 'menu-changed': 'menu-changed', 'bad-choice': 'menu-changed', 'not-taken': 'not-taken', busy: 'busy', unreachable: 'unreachable',
  'text-mismatch': 'not-taken', 'draft-in-terminal': 'not-taken',
};

/** If an answer ever throws: says nothing about the unknown cause. */
export const PROMPT_UNKNOWN_FAILURE = "That may not have reached Claude Code. Check terminal view to see where it stands.";

export const PROMPT_FAILURE_COPY: Record<Exclude<PromptAnswerResult, { ok: true }>['reason'], string> = {
  'menu-changed': "Claude Code's options changed before that went through, so nothing was sent. Check terminal view.",
  'menu-gone': 'This question is no longer waiting in Claude Code, so nothing was sent.',
  'not-taken': "Claude Code didn't react to that in time. Check terminal view to see where it stands.",
  busy: 'Another device is answering this right now, so nothing was sent.',
  unreachable: "YouCoded couldn't reach the computer running this session, so nothing was sent. Try again.",
};
