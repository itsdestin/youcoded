import React, { useEffect } from 'react';
import { ToolCallState } from '../../shared/types';
import PendingAnswerNote from './PendingAnswerNote';
import { useSpecialistRunByChild } from '../hooks/useSpecialists';
import { hasNestedAsk } from '../utils/specialist-cards';
import { Pill, Tooltip } from './ui';
import { CheckIcon, FailIcon, QuestionIcon, ChevronIcon, NoteIcon, StoppedIcon, EndedIcon, ChatIcon } from './Icons';
import BrailleSpinner from './BrailleSpinner';
import ToolBody from './tool-views/ToolBody';
import { useCardOpen } from '../hooks/useExpandAllToggle';
import { asString } from '../utils/tool-input';
import { managementTargetId, useBackgroundTarget } from '../hooks/useBackgroundTarget';
import { usePeerMessage } from '../hooks/usePeerMessage';
import { AdminRunStrip } from './permissions/AdminRunStrip';
// Same parser ToolBody uses to pick the card body, so header and body agree.
import { describeChatsearchCall } from '../../shared/chatsearch-refs';
import { AgyCallExtras } from './tool-views/AgyAskDetails';
import { ToolAskCard, isWaitingAsk } from './ToolAskCard';
import { endedTag } from '../utils/tool-outcome';
import { checkStopReason, notRunKind } from '../../shared/tool-result-words';
import { shellEndKind } from '../state/native-run-facts';
import { KindIcon } from './ask-card/glyphs';
import { isCommand, stepCount, stepGlyph, stepWords } from './tool-card/step-words';
import { useElapsed } from '../hooks/useElapsed';
import { friendlyToolDisplay, skillBareName, joinSkillNames } from './tool-card/tool-display';

/**
 * One card for SEVERAL skill invocations in a turn ("Invoked 2 skills: a and b"): the dashed, non-interactive
 * shell of the single Skill card, since it is an annotation. A failed skill shows the fail glyph, one still
 * launching the spinner. AssistantTurnBubble renders it for two or more; a single skill keeps its own card.
 */
export function StackedSkillsCard({ skills }: { skills: ToolCallState[] }) {
  const names = skills.map((t) => skillBareName(t.input) || 'skill');
  const anyFailed = skills.some((t) => t.status === 'failed');
  const anyRunning = skills.some((t) => t.status === 'running' || t.status === 'awaiting-approval');
  return (
    <div className="border border-dashed border-edge-dim/60 rounded-lg overflow-hidden" data-testid="stacked-skills">
      <div className="w-full flex items-center gap-1.5 px-3 py-1.5 text-left">
        {anyRunning ? (
          <BrailleSpinner size="sm" />
        ) : anyFailed ? (
          <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : (
          <NoteIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        )}
        <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />
        <span className="text-xs font-medium text-fg-2">
          Invoked {skills.length} skills: {joinSkillNames(names)}
        </span>
      </div>
    </div>
  );
}

interface Props {
  tool: ToolCallState;
  sessionId?: string;
  // inGroup: true when rendered inside a CollapsedToolGroup. Gates bg-inset so
  // the "lifted card" color only shows inside groups; standalone cards stay
  // transparent and inherit the bubble color.
  inGroup?: boolean;
}

/** A step of the chat: the request card while it waits on the person, else its row. */
export default React.memo(function ToolCard(props: Props) {
  return isWaitingAsk(props.tool) ? <ToolAskCard tool={props.tool} sessionId={props.sessionId} /> : <ToolRow {...props} />;
});

const capitalize = (s: string) => s.replace(/^./, (c) => c.toUpperCase());

/** The label at the end of a step: how long it has run, else what it came to. */
function StepEnd({ tool, working }: { tool: ToolCallState; working: boolean }) {
  // A background command's own record, not its launch receipt, says when it ran.
  const started = tool.shellRun?.startedAt || (tool.ccBackground && !working ? undefined : tool.startedAt);
  const ended = tool.shellRun ? tool.shellRun.endedAt : tool.endedAt;
  const elapsed = useElapsed(working || ended != null ? started : undefined, working ? undefined : ended);
  const text = (!working && stepCount(tool)) || (elapsed === '0s' ? '' : elapsed);
  // A ticking time would rename the row's button every second for a screen reader.
  return text ? <span aria-hidden={working || undefined} className="inline-flex"><Pill className="tabular-nums">{text}</Pill></span> : null;
}

const ToolRow = React.memo(function ToolRow({ tool, sessionId, inGroup = false }: Props) {
  // Starts as Ctrl+O or the person last left it (useCardOpen), else collapsed, chatsearch cards like any other. A
  // helper's ask force-opens: its buttons are useless collapsed.
  const nestedAsk = hasNestedAsk(tool);
  const [expanded, toggleExpanded, setExpanded] = useCardOpen(`tool:${sessionId}:${tool.toolUseId}`, nestedAsk);
  // Opens once per ask; the user can still collapse it afterwards.
  useEffect(() => { if (nestedAsk) setExpanded(true); }, [nestedAsk, setExpanded]);
  // Specialists 1c: a `task_id` call names ANOTHER card's child — look up that
  // child's run so the header can say "Note to Wren…" (a narrow selector, so
  // this memoized card does not re-render on every session update).
  const taskTargetId = tool.toolName === 'Task' ? asString(tool.input.task_id) : '';
  const taskTarget = useSpecialistRunByChild(sessionId, taskTargetId || undefined);
  // A management call (SendMessage, TaskOutput, TaskStop, BashOutput, KillShell) names
  // the helper or command it acts on — look up that one name (a narrow selector; every
  // other card has no target and subscribes to nothing).
  const targetLabel = useBackgroundTarget(sessionId, managementTargetId(tool.toolName, tool.input));
  // A message to another of your sessions: your title for it and what became of it. Subscribes to nothing on any
  // other card.
  const peer = usePeerMessage(sessionId, tool);
  const display: { label: string; detail: React.ReactNode } = friendlyToolDisplay(tool, {
    taskTargetTitle: taskTarget?.title,
    taskTargetRunning: taskTarget ? taskTarget.status === 'running' : undefined,
    targetLabel,
    peer,
  });
  // The REAL status of a Task card is its run record: a background hire's result is only the launch ack.
  const run = tool.toolName === 'Task' ? tool.specialistRun : undefined;
  // G-1: a Bash card with a shell-run record shows the RUN's state the same
  // way — its tool result is only the launch acknowledgment.
  const shell = tool.toolName === 'Bash' ? tool.shellRun : undefined;
  // Claude Code's background Agent / Bash likewise: the receipt says 'complete', the run record says whether the
  // work is done. Only on a successful receipt; a failed launch shows the tool's failure.
  const ccBg = tool.status === 'complete' ? tool.ccBackground : undefined;
  const runIcon: 'spinner' | 'check' | 'fail' | 'stopped' | 'ended' | null =
    tool.status === 'awaiting-approval' ? null
    : ccBg ? (ccBg.status === 'running' ? 'spinner' : ccBg.status === 'completed' ? 'check' : ccBg.status === 'failed' ? 'fail' : ccBg.status === 'ended' ? 'ended' : 'stopped')
    : shell ? ({ running: 'spinner', stopped: 'stopped', completed: 'check', failed: 'fail' } as const)[shellEndKind(shell)]
    : !run ? null
    : run.status === 'running' ? 'spinner'
    : run.status === 'completed' ? (tool.specialistReport?.status === 'failed' ? 'fail' : 'check')
    : run.status === 'failed' ? 'fail'
    : 'stopped';
  // Skill tool calls always return "Launching skill: X" with success — the body
  // is pure ceremony. Render header only, no chevron, non-interactive, with a
  // lighter dashed border so it reads as an annotation, not an expandable card.
  const isCompactSkill = tool.toolName === 'Skill';
  // A call that is over with no arguments, result or error (Antigravity's "Check on helpers") has nothing to expand either.
  const nothingInside = (tool.status === 'complete' || tool.status === 'failed') && !Object.keys(tool.input ?? {}).length
    && !tool.response && !tool.error && !tool.structuredPatch && !tool.subagentSegments?.length
    && !tool.specialistRun && !tool.specialistReport && !tool.shellRun && !tool.ccBackground;
  // Stopped or refused by the person: grey, with why in a tag, never the failed mark.
  const notRun = runIcon === null && tool.status === 'failed' ? notRunKind(tool.error) : null;
  const staticHeader = isCompactSkill || nothingInside;
  // Same helper the header label and the body use, so all three agree.
  const isChatsearch = !!describeChatsearchCall(tool);

  // A lone finished step keeps its short summary; running or refused, and inside the opened list, it says what it is.
  const refused = notRun === 'refused';
  const working = runIcon === 'spinner' || (runIcon === null && tool.status === 'running');
  const ownWords = inGroup || ((working || refused || notRun === 'checked') && isCommand(tool));
  const step = inGroup && !isCompactSkill;
  const mark = working || !step || nestedAsk ? null : stepGlyph(tool);

  const cardBorder = isCompactSkill
    ? 'border border-dashed border-edge-dim/60'
    : 'border border-edge';
  // select-none: the title row is chrome. The compact-skill header is a <div>, so globals.css's <button> rule
  // does not cover it. The body stays selectable.
  const headerClass = isCompactSkill
    ? 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'
    : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left hover:bg-inset/50 transition-colors select-none';
  const blockedWhy = notRun === 'checked' ? checkStopReason(tool.error) : null;
  const headerContent = (
    <>
      {step && nestedAsk && <QuestionIcon className="w-3.5 h-3.5 shrink-0 text-warning-fg" />}
      {mark && <KindIcon name={mark} className="w-3.5 h-3.5 text-fg-muted" />}
      {!mark && !(step && nestedAsk) && <>
      {/* Status indicator — a Task card with a run record shows the RUN's
          state (see runIcon); every other card shows the tool's. */}
      {runIcon === 'spinner' && <BrailleSpinner size="sm" />}
      {runIcon === 'check' && <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'fail' && <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'stopped' && <StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'ended' && <EndedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === null && tool.status === 'running' && (
        <BrailleSpinner size="sm" />
      )}
      {runIcon === null && tool.status === 'awaiting-approval' && (
        <QuestionIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
      )}
      {runIcon === null && tool.status === 'complete' && (
        // Skills get the note glyph on success ("consulted instructions", not "command finished"), chatsearch
        // cards the chat bubble: a tick says only that the command exited 0.
        isCompactSkill ? (
          <NoteIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : isChatsearch ? (
          <ChatIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : (
          <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        )
      )}
      {runIcon === null && tool.status === 'failed' && (
        notRun ? <StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /> : <><FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /><span className="sr-only">Failed</span></>
      )}
      </>}
      {!step && <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />}
      {ownWords && !isCompactSkill
        ? <span className={`text-xs text-fg-2 truncate flex-1 min-w-0 ${step ? '' : 'font-medium'}`}>{stepWords(tool, display)}</span>
        : <span className="text-xs font-medium text-fg-2">{display.label}</span>}
      {!(ownWords && !isCompactSkill) && display.detail && (
        <span className="text-xs text-fg-muted truncate flex-1 min-w-0">{display.detail}</span>
      )}
      {run?.stale && run.status === 'running' && (
        <Tooltip text="No activity for a while — may be stuck"><span className="shrink-0"><Pill tone="warning">May be stuck</Pill></span></Tooltip>
      )}
      {refused ? <Pill tone="danger">Permission denied</Pill>
        : notRun === 'checked' ? <Pill tone="danger">Blocked</Pill>
        : notRun ? <Pill>Stopped</Pill>
        : (runIcon === 'stopped' || runIcon === 'ended') && endedTag(ccBg) ? <Pill>{capitalize(endedTag(ccBg))}</Pill>
        : step && (runIcon === 'fail' || (runIcon === null && tool.status === 'failed')) ? <Pill tone="danger">Failed</Pill>
        : (step || working) && !tool.preparing ? <StepEnd tool={tool} working={working} /> : null}
      {!staticHeader && (
        <span data-testid="tool-card-chevron" className="shrink-0 inline-flex">
          <ChevronIcon className="w-3.5 h-3.5 text-fg-muted" expanded={expanded} />
        </span>
      )}
    </>
  );

  return (
    <div className={step ? 'step-box' : `${cardBorder} rounded-lg overflow-hidden`} data-tool-use-id={tool.toolUseId}>
      {/* Header */}
      {staticHeader ? (
        <div className={isCompactSkill ? headerClass : step ? 'step-head select-none' : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'}>{headerContent}</div>
      ) : (
        <button onClick={toggleExpanded} aria-expanded={expanded} className={step ? 'step-head hover:bg-inset/50 transition-colors select-none' : headerClass}>
          {headerContent}
        </button>
      )}


      {blockedWhy && <div className={`pb-2 text-xs leading-snug text-fg-2 break-words ${step ? 'pl-8 pr-2.5' : 'px-3'}`}>{blockedWhy}</div>}
      {expanded && <AgyCallExtras tool={tool} />}

      {/* Remote access batch 2 (§7): the ask was answered on another device while
          this client could not see it. Neutral by design — nothing failed and no
          socket closed; the result comes with the transcript or a Refresh. */}
      {tool.status === 'running' && tool.answeredElsewhere && (
        <div className="px-3 pb-2 text-xs text-fg-dim" data-testid="tool-card-answered-elsewhere">
          Answered on the computer; Refresh to see the result
        </div>
      )}

      {/* The answer is drawn but the computer has not confirmed it yet; shown only if the wait is noticeable. */}
      {tool.status === 'running' && tool.answerPending && <PendingAnswerNote />}

      {tool.shellRun?.status === 'running' && tool.shellRun.admin && (
        <AdminRunStrip run={tool.shellRun} sessionId={sessionId} />
      )}

      {/* Expanded details — per-tool parsed views, raw fallback otherwise.
          Skill cards never render a body (the only response is the redundant
          "Launching skill: X" line). */}
      {!staticHeader && expanded && (
        <div data-testid="tool-card-body" className={step ? undefined : 'step-held'}>
          {/* Destin, watching deck W-12: "a line added inside of an active/complete permission card when expanded", not a separate notice. Only on the device that runs the chat. */}
          {tool.answeredFrom && (
            <div className="px-3 pt-2 text-3xs text-fg-muted" data-testid="tool-card-answered-from">
              {tool.answeredFrom.allowed ? 'Allowed' : 'Denied'} from {tool.answeredFrom.device}
            </div>
          )}
          <ToolBody tool={tool} sessionId={sessionId} />
        </div>
      )}
    </div>
  );
})
