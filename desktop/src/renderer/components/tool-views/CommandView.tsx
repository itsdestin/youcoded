// An opened command: its parts on numbered lines, then its output as one more line that opens.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ShellRunView, ToolCallState } from '../../../shared/types';
import { commandLines } from '../../../shared/command-lines';
import { declinedNote } from '../../../shared/declined-result';
import { checkStopReason, notRunKind } from '../../../shared/tool-result-words';
import { useCardOpen } from '../../hooks/useExpandAllToggle';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { useElapsed } from '../../hooks/useElapsed';
import { shellEndKind, shellFacts } from '../../state/native-run-facts';
import { announceFailed } from '../../utils/announce';
import { asString } from '../../utils/tool-input';
import { didNotRun } from '../../utils/tool-outcome';
import { ShellText } from '../ask-card/ShellText';
import { CopyButton } from '../CopyButton';
import { FILE_BOX_CHUNK } from '../diff/UnifiedDiff';
import { ChevronIcon } from '../Icons';
import { AdminRefusedNote } from '../permissions/AdminRefusedNote';
import { Button, Pill, StatusStrip, Tooltip } from '../ui';

/** Why a background command stopped. 'assistant' is the model's KillShell. */
export const STOP_REASON: Record<NonNullable<ShellRunView['stopReason']>, string> = {
  user: 'Stopped by you',
  assistant: 'Stopped by the assistant',
  'conversation-closed': 'Stopped when the conversation closed',
  'app-quit': 'Stopped when the app quit',
};

/** The final state of each redrawn progress line ("\r42%…\r91%…"). A return at the END is a Windows line ending. */
export function stripCarriageReturns(s: string): string {
  return s.split('\n').map((line) => line.replace(/\r+$/, '').split('\r').pop() ?? '').join('\n');
}

const ERROR_LINE = /\b(?:error|errors|fatal|exception|traceback|panic(?:ked)?|failed|failure|cannot|can't|could not|not found|no such file|denied|refused|unrecognized|invalid)\b|^E\s|npm ERR!|✗|✘|×/i;
/** "0 errors", "no failures": the opposite of one. */
const NO_ERROR = /\b(?:0|no|without) (?:errors?|failures?|failed)\b/i;
const TRACE = /^\s+(?:at |File "|\^|\|)/;

/** Which lines of a FAILED command's output say what went wrong, their stack lines included. */
export function errorLines(lines: readonly string[]): Set<number> {
  const found = new Set<number>();
  lines.forEach((line, i) => {
    if ((ERROR_LINE.test(line) && !NO_ERROR.test(line)) || (found.has(i - 1) && TRACE.test(line))) found.add(i);
  });
  // A short answer that names no error is the error.
  if (found.size === 0 && lines.length <= 3) lines.forEach((_l, i) => found.add(i));
  return found;
}

function Line({ mark, children }: { mark: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-2.5">
      <span className="step-gutter text-fg-muted select-none" aria-hidden="true">{mark}</span>
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{children}</div>
    </div>
  );
}

function Output({ id, text, live, failed }: { id: string; text: string; live: boolean; failed: boolean }) {
  const [open, toggle] = useCardOpen(`output:${id}`, live);
  const lines = useMemo(() => text.replace(/\n+$/, '').split('\n'), [text]);
  const errors = useMemo(() => (failed && open ? errorLines(lines) : new Set<number>()), [failed, open, lines]);
  const firstError = errors.size ? Math.min(...errors) : 0;
  const boxRef = useRef<HTMLDivElement>(null);
  // What scrolls: the opened step as a whole, else the output itself.
  const scrollerRef = useRef<HTMLElement>(null);
  const placeRef = useRef(0);
  const setBox = useCallback((el: HTMLDivElement | null) => {
    boxRef.current = el;
    scrollerRef.current = el && (el.closest<HTMLElement>(':is(.step-box, .step-open) .step-body') ?? el);
  }, []);
  const reveal = useChunkedReveal(lines, { resetKey: open ? 'open' : 'closed', rootRef: scrollerRef, active: open, chunk: FILE_BOX_CHUNK, firstChunk: Math.min(Math.max(FILE_BOX_CHUNK, firstError + 50), 2000) });
  // Undoes useChunkedReveal's scroll to the top, which would hide the row just pressed; then opens where it went wrong.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const line = boxRef.current?.querySelector<HTMLElement>('[data-error]');
    if (scroller && open && scroller !== boxRef.current) scroller.scrollTop = placeRef.current;
    if (scroller && line && firstError > 5) scroller.scrollTop += line.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 2;
  }, [firstError, open]);
  const count = `${lines.length.toLocaleString()} ${lines.length === 1 ? 'line' : 'lines'} of output`;
  return (
    <>
      <button type="button" onClick={(e) => { placeRef.current = e.currentTarget.closest('.step-body')?.scrollTop ?? 0; toggle(); }} aria-expanded={open} className="flex gap-2.5 w-full text-left text-fg-dim hover:text-fg">
        <span className="step-gutter select-none" aria-hidden="true">#</span>
        <span className="inline-flex items-center gap-1.5">{live ? `${count} so far` : count} <ChevronIcon className="w-3 h-3" expanded={open} /></span>
      </button>
      {open && (
        <div ref={setBox} className="step-output scroll-mask-y overflow-y-auto" tabIndex={0} data-testid="command-output">
          {reveal.visible.map((line, i) => (
            <div key={i} className={`step-output-line whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${errors.has(i) ? 'text-fg' : 'text-fg-dim'}`} data-error={errors.has(i) || undefined}>{line || ' '}</div>
          ))}
          {reveal.hasMore && <div ref={reveal.sentinelRef} data-reveal-sentinel className="h-px" aria-hidden />}
        </div>
      )}
    </>
  );
}

/** How a background command ended; a plain one says it in the row's own label. */
function endedText(tool: ToolCallState, run: ShellRunView, elapsed: string): { text: string; tone: 'neutral' | 'warning' | 'danger' } {
  const facts = shellFacts(run);
  const after = elapsed ? ` · after ${elapsed}` : '';
  if (facts.maybeStillRunning) return { text: 'May still be running. It ended while the app was closed.', tone: 'warning' };
  if (run.status === 'stopped') return { text: `${STOP_REASON[run.stopReason ?? 'user']}${after}`, tone: 'warning' };
  if (facts.signal) return { text: `Ended by ${facts.signal}${after}`, tone: 'warning' };
  if (facts.exitUnknown) return { text: 'Ended · exit code unknown', tone: 'warning' };
  return { text: `Exit ${run.exitCode ?? '?'}${elapsed ? ` · ${elapsed}` : ''}`, tone: run.exitCode === 0 ? 'neutral' : 'danger' };
}

export function CommandView({ tool, sessionId }: { tool: ToolCallState; sessionId?: string }) {
  const command = asString(tool.input.command);
  const run = tool.shellRun;
  const refused = notRunKind(tool.error) === 'refused';
  const checked = checkStopReason(tool.error);
  const stopped = notRunKind(tool.error) === 'stopped';
  const failed = (tool.status === 'failed' && !refused && checked === null && !stopped) || (run ? shellEndKind(run) === 'failed' : false);
  // The launch receipt is not a background command's output; its own record is.
  const output = useMemo(() => {
    if (refused || checked !== null) return '';
    const error = stopped ? (tool.error ?? '').replace(/^Canceled: the user [^.\n]*\./, '').replace(/\[cwd: [^\n]*\]\s*$/, '').trim() : tool.error;
    const own = run ? [run.tail, error] : [tool.response, stopped && error === tool.error ? '' : error];
    return stripCarriageReturns(own.filter(Boolean).join('\n'));
  }, [refused, checked, stopped, run, tool.response, tool.error]);
  const parts = useMemo(() => commandLines(command), [command]);
  const elapsed = useElapsed(run?.startedAt || undefined, run?.endedAt);
  const [stopping, setStopping] = useState(false);
  const stop = useCallback(async () => {
    if (!run || !sessionId) return;
    setStopping(true);
    try {
      const r = await window.claude.native.killShell(sessionId, run.shellId);
      // A refusal (already ended, unknown id) must not leave "Stopping…" up forever, and is not a failure to announce.
      if (!r.ok) setStopping(false);
    } catch (err) { announceFailed('stop this task', err); setStopping(false); }
  }, [run, sessionId]);
  const ended = run && run.status !== 'running' ? endedText(tool, run, elapsed) : null;
  const note = refused ? declinedNote(tool.error) : null;
  const finished = tool.status === 'complete' || tool.status === 'failed';

  return (
    <div className="space-y-2">
      <AdminRefusedNote tool={tool} />
      <div className="step-code relative group text-fg">
        {parts.map((part, i) => (
          <Fragment key={i}>{(refused || checked !== null) && parts.length === 1 ? <ShellText text={part} /> : <Line mark={i + 1}>{part ? <ShellText text={part} /> : <i className="text-fg-muted">(no command)</i>}</Line>}</Fragment>
        ))}
        {output ? <Output id={`${sessionId ?? ''}:${tool.toolUseId}`} text={output} live={run?.status === 'running'} failed={failed} />
          : finished && !refused && !stopped && !didNotRun(tool) && (!run || ended) && <Line mark="#"><span className="text-fg-dim">No output</span></Line>}
        {command && <div className="absolute top-0 right-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 touch-reveal transition-opacity"><CopyButton text={command} /></div>}
      </div>
      {refused && <div className="text-xs text-fg-2">{note ? `You wrote: “${note}”` : 'You said no, so this did not run.'}</div>}
      {checked !== null && <div className="text-xs text-fg-2">Full auto blocked this, so it didn’t run.{checked && ` ${checked}`}</div>}
      {stopped && <div className="text-xs text-fg-muted">You stopped this.</div>}
      {/* An admin run's strip is on the row itself (AdminRunStrip), so it is not drawn twice. */}
      {run?.status === 'running' && !run.admin && (
        <StatusStrip
          tone="busy"
          detail={run.detached ? 'Hit its time limit and kept running in the background — you\'ll be told when it finishes.' : 'The assistant carries on meanwhile and is told when it finishes.'}
          // Shown from disk while its chat is not live here: the computer would refuse a Stop.
          action={run.viewOnly ? undefined : <Button size="sm" variant="danger-outline" disabled={stopping} onClick={stop}>{stopping ? 'Stopping…' : 'Stop'}</Button>}
        >
          Running in the background{elapsed ? ` · ${elapsed}` : ''}
        </StatusStrip>
      )}
      {ended && <div className="flex flex-wrap gap-1.5"><Pill>{run?.detached ? 'Moved to background at its time limit' : 'Background'}</Pill><Pill tone={ended.tone}>{ended.text}</Pill></div>}
      {run?.logPath && <Tooltip text={run.logPath}><div className="text-3xs text-fg-muted font-mono truncate">Full log: {run.logPath}</div></Tooltip>}
    </div>
  );
}
