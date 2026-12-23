// Answers Claude Code's plan-approval menu by typing into the terminal (most choices do not
// exist in the PermissionRequest hook's allow/deny), checking the screen around every key:
//   - a digit selects AND submits its row, so right before typing the row must still carry
//     the same number and wording as the button;
//   - with the cursor on the feedback row a digit would be typed into the box, so step off
//     it first;
//   - feedback goes only into an empty box, and Enter only once it shows exactly that text;
//   - arrows and Enter never share a write (Claude Code would drop the arrows).
// Success = the menu left the screen and stayed gone; only then does the card release the
// hook socket (with no decision) and resolve.

import { parsePlanMenu, feedbackOption, type PlanMenu } from '../parser/plan-menu-parser';

export type PlanAnswer =
  | { kind: 'choice'; number: number; label: string }
  | { kind: 'feedback'; text: string }
  /** Esc: Claude Code rejects the plan and stops. */
  | { kind: 'reject' };

export type PlanAnswerFailure =
  | 'menu-changed'
  | 'menu-gone'
  | 'draft-in-terminal'
  | 'not-taken'
  /** Enter NOT sent. */
  | 'text-mismatch';

export type PlanAnswerResult = { ok: true } | { ok: false; reason: PlanAnswerFailure; typed: boolean };

export interface PlanDriverIO {
  /** Current screen text. */
  read(): string | null;
  write(data: string): void;
  settle(ms: number): Promise<void>;
  now(): number;
}

export const PLAN_TIMING = {
  reactMs: 3000,
  /** Long enough that a resize's clear-and-redraw is not mistaken for it. */
  goneForMs: 400,
  leaveMs: 6000,
  /** Below Claude Code's paste threshold. */
  chunk: 32,
  /** See PlanApprovalCard's counter. */
  maxFeedback: 2000,
};

const UP = '\u001b[A';

/** One line: the box is, and verification compares the echo. */
export function sanitizeFeedback(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Chunks never split a character: an emoji split across two PTY writes can arrive broken. */
export function feedbackChunks(text: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter;
  const units = Seg
    ? Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(text), (x) => x.segment)
    : Array.from(text);
  const out: string[] = [];
  let cur = '';
  for (const u of units) {
    if (cur && cur.length + u.length > PLAN_TIMING.chunk) { out.push(cur); cur = ''; }
    cur += u;
  }
  if (cur) out.push(cur);
  return out;
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

function readMenu(io: PlanDriverIO): PlanMenu | 'absent' | 'unreadable' {
  const r = parsePlanMenu(io.read());
  return r.status === 'ready' ? r.menu : r.status;
}

async function waitFor(io: PlanDriverIO, ms: number, ok: (m: PlanMenu | 'absent' | 'unreadable') => boolean): Promise<boolean> {
  const end = io.now() + ms;
  for (;;) {
    if (ok(readMenu(io))) return true;
    if (io.now() >= end) return false;
    await io.settle(80);
  }
}

async function waitGone(io: PlanDriverIO, ms: number, stillOurs: (m: PlanMenu) => boolean): Promise<boolean> {
  const end = io.now() + ms;
  let goneSince: number | null = null;
  for (;;) {
    const m = readMenu(io);
    const gone = m === 'absent' || (typeof m === 'object' && !stillOurs(m));
    if (gone) {
      goneSince ??= io.now();
      if (io.now() - goneSince >= PLAN_TIMING.goneForMs) return true;
    } else {
      goneSince = null;
    }
    if (io.now() >= end) return false;
    await io.settle(80);
  }
}

export async function answerPlanMenu(
  expectedSignature: string,
  answer: PlanAnswer,
  io: PlanDriverIO,
): Promise<PlanAnswerResult> {
  const fail = (reason: PlanAnswerFailure, typed: boolean): PlanAnswerResult => ({ ok: false, reason, typed });

  const start = readMenu(io);
  if (start === 'absent') return fail('menu-gone', false);
  if (start === 'unreadable' || start.signature !== expectedSignature) return fail('menu-changed', false);
  const sig = start.signature;
  const ours = (m: PlanMenu) => m.signature === sig;

  if (answer.kind === 'reject') {
    io.write('\u001b');
    return (await waitGone(io, PLAN_TIMING.leaveMs, ours)) ? { ok: true } : fail('not-taken', true);
  }

  const fb = feedbackOption(start);

  // parsePlanMenu rejects menus with rows 10+, so every row typed is one digit.

  if (answer.kind === 'choice') {
    const row = start.options.find((o) => o.number === answer.number);
    if (!row || row.kind !== 'choice' || row.label !== answer.label) return fail('menu-changed', false);
    if (start.selectedNumber === fb.number) {
      // Cursor in the text box: step off, or the digit is typed into it.
      io.write(UP);
      const moved = await waitFor(io, PLAN_TIMING.reactMs, (m) => typeof m === 'object' && ours(m) && m.selectedNumber !== fb.number);
      if (!moved) return fail('not-taken', true);
    }
    const now = readMenu(io);
    if (typeof now !== 'object' || !ours(now)) return fail('menu-changed', start.selectedNumber === fb.number);
    if (now.selectedNumber === fb.number) return fail('not-taken', true);
    io.write(String(answer.number));
    return (await waitGone(io, PLAN_TIMING.leaveMs, ours)) ? { ok: true } : fail('not-taken', true);
  }

  const text = sanitizeFeedback(answer.text).slice(0, PLAN_TIMING.maxFeedback);
  if (!text) return fail('menu-changed', false);
  if (start.feedbackDraft) return fail('draft-in-terminal', false);
  if (start.selectedNumber !== fb.number) {
    // The feedback row's digit focuses the box; empty, it cannot submit.
    io.write(String(fb.number));
    const focused = await waitFor(io, PLAN_TIMING.reactMs, (m) => typeof m === 'object' && ours(m) && m.selectedNumber === fb.number);
    if (!focused) return fail('not-taken', true);
  }
  const box = readMenu(io);
  if (typeof box !== 'object' || !ours(box) || box.selectedNumber !== fb.number) return fail('menu-changed', true);
  if (box.feedbackDraft) return fail('draft-in-terminal', true);

  const chunks = feedbackChunks(text);
  for (let i = 0; i < chunks.length; i++) {
    io.write(chunks[i]);
    if (i + 1 < chunks.length) await io.settle(15);
  }
  const echoed = await waitFor(io, PLAN_TIMING.reactMs + text.length * 2, (m) =>
    typeof m === 'object' && ours(m) && m.selectedNumber === fb.number && same(m.feedbackDraft, text));
  if (!echoed) return fail('text-mismatch', true);

  const last = readMenu(io);
  if (typeof last !== 'object' || !ours(last) || last.selectedNumber !== fb.number || !same(last.feedbackDraft, text)) {
    return fail('text-mismatch', true);
  }
  io.write('\r');
  // Gone also covers our text leaving the box while a replanned menu draws.
  const took = await waitGone(io, PLAN_TIMING.leaveMs, (m) => ours(m) && same(m.feedbackDraft, text));
  return took ? { ok: true } : fail('not-taken', true);
}
