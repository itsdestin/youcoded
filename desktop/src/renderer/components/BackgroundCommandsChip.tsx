import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { useBackgroundCommands } from '../hooks/useBackgroundCommands';
import { useChunkedReveal } from '../hooks/use-chunked-reveal';
import { summarizeBackgroundCommands, type BackgroundCommand } from '../state/background-commands';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, Pill, SectionLabel, Tooltip } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { CheckIcon, CommandsIcon, FailIcon, StoppedIcon } from './Icons';
import { useElapsed } from '../hooks/useElapsed';
import { STOP_REASON } from './tool-views/CommandView';
import { jumpToCard } from './SpecialistsChip';
import { useScreenOpen } from '../shoot-mode';

/**
 * The Background chip and popup: every command or watcher this conversation left
 * running. Chip shaped like the Subagents chip, popup like Open tasks. Data is
 * the same record the cards settle from (state/background-commands.ts).
 */
export default function BackgroundCommandsChip({ sessionId }: { sessionId: string | null | undefined }) {
  const commands = useBackgroundCommands(sessionId ?? undefined);
  const [open, setOpen] = useState(false);
  useScreenOpen('chat/background', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  const counts = useMemo(() => summarizeBackgroundCommands(commands), [commands]);
  if (counts.total === 0) return null;

  // A stop is not a failure, so never the red mark.
  const parts = [
    counts.running > 0 ? `${counts.running} running` : null,
    counts.failed > 0 ? `${counts.failed} failed` : null,
  ].filter(Boolean).join(', ');
  const tooltip = parts ? `Background commands: ${parts} — click to see them` : 'Background commands finished — click to see them';
  // One icon, then words, never bare numbers: while anything runs only that count,
  // then failures, else just the noun (no finished count).
  const label = counts.running > 0
    ? `${counts.running} ${counts.running === 1 ? 'Command' : 'Commands'}`
    : counts.failed > 0 ? `${counts.failed} failed` : 'Commands';

  return (
    <>
      <Tooltip text={tooltip}>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border cursor-pointer hover:brightness-125 transition-colors"
        style={{ backgroundColor: 'var(--inset)', color: 'var(--fg-muted)', borderColor: 'var(--edge-dim)' }}
        aria-label={tooltip}
        data-testid="background-chip"
      >
        {counts.running > 0 ? <BrailleSpinner size="xs" />
          : counts.failed > 0 ? <FailIcon className="w-3 h-3" />
          : <CommandsIcon className="w-3 h-3" />}
        <span>{label}</span>
      </button>
      </Tooltip>
      {open && (
        <BackgroundCommandsPopup
          commands={commands}
          sessionId={sessionId ?? undefined}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function BackgroundCommandsPopup({ commands, sessionId, onClose }: {
  commands: BackgroundCommand[];
  sessionId?: string;
  onClose: () => void;
}) {
  const counts = summarizeBackgroundCommands(commands);
  // Running oldest first; finished newest first.
  const running = commands.filter(c => c.status === 'running');
  const ended = useMemo(() => commands.filter(c => c.status !== 'running').reverse(), [commands]);
  // Only the first 50 finished rows until scrolled. Observed against the window:
  // the popup body is what scrolls.
  const viewportRoot = useRef<HTMLElement | null>(null);
  const { visible: endedVisible, hasMore, sentinelRef } = useChunkedReveal(ended, { resetKey: sessionId ?? '', rootRef: viewportRoot });
  const subtitle = [
    counts.running > 0 ? `${counts.running} running` : null,
    counts.failed > 0 ? `${counts.failed} failed` : null,
  ].filter(Boolean).join(' · ');
  const jump = useCallback((toolUseId: string) => { jumpToCard(toolUseId); onClose(); }, [onClose]);

  return (
    <Dialog screen="chat/background" open onClose={onClose} title="Background commands" subtitle={subtitle} size="panel">
      <div className="space-y-4">
        {running.length > 0 && (
          <section>
            <SectionLabel className="mb-2">Running</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3`}>
              <ul className="flex flex-col gap-2" aria-label="Running commands">
                {running.map(c => <CommandRow key={c.id} c={c} sessionId={sessionId} onJump={jump} />)}
              </ul>
            </div>
          </section>
        )}
        {ended.length > 0 && (
          <section>
            <SectionLabel className="mb-2">Finished</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3`}>
              <ul className="flex flex-col gap-2" aria-label="Finished commands">
                {endedVisible.map(c => <CommandRow key={c.id} c={c} sessionId={sessionId} onJump={jump} />)}
              </ul>
              {hasMore && <div ref={sentinelRef} aria-hidden className="h-px" />}
            </div>
          </section>
        )}
      </div>
    </Dialog>
  );
}

/** How a finished command ended, in words — the same words its card uses (ToolBody ShellView). */
function endedLine(c: BackgroundCommand, ranFor: string): string {
  const after = ranFor ? ` after ${ranFor}` : '';
  if (c.signal) return `Ended by ${c.signal}${after}`;
  if (c.exitUnknown) return 'Ended while the app was closed · exit code unknown';
  if (c.status === 'stopped') {
    // Native knows who stopped it.
    if (c.provider === 'native' && c.stopReason && c.stopReason in STOP_REASON) {
      return `${STOP_REASON[c.stopReason as keyof typeof STOP_REASON]}${after}`;
    }
    return ranFor ? `Ran ${ranFor}` : '';
  }
  if (c.exitCode != null) return `Exit code ${c.exitCode}${ranFor ? ` · ran ${ranFor}` : ''}`;
  return ranFor ? `Ran ${ranFor}` : '';
}

const CommandRow = memo(function CommandRow({ c, sessionId, onJump }: {
  c: BackgroundCommand;
  sessionId?: string;
  onJump: (toolUseId: string) => void;
}) {
  const running = c.status === 'running';
  const elapsed = useElapsed(c.startedAt, running ? undefined : c.endedAt);
  const [stopping, setStopping] = useState(false);
  // Stop only for a native shell the app still owns; elsewhere the button would
  // do nothing (Claude Code, a record kept over a restart, viewOnly).
  const canStop = running && c.provider === 'native' && !!c.shellId && !c.maybeStillRunning && !c.viewOnly && !!sessionId;
  const stop = async () => {
    if (!canStop) return;
    setStopping(true);
    try {
      const r = await window.claude.native.killShell(sessionId!, c.shellId!);
      // A refusal must not leave "Stopping…" up.
      if (!r.ok) setStopping(false);
    } catch (err) { console.error('KillShell failed:', err); setStopping(false); }
  };

  // The pill says the state, so add only what it can't.
  const facts: string[] = [];
  if (c.kind === 'watcher' && !running) facts.push('Watcher');
  if (c.ownerHelper) facts.push('Started by a specialist');
  if (running) {
    if (c.maybeStillRunning) facts.push('It ended while the app was closed and may still be running');
    else if (elapsed) facts.push(`For ${elapsed}`);
  } else {
    const line = endedLine(c, elapsed);
    if (line) facts.push(line);
  }
  // The full command under the name, only when the name is the call's own description.
  const showCommand = !!c.command && c.command.split('\n')[0] !== c.label;
  const target = c.ownerHelper?.toolUseId ?? c.toolUseId;

  return (
    // Header line: name, status at right on the text baseline, details below.
    <li className={`${CARD_LEVEL_2} px-3 pt-2.5 pb-2 space-y-0.5`} data-testid={`background-row-${c.id}`}>
      <div className="flex items-baseline gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          {/* The name links to its card. */}
          {c.cardNotLoaded ? <span className="text-xs font-medium text-fg break-words">{c.label}</span> : (
          <Tooltip text={c.ownerHelper ? "Show the specialist that started this" : 'Show this command in the conversation'}>
          <button
            type="button"
            onClick={() => onJump(target)}
            className="text-xs font-medium text-fg text-left align-baseline underline decoration-dotted decoration-fg-muted underline-offset-2 hover:decoration-fg break-words"
          >
            {c.label}
          </button>
          </Tooltip>
          )}
        </div>
        <div className="shrink-0 flex items-center gap-1.5">
          <StatusPill c={c} />
          {/* Stop is a small symbol after the Running label. */}
          {canStop && (
            <Tooltip text="Stop this command">
              <Button size="icon-sm" variant="ghost" aria-label={stopping ? 'Stopping…' : 'Stop'} disabled={stopping} onClick={stop}>
                <StoppedIcon className="w-4 h-4" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {showCommand && <Tooltip text={c.command ?? ''}>
        <div className="text-2xs font-mono text-fg-dim truncate">{c.command}</div>
      </Tooltip>}
      <div className="text-2xs text-fg-muted">{facts.join(' · ')}</div>
    </li>
  );
});

/** The one word for a row's state — the Subagents popup's pills, words in the text colour. */
function StatusPill({ c }: { c: BackgroundCommand }) {
  if (c.status === 'running') {
    if (c.maybeStillRunning) return <Pill tone="warning">May be running</Pill>;
    return <Pill tone="ok" dot>{c.kind === 'watcher' ? 'Watching' : 'Running'}</Pill>;
  }
  if (c.status === 'failed') return <Pill tone="danger" className="gap-1"><FailIcon className="w-3 h-3" />Failed</Pill>;
  if (c.status === 'stopped') return <Pill tone="neutral" className="gap-1"><StoppedIcon className="w-3 h-3" />Stopped</Pill>;
  return <Pill tone="neutral" className="gap-1"><CheckIcon className="w-3 h-3" />Finished</Pill>;
}
