// workflow-stop-driver.ts — stop one running Claude Code workflow the way a person would: open /workflows, press x on it, close.
//
// WHY (Destin, 2026-12-08, deck cc-workflows-messaging A-6, C-2, C-3): Claude Code offers no other way to stop a workflow, so
// the card's Stop button drives its own screen. Nothing is typed blind (same discipline as state/ink-menu-driver.ts):
//   • it starts only when Claude Code's message box is on screen and EMPTY (text there would be sent with the command);
//   • "/workflows" goes first and Enter only once the box shows exactly that, as its own write (pty-io.md);
//   • x is pressed only on the run named on the card: on its own page (one run) or on its row of the list (several), the
//     cursor moved one arrow at a time, each move seen on screen first;
//   • Esc is pressed only while that screen is still showing, so it can never interrupt Claude's reply.
// Measured on Claude Code 2.1.340 (rig: test-conpty fake API): x stops at once with no question of its own; the run's page
// says "· stopped", its list row turns ✘. Layout in docs/cc-dependencies.md → Workflows.

export interface WorkflowStopIO {
  /** The session's visible screen text, or null when there is none. */
  read(): string | null;
  write(data: string): void;
  /** Wait about this long (the next screen update may come sooner; callers poll). */
  sleep(ms: number): Promise<void>;
  now(): number;
}

type WorkflowStopFailure =
  /** Something else holds the keyboard, or the message box has text in it. Nothing typed. */
  | 'busy'
  /** The workflow screen did not open, or this run was not on it. */
  | 'not-found'
  /** A key was typed but Claude Code did not react as expected. */
  | 'not-taken';
export type WorkflowStopResult = { ok: true } | { ok: false; reason: WorkflowStopFailure; typed: boolean };

const WORKFLOW_STOP_TIMING = { reactMs: 3000, openMs: 5000, pollMs: 50 };

const ESC = '\u001b';
const BACKSPACE = '\u007f';
const COMMAND = '/workflows';
const DOWN = '\u001b[B';
const UP = '\u001b[A';

/** The message box's text: the `❯` line between the two rules nearest the bottom, or null when it is not on screen. */
export function messageBoxText(screen: string): string | null {
  const lines = screen.split('\n');
  for (let i = lines.length - 1; i > 0; i--) {
    if (!/^─{20,}\s*$/.test(lines[i])) continue;
    // Bottom rule found: the box is the line(s) above it up to the top rule.
    for (let j = i - 1; j >= 0 && i - j <= 12; j--) {
      if (/^─{20,}\s*$/.test(lines[j])) {
        const box = lines.slice(j + 1, i);
        if (!box[0] || !/^❯/.test(box[0])) return null;
        return box.map((l, k) => (k === 0 ? l.replace(/^❯\s?/, '') : l)).join('\n').trim();
      }
    }
    return null;
  }
  return null;
}

/** One run's own page: its name (the line under the rule) and whether it reads stopped. */
export function readRunPage(screen: string): { name: string; stopped: boolean } | null {
  if (!/x to stop workflow|Enter to view · Esc to close/.test(screen) || !/╭ Phases/.test(screen)) return null;
  const lines = screen.split('\n');
  const phases = lines.findIndex((l) => /╭ Phases/.test(l));
  // Name, then description + counts, then a blank line, then the Phases box.
  const above = lines.slice(Math.max(0, phases - 5), phases).map((l) => l.trim()).filter(Boolean);
  const name = above.length >= 2 ? above[above.length - 2] : '';
  const counts = above[above.length - 1] ?? '';
  return { name, stopped: /·\s*stopped\s*$/.test(counts) || !/x to stop workflow/.test(screen) };
}

export interface RunRow { name: string; running: boolean; cursor: boolean }
/** The list of runs (several at once): each row's name, whether it still runs (●) and where the cursor is. */
export function readRunList(screen: string): RunRow[] | null {
  const lines = screen.split('\n');
  const head = lines.findIndex((l) => /^\s*Dynamic workflows\s*$/.test(l));
  // The hint line loses "x to stop" once no run is left running (2.1.340), so the list is known by its title and "Esc to close".
  if (head === -1 || !/Esc to close/.test(screen)) return null;
  const rows: RunRow[] = [];
  for (const l of lines.slice(head + 1)) {
    const m = /^\s*(❯)?\s*([●✘✔✓◯◌⏸])\s+(\S+)\s{2,}/.exec(l);
    if (m) rows.push({ cursor: !!m[1], running: m[2] === '●' || m[2] === '⏸', name: m[3] });
    else if (/to navigate/.test(l)) break;
  }
  return rows.length ? rows : null;
}

async function waitFor(io: WorkflowStopIO, ms: number, ok: (screen: string) => boolean): Promise<boolean> {
  const end = io.now() + ms;
  for (;;) {
    const s = io.read();
    if (s !== null && ok(s)) return true;
    if (io.now() >= end) return false;
    await io.sleep(WORKFLOW_STOP_TIMING.pollMs);
  }
}

const dialogUp = (s: string) => readRunPage(s) !== null || readRunList(s) !== null;

/** Close the workflow screen, only while it is showing (an Esc anywhere else would interrupt Claude). True once it is gone. */
async function close(io: WorkflowStopIO): Promise<boolean> {
  // A screen caught mid-redraw reads as neither page nor list: give it a moment to read again before deciding it is gone.
  if (!(await waitFor(io, WORKFLOW_STOP_TIMING.pollMs * 10, dialogUp))) return true;
  io.write(ESC);
  return waitFor(io, WORKFLOW_STOP_TIMING.reactMs, (x) => !dialogUp(x));
}

/** After a stop that worked: success only if the screen also closed, else the card would say "stopped" over an open screen. */
async function closeAfterStop(io: WorkflowStopIO, took: boolean): Promise<WorkflowStopResult> {
  const closed = await close(io);
  return took && closed ? { ok: true } : { ok: false, reason: 'not-taken', typed: true };
}

/**
 * WHY (review of 2026-12-09): when "/workflows" was typed but never sent, it must not stay in the person's message box, where
 * their next message would go out behind it. Waits a little for a late echo, then erases it, but only when the box holds
 * exactly the command: text the person typed meanwhile is theirs and is left alone.
 */
async function takeBackCommand(io: WorkflowStopIO): Promise<void> {
  if (!(await waitFor(io, WORKFLOW_STOP_TIMING.reactMs, (s) => messageBoxText(s) === COMMAND))) return;
  io.write(BACKSPACE.repeat(COMMAND.length));
  await waitFor(io, WORKFLOW_STOP_TIMING.reactMs, (s) => messageBoxText(s) === '');
}

/**
 * Stop the run named `name` (the script's meta name; Claude Code lists runs by it). Without a name only a lone run's page
 * is stopped: on a list there is no telling which is meant.
 */
export async function stopWorkflow(name: string | undefined, io: WorkflowStopIO): Promise<WorkflowStopResult> {
  const T = WORKFLOW_STOP_TIMING;
  const start = io.read();
  if (start === null || messageBoxText(start) !== '') return { ok: false, reason: 'busy', typed: false };
  io.write(COMMAND);
  if (!(await waitFor(io, T.reactMs, (s) => messageBoxText(s)?.startsWith(COMMAND) === true))) {
    await takeBackCommand(io);
    return { ok: false, reason: 'not-taken', typed: true };
  }
  // Only exactly the command: anything else typed in between would go with it.
  if (messageBoxText(io.read() ?? '') !== COMMAND) { await takeBackCommand(io); return { ok: false, reason: 'not-taken', typed: true }; }
  io.write('\r');
  if (!(await waitFor(io, T.openMs, dialogUp))) return { ok: false, reason: 'not-found', typed: true };

  const page = readRunPage(io.read() ?? '');
  if (page) {
    if (name && page.name !== name) { await close(io); return { ok: false, reason: 'not-found', typed: true }; }
    if (!page.stopped) {
      io.write('x');
      const took = await waitFor(io, T.reactMs, (s) => readRunPage(s)?.stopped === true);
      return closeAfterStop(io, took);
    }
    return closeAfterStop(io, true); // already stopped: nothing left to do but close
  }

  const list = readRunList(io.read() ?? '');
  const matches = list?.filter((r) => r.name === name && r.running) ?? [];
  if (!name || matches.length !== 1 || !list) { await close(io); return { ok: false, reason: 'not-found', typed: true }; }
  // Move the cursor one row per key, each move seen before the next.
  for (let guard = 0; guard < 40; guard++) {
    const rows = readRunList(io.read() ?? '');
    // WHY close: a list that briefly fails to read is still on screen, and the person's next keys would land in it.
    if (!rows) { await close(io); return { ok: false, reason: 'not-taken', typed: true }; }
    const at = rows.findIndex((r) => r.cursor);
    const target = rows.findIndex((r) => r.name === name && r.running);
    if (target === -1 || at === -1) { await close(io); return { ok: false, reason: 'not-found', typed: true }; }
    if (at === target) {
      io.write('x');
      const took = await waitFor(io, T.reactMs, (s) => {
        const r = readRunList(s)?.find((x) => x.name === name);
        return !!r && !r.running;
      });
      return closeAfterStop(io, took);
    }
    io.write(target > at ? DOWN : UP);
    const moved = await waitFor(io, T.reactMs, (s) => {
      const r = readRunList(s);
      return !!r && r.findIndex((x) => x.cursor) !== at;
    });
    if (!moved) { await close(io); return { ok: false, reason: 'not-taken', typed: true }; }
  }
  await close(io);
  return { ok: false, reason: 'not-taken', typed: true };
}
