// Answers a Claude Code menu whose options carry no printed number (startup dialogs: folder
// trust, bypass-permissions, MCP approval), where a typed digit does nothing and a wrong
// Enter can switch off approvals. So nothing is typed blind:
//   - before the first key, the screen must show the same option set as the card;
//   - one arrow per write, each confirmed on screen before the next (menus wrap);
//   - Enter is its own write (Claude Code drops arrows sharing one and confirms the
//     highlighted row), only with the cursor seen on the target label;
//   - success = that menu left the screen and stayed gone.
// Same IO contract as plan-menu-driver.ts.

import { parseInkSelect, type ParsedMenu } from '../../shared/ink-select-parser';
import type { PlanDriverIO } from './plan-menu-driver';

export type InkMenuIO = PlanDriverIO & {
  /** Lets the driver tell "redrew after our Enter" from "nothing happened". */
  outputCount?(): number;
};

type InkMenuFailure =
  | 'menu-changed'
  | 'menu-gone'
  /** A key was typed but the screen did not react as expected. */
  | 'not-taken';

export type InkMenuResult = { ok: true } | { ok: false; reason: InkMenuFailure; typed: boolean };

export const INK_MENU_TIMING = {
  reactMs: 3000,
  goneForMs: 400,
  /** No output for this long = settled, before Enter. */
  quietMs: 150,
  leaveMs: 6000,
};

const DOWN = '\u001b[B';
const UP = '\u001b[A';

function readMenu(io: InkMenuIO): ParsedMenu | null {
  const screen = io.read();
  return screen ? parseInkSelect(screen) : null;
}

/** Tells apart two dialogs offering the same options. */
function questionOf(m: ParsedMenu): string {
  return `${m.heading ?? ''}\u241f${m.description ?? ''}`;
}

async function waitFor(io: InkMenuIO, ms: number, ok: () => boolean): Promise<boolean> {
  const end = io.now() + ms;
  for (;;) {
    if (ok()) return true;
    if (io.now() >= end) return false;
    await io.settle(80);
  }
}

/** Picks option `index` of the menu with option set `signature`, confirming its label on
 *  screen. Each check has its own pinning test in tests/startup-dialogs.test.ts. */
export async function answerInkMenu(
  pick: { signature: string; index: number; label: string },
  io: InkMenuIO,
): Promise<InkMenuResult> {
  const fail = (reason: InkMenuFailure, typed: boolean): InkMenuResult => ({ ok: false, reason, typed });

  const start = readMenu(io);
  if (!start) return fail('menu-gone', false);
  // A different option set is refused by the `ours` check below, before any key.
  if (start.options[pick.index] !== pick.label) return fail('menu-changed', false);
  // Same options AND same question.
  const question = questionOf(start);
  const ours = (m: ParsedMenu | null): m is ParsedMenu =>
    !!m && m.signature === pick.signature && questionOf(m) === question;

  let typed = false;
  // At most one lap.
  for (let step = 0; step <= start.options.length; step++) {
    const now = readMenu(io);
    // The screen may have changed since the last confirmed move.
    if (!now) return fail('menu-gone', typed);
    if (!ours(now)) return fail('menu-changed', typed);
    if (now.selectedIndex === pick.index) break;
    if (step === start.options.length) return fail('not-taken', typed);
    const from = now.selectedIndex;
    // Exactly one row toward the target; anything else is not our move.
    const expected = pick.index > from ? from + 1 : from - 1;
    io.write(pick.index > from ? DOWN : UP);
    typed = true;
    const moved = await waitFor(io, INK_MENU_TIMING.reactMs, () => {
      const m = readMenu(io);
      // A different menu with the cursor on the expected row is not a confirmed move.
      if (!ours(m)) return false;
      return m.selectedIndex === expected;
    });
    if (!moved) return fail('not-taken', true);
  }

  // Enter only after the screen goes quiet, so a late redraw of the last arrow is never read
  // as Claude Code reacting to the Enter.
  if (io.outputCount) {
    const quietEnd = io.now() + INK_MENU_TIMING.reactMs;
    for (;;) {
      const c = io.outputCount();
      await io.settle(INK_MENU_TIMING.quietMs);
      if (io.outputCount() === c || io.now() >= quietEnd) break;
    }
  }
  const outputBefore = io.outputCount?.() ?? 0;
  io.write('\r');

  // Answered = this dialog stays off screen for goneForMs. Exception: the screen redrew after
  // our Enter and an identical dialog is there: Ink always acts on an Enter that arrives, so
  // it is the next dialog (the detector gives it a fresh card). The redraw is the evidence,
  // not the cursor, whose default row may match ours.
  const end = io.now() + INK_MENU_TIMING.leaveMs;
  let goneSince: number | null = null;
  for (;;) {
    const m = readMenu(io);
    if (!ours(m)) {
      goneSince ??= io.now();
      if (io.now() - goneSince >= INK_MENU_TIMING.goneForMs) return { ok: true };
    } else {
      goneSince = null;
      if (io.outputCount && io.outputCount() > outputBefore) return { ok: true };
    }
    if (io.now() >= end) return fail('not-taken', true);
    await io.settle(80);
  }
}
