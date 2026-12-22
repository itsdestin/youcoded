// background-status.ts — what the phone shows while the app is off screen: a live "working / waiting / done" count and a
// "<session> needs you" alert, both worked out from the sessions' summaries the backend already keeps.
//
// WHY (Android background notifications, owner decision 2026-11-01): leaving the app used to leave only a permanent "Your assistant is
// running". The backend already knows each session's state (session-record.ts summaries), so it decides; the phone only displays what
// the host call 'status' hands it (Kotlin never works out counts). Electron-free like session-record.ts.
import type { SessionSummary } from '../shared/session-summary-types';

interface NeedsYou { sessionId: string; name: string; text: string }
export interface BackgroundStatus {
  /** The line under "YouCoded": only the non-zero parts, or "Ready". */
  text: string;
  working: number;
  waiting: number;
  done: number;
  /** Sessions with a question or approval waiting, newest knowledge first as the summaries list them. */
  needs: NeedsYou[];
}

/** What a waiting conversation wants. WHY not always the ask: a notice in Claude Code's terminal, a failed start, the Browser's card and the
 *  assistant's own "Needs your answer" (card #232) have none, and "your approval" would be wrong for them. */
export function describeWait(ask: unknown, summary: SessionSummary | undefined): string {
  if (ask || !summary) return describeAsk(ask);
  if (summary.haltedCount || summary.attention === 'stalled') return summary.awaitingCount > 0 && summary.note ? summary.note : 'Waiting for you';
  return 'Waiting for your password'; // the only red left that is not in the asks
}

/** One short line saying what a permission/question ask wants (the notification body). */
export function describeAsk(event: unknown): string {
  const payload = (event as { payload?: Record<string, any> } | null)?.payload ?? {};
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const input = (payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}) as Record<string, any>;
  let text = '';
  if (tool === 'AskUserQuestion') {
    const q = Array.isArray(input.questions) ? input.questions[0] : null;
    text = typeof q?.question === 'string' ? q.question : 'Has a question for you';
  } else if (typeof input.command === 'string') text = `Wants to run: ${input.command}`;
  // WHY: Windows paths use backslashes; split on both so only the file name shows.
  else if (typeof input.file_path === 'string') text = `Wants to change ${input.file_path.split(/[\\/]/).pop()}`;
  else if (tool) text = `Wants to use ${tool}`;
  else text = 'Waiting for your approval';
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function statusText(working: number, waiting: number, done: number): string {
  const parts: string[] = [];
  if (working) parts.push(`${working} working`);
  if (waiting) parts.push(`${waiting} waiting for you`);
  if (done) parts.push(`${done} done`);
  return parts.length ? parts.join(' · ') : 'Ready';
}

/**
 * Turns summaries into the status. "Done" is the same answer as the app's blue light (`ready`, reply-attention.ts), so the notification
 * and the list never disagree (card #232); a reply still running something in the background counts as working, as its green light says.
 */
export function backgroundStatus(input: {
  summaries: Record<string, SessionSummary>;
  nameOf(sessionId: string): string;
  askTextOf(sessionId: string): string;
}): BackgroundStatus {
  let working = 0, waiting = 0, done = 0;
  const needs: NeedsYou[] = [];
  for (const [id, s] of Object.entries(input.summaries)) {
    if (s.awaitingCount > 0 || s.attention === 'stalled') { // red in the list
      waiting++;
      needs.push({ sessionId: id, name: input.nameOf(id), text: input.askTextOf(id) });
    } else if (s.working || s.holding) working++;
    else if (s.ready) done++;
  }
  return { text: statusText(working, waiting, done), working, waiting, done, needs };
}

export interface BackgroundStatusOptions {
  records: {
    summaries(): Record<string, SessionSummary>;
    openAsks(sessionId: string): unknown[];
    addSummaryListener(l: (id: string) => void): () => void;
  };
  nameOf(sessionId: string): string;
  /** Sends the status to the phone (host call 'status'). */
  send(status: BackgroundStatus): void;
  debounceMs?: number;
}

export interface BackgroundStatusHandle { refresh(): void; stop(): void }

export function startBackgroundStatus(opts: BackgroundStatusOptions): BackgroundStatusHandle {
  let last = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const run = (): void => {
    timer = null;
    if (stopped) return;
    const summaries = opts.records.summaries();
    const status = backgroundStatus({
      summaries, nameOf: opts.nameOf,
      askTextOf: (id) => describeWait(opts.records.openAsks(id)[0], summaries[id]),
    });
    const key = JSON.stringify(status);
    if (key === last) return; // nothing a notification shows changed
    last = key;
    opts.send(status);
  };
  // WHY debounce: a turn ending closes several things at once; the notification should update once, not flicker.
  const schedule = (): void => { if (!stopped && !timer) { timer = setTimeout(run, opts.debounceMs ?? 300); timer.unref?.(); } };
  const off = opts.records.addSummaryListener(schedule);
  schedule();
  return {
    refresh: schedule,
    stop() { stopped = true; if (timer) clearTimeout(timer); off(); },
  };
}
