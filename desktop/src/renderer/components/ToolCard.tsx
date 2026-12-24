import React, { useEffect, useState } from 'react';
import { ToolCallState } from '../../shared/types';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { answerPermission } from '../state/phone-actions';
import PendingAnswerNote from './PendingAnswerNote';
import { useSpecialistDefinition, useSpecialistRunByChild } from '../hooks/useSpecialists';
import { TaskConsentBlock, useHireCannotStart } from './SpecialistEnvelope';
import { AgentStepDetails, LinkedConsentBlock } from './tool-views/LinkedAgentViews';
import { hasNestedAsk } from '../utils/specialist-cards';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { Pill, Tooltip } from './ui';
import { CheckIcon, FailIcon, QuestionIcon, ChevronIcon, NoteIcon, StoppedIcon, EndedIcon, ChatIcon } from './Icons';
import BrailleSpinner from './BrailleSpinner';
import ToolBody from './tool-views/ToolBody';
import { useCardOpen } from '../hooks/useExpandAllToggle';
import { asString } from '../utils/tool-input';
import { managementTargetId, useBackgroundTarget } from '../hooks/useBackgroundTarget';
import { usePeerMessage } from '../hooks/usePeerMessage';
import { isValidQuestions } from './ask-question-normalize';
import { AdminPasswordPrompt } from './permissions/AdminPasswordPrompt';
import { AdminRunStrip } from './permissions/AdminRunStrip';
// Same parser ToolBody uses to pick the card body, so header and body agree.
import { describeChatsearchCall } from '../../shared/chatsearch-refs';
import { AgyAskDetails, isAgyAsk, isAgyHelperAsk } from './tool-views/AgyAskDetails';
import { CommandAsk } from './tool-card/CommandAsk';
import { endedTag } from '../utils/tool-outcome';
import { notRunKind } from '../../shared/tool-result-words';
import { appToolDisplay } from '../utils/app-tool-words';
import { PlanApprovalCard, NativePlanCard } from './PlanApprovalCard';
import { ExpiredApprovalActions } from './ExpiredApprovalActions';
import { shellEndKind } from '../state/native-run-facts';
import { siteKeyFor } from '../../shared/site-key';
import type { ToolCardAsk } from './permissions/ToolCardAsk';
import { McpFileChange, isConnectionsFileWrite } from './connections/McpFileChange';
import { basename, mcpToolDisplay, friendlyToolDisplay, skillBareName, joinSkillNames } from './tool-card/tool-display';
import { PermissionButtons } from './tool-card/PermissionButtons';
import { ApprovalGroup } from './tool-card/ApprovalGroup';
import { waitingAskText } from './tool-card/waiting-ask-text';
import { AskUserQuestionCard } from './tool-card/AskUserQuestionCard';

/** D2: the folder a project-scoped grant is actually pinned to. The subject is
 *  built from the call's `work_dir` resolved against the session folder
 *  (tools/task.ts), so naming the session folder is only right when the call
 *  did not narrow to a subdirectory — and a note that names the wrong folder
 *  is worse than one that names none. Falls back to a folder-less phrase
 *  rather than guessing. */
function grantFolderName(workDir: unknown, sessionCwd?: string): string {
  const given = typeof workDir === 'string' ? workDir.trim() : '';
  // Resolve the way tools/task.ts does (work_dir against the session cwd)
  // instead of taking the last segment of whatever was typed. Without this,
  // './' read as the folder literally named "." and '..' as one named "..",
  // so the note said "in . only" — a folder name that exists nowhere.
  // Hand-rolled because the renderer bundle has no Node `path`: split on both
  // separators, drop '' and '.', pop on '..'. Only the LAST segment is ever
  // shown, so this needs to be right about the name, not about the whole path.
  const raw = given.replace(/\\/g, '/');
  const absolute = raw.startsWith('/') || /^[A-Za-z]:\//.test(raw);
  const parts = absolute ? [] : (sessionCwd ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  // Never invent a name: an empty result (no session cwd, or '..' walked past
  // the root) falls back to the folder-less phrase, as it did before.
  return parts[parts.length - 1] || 'this project';
}

// --- ExitPlanMode UI ---
// Lives in PlanApprovalCard.tsx: its buttons are read off Claude Code's real
// menu, never a fixed list (the old fixed list could approve on "No").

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
  /** A permission ask that is not a tool call (the assistant browser's): same card, the caller's words and answer. */
  ask?: ToolCardAsk;
}

export default React.memo(function ToolCard({ tool, sessionId, inGroup = false, ask }: Props) {
  // Starts as Ctrl+O or the person last left it (useCardOpen), else collapsed, chatsearch cards like any other. A
  // helper's ask force-opens (its buttons are useless collapsed), and so
  // does a workflow awaiting OK: its steps are what the user is agreeing to.
  const workflowAsk = tool.toolName === 'Workflow' && tool.status === 'awaiting-approval';
  // WHY every Antigravity ask too, except a command or a question: the header gives at most one argument, and what the person is agreeing to is all of
  // them, so they must not be behind a click. A command is on the closed card itself (AgyAskDetails),
  // and a question is its own buttons: opened, the card would list the same question again.
  const argumentsAsk = isAgyAsk(tool) && tool.toolName !== 'Bash' && !(tool.toolName === 'AskUserQuestion' && isValidQuestions(tool.input));
  const opensForAsk = workflowAsk || argumentsAsk;
  const [expanded, toggleExpanded, setExpanded] = useCardOpen(`tool:${sessionId}:${tool.toolUseId}`, hasNestedAsk(tool) || opensForAsk);
  // Opens once per ask; the user can still collapse it afterwards.
  const nestedAsk = hasNestedAsk(tool);
  useEffect(() => { if (nestedAsk || opensForAsk) setExpanded(true); }, [nestedAsk, opensForAsk, setExpanded]);
  const [confirmingAlways, setConfirmingAlways] = useState(false);
  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  // Optional: the workbench tool gallery renders ToolCard outside the ArtifactProvider.
  // A narrow selector: the whole state would redraw this memoized card on any file write.
  const sessionCwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  // Specialists 1c: a `task_id` call names ANOTHER card's child — look up that
  // child's run so the header can say "Note to Wren…" (a narrow selector, so
  // this memoized card does not re-render on every session update).
  const taskTargetId = tool.toolName === 'Task' ? asString(tool.input.task_id) : '';
  const taskTarget = useSpecialistRunByChild(sessionId, taskTargetId || undefined);
  // The same lookup as TaskConsentBlock, so the Always-allow gate and the consent envelope never disagree about a
  // built-in. Hooks can't be conditional, so it runs for every card: `agent` is '' unless it is an untargeted Task
  // hire, and useSpecialistDefinition('') returns undefined for free.
  const hireAgent = tool.toolName === 'Task' && !taskTargetId ? asString(tool.input.agent) : '';
  // cwd is gated like agentId: passing it for every card forces a per-project specialists.list() disk read off
  // the first tool card of any kind, and every card then re-renders on that cache entry (the roster hook is
  // useState + useEffect, so memo does not stop it). Non-hire cards share the empty-cwd entry.
  const hireDefinition = useSpecialistDefinition(hireAgent ? sessionCwd : undefined, hireAgent || undefined);
  // A hire with no model to run on offers only No; the card above has the button that fixes it.
  const hireBlocked = useHireCannotStart(!!hireAgent && tool.status === 'awaiting-approval', tool, hireDefinition);
  // A management call (SendMessage, TaskOutput, TaskStop, BashOutput, KillShell) names
  // the helper or command it acts on — look up that one name (a narrow selector; every
  // other card has no target and subscribes to nothing).
  const targetLabel = useBackgroundTarget(sessionId, managementTargetId(tool.toolName, tool.input));
  // A message to another of your sessions: your title for it and what became of it. Subscribes to nothing on any
  // other card.
  const peer = usePeerMessage(sessionId, tool);
  const display: { label: string; detail: React.ReactNode } = ask ? { label: ask.label, detail: ask.detail ?? '' }
    // WHY the plain wording: a server can give its tool the name of one of the app's own, whose wording would then say something else
    // ("Sent a link", before anything was approved). YouCoded's own comment and Pages tools are known by their exact server names
    // (app-tool-words.ts matches only ours), so their ask reads in plain words, still in the "-ing" form: nothing has happened yet.
    : argumentsAsk && tool.toolName.startsWith('mcp__') ? (appToolDisplay(tool.toolName, tool.input, 'active') ?? mcpToolDisplay(tool.toolName, tool.input))
    : friendlyToolDisplay(tool, {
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
  // A non-tool ask has nothing to expand: a plain header line like a compact skill's, with the normal border.
  // A call that is over with no arguments, result or error (Antigravity's "Check on helpers") has nothing to expand either.
  const nothingInside = (tool.status === 'complete' || tool.status === 'failed') && !Object.keys(tool.input ?? {}).length
    && !tool.response && !tool.error && !tool.structuredPatch && !tool.subagentSegments?.length
    && !tool.specialistRun && !tool.specialistReport && !tool.shellRun && !tool.ccBackground;
  // Stopped or refused by the person: grey, with why in a tag, never the failed mark.
  const notRun = runIcon === null && tool.status === 'failed' ? notRunKind(tool.error) : null;
  const staticHeader = isCompactSkill || !!ask || nothingInside;
  // Same helper the header label and the body use, so all three agree.
  const isChatsearch = !!describeChatsearchCall(tool);

  const cardBorder = isCompactSkill
    ? 'border border-dashed border-edge-dim/60'
    : 'border border-edge';
  // select-none: the title row is chrome. The compact-skill header is a <div>, so globals.css's <button> rule
  // does not cover it. The body stays selectable.
  const headerClass = isCompactSkill
    ? 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'
    : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left hover:bg-inset/50 transition-colors select-none';
  const headerContent = (
    <>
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
        notRun ? <StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /> : <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
      )}
      {/* P-18: a real 1px divider instead of a typed "|" — takes the theme's
          edge colour and is silent to screen readers. */}
      <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />
      <span className="text-xs font-medium text-fg-2">
        {/* Specialists 1c: a routed child ask that could NOT nest under its
            Task card still says who is asking, so it never reads as the
            parent's own request. */}
        {tool.specialist && tool.status === 'awaiting-approval' ? `${tool.specialist.title} wants to: ` : isAgyHelperAsk(tool) ? 'A specialist wants to: ' : ''}
        {display.label}
      </span>
      {display.detail && (
        <span className="text-xs text-fg-muted truncate flex-1 min-w-0">{display.detail}</span>
      )}
      {run?.stale && run.status === 'running' && (
        <Tooltip text="No activity for a while — may be stuck"><span className="shrink-0"><Pill tone="warning">May be stuck</Pill></span></Tooltip>
      )}
      {(runIcon === 'stopped' || runIcon === 'ended') && endedTag(ccBg) && (
        <span className="text-4xs uppercase tracking-wide text-fg-muted shrink-0">{endedTag(ccBg)}</span>
      )}
      {notRun && (
        <span className="text-4xs uppercase tracking-wide text-fg-muted shrink-0">{notRun === 'refused' ? 'you said no' : 'stopped'}</span>
      )}
      {!staticHeader && (
        <span data-testid="tool-card-chevron" className="shrink-0 inline-flex">
          <ChevronIcon className="w-3.5 h-3.5 text-fg-muted" expanded={expanded} />
        </span>
      )}
    </>
  );

  return (
    <div className={`${cardBorder} rounded-lg overflow-hidden ${inGroup ? 'bg-inset' : ''}`} data-tool-use-id={tool.toolUseId}>
      {/* Header */}
      {staticHeader ? (
        <div className={isCompactSkill ? headerClass : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'}>{headerContent}</div>
      ) : (
        <button onClick={toggleExpanded} className={headerClass}>
          {headerContent}
        </button>
      )}


      {(isAgyAsk(tool) || expanded) && <AgyAskDetails tool={tool} opened={expanded} />}

      {/* The "Always allow?" step repeats the command itself. */}
      {!confirmingAlways && <CommandAsk tool={tool} opened={expanded} />}

      {/* Specialists 1c: the consent envelope for a hire / note / resume /
          stop — what Yes allows, in plain words, ABOVE the buttons and visible
          without expanding the card. Spec §5: approving the launch IS the grant. */}
      {tool.status === 'awaiting-approval' && tool.requestId && tool.toolName === 'Task' && (
        <TaskConsentBlock tool={tool} sessionId={sessionId} />
      )}

      {tool.status === 'awaiting-approval' && tool.requestId && isConnectionsFileWrite(tool) && <McpFileChange tool={tool} />}

      {/* Outside agents: what a Yes hands over, or lets happen, sits above the buttons. */}
      {tool.status === 'awaiting-approval' && tool.requestId && tool.toolName === 'AskAgent' && (
        <LinkedConsentBlock tool={tool} folder={sessionCwd ? basename(sessionCwd) : undefined} />
      )}
      {tool.status === 'awaiting-approval' && tool.requestId && tool.toolName === 'AgentStep' && <AgentStepDetails tool={tool} />}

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

      {/* Permission / AskUserQuestion / ExitPlanMode UI */}
      {tool.status === 'awaiting-approval' && (tool.requestId || tool.expired) && (<ApprovalGroup label={waitingAskText(tool)} sessionId={sessionId}>{(() => {
        // AskUserQuestion needs its own UI with option selection instead of Yes/No
        const isAskUser = tool.toolName === 'AskUserQuestion' && isValidQuestions(tool.input);
        // ExitPlanMode is Claude Code's own plan menu; PlanApprovalCard renders the rows it is actually showing.
        const isPlanApproval = tool.toolName === 'ExitPlanMode';
        // Our own engine's asks carry a mode and a 'native-' id; there is no terminal menu to read.
        const nativePlan = isPlanApproval && (tool.permissionMode !== undefined || !!tool.requestId?.startsWith('native-'));
        // A KEPT card (hook socket died, requestId cleared) whose Claude Code menu may still be live. The plan
        // card needs no socket (it types into the menu), so it keeps working; other kept cards get
        // ExpiredApprovalActions. `expired` is only set on the Claude Code hook path.
        if (tool.expired || !tool.requestId) {
          const settle = () => {
            if (!sessionId) return;
            const action = { type: 'PERMISSION_CARD_RESOLVED' as const, sessionId, toolUseId: tool.toolUseId };
            dispatch(action);
            window.claude?.remote?.broadcastAction?.(action);
          };
          return isPlanApproval && !nativePlan && sessionId
            ? <PlanApprovalCard sessionId={sessionId} onAnswered={settle} />
            : <ExpiredApprovalActions sessionId={sessionId} toolName={tool.toolName} input={tool.input as Record<string, unknown> | undefined} cwd={sessionCwd} onDismiss={settle} />;
        }
        const onRespondedCb = () => {
          if (sessionId && tool.requestId) {
            const action = { type: 'PERMISSION_RESPONDED' as const, sessionId, requestId: tool.requestId };
            dispatch(action);
            window.claude?.remote?.broadcastAction(action);
          }
        };
        // A phone answers at once (state/phone-actions.ts); the computer's window and a helper's ask do not.
        const answerNow = (decision: object): boolean => !!sessionId && !!tool.requestId && !tool.specialist && answerPermission({
          sessionId, requestId: tool.requestId, decision, dispatch,
          tools: () => chatStore.getSession(sessionId).toolCalls,
          broadcast: (a) => window.claude?.remote?.broadcastAction?.(a),
        });
        const onFailedCb = () => {
          if (sessionId && tool.requestId) {
            // 'delivery-failed': the host confirmed the socket is gone, so this
            // must RESOLVE the card — keeping it would pin buttons that cannot
            // work (chat-reducer PERMISSION_EXPIRED).
            const action = {
              type: 'PERMISSION_EXPIRED' as const, sessionId,
              requestId: tool.requestId, reason: 'delivery-failed' as const,
            };
            dispatch(action);
            window.claude?.remote?.broadcastAction(action);
          }
        };
        return isAskUser ? (
          <AskUserQuestionCard
            key={tool.requestId} // WHY: indexes belong to this pending request, never the next one.
            tool={tool}
            requestId={tool.requestId}
            onResponded={onRespondedCb}
            onFailed={onFailedCb}
          />
        ) : nativePlan ? (
          <NativePlanCard
            key={tool.requestId}
            requestId={tool.requestId}
            returnMode={tool.permissionMode}
            onResponded={onRespondedCb}
            onFailed={onFailedCb}
          />
        ) : isPlanApproval && sessionId ? (
          <PlanApprovalCard
            sessionId={sessionId}
            onAnswered={() => {
              // Claude Code took the answer through its menu. Resolve the card
              // FIRST, so the socket release below cannot come back to this
              // device as "answered elsewhere"…
              onRespondedCb();
              // (A card that became KEPT while the keys went in — Esc and clear-context make Claude Code kill the
              // hook — is rendered by the kept branch above, and PlanApprovalCard calls the LATEST onAnswered.)
              // …then release the hook's held socket with NO decision: Claude Code ignores it, leaving its own
              // menu live. Never a deny: one that beat the keystroke would reject the approved plan.
              if (tool.requestId) {
                window.claude.session.respondToPermission(tool.requestId, {}).catch(() => {});
              }
            }}
          />
        ) : (
          <PermissionButtons
            onConfirmingChange={setConfirmingAlways}
            requestId={tool.requestId}
            custom={ask && { question: ask.question, note: ask.note, body: ask.body, money: ask.money, answer: ask.answer }}
            // A helper's request is click-only — see PermissionButtons.noKeyboard.
            noKeyboard={!!tool.specialist || !!ask?.noKeyboard || !!ask?.money}
            suggestions={tool.permissionSuggestions}
            denyListed={tool.denyListed}
            toolName={tool.toolName}
            external={tool.external}
            specialistName={tool.specialist?.title}
            permissionMode={tool.permissionMode}
            command={typeof (tool.input as any)?.command === 'string' ? (tool.input as any).command : undefined}
            filePath={typeof (tool.input as any)?.file_path === 'string' ? (tool.input as any).file_path : undefined}
            chainsHonoured={tool.chainsHonoured}
            folderName={sessionCwd ? basename(sessionCwd) : undefined}
            // No "Always allow" for: budget gates (plain "Continue?"); `tool.external` (the engine forces an ask
            // for every path outside the session folder, so a grant could never fire); a `task_id` management
            // call (grants nothing new). A hire's grant subject carries the helper file's content hash
            // (tools/task.ts), so an edited file no longer matches. DEFAULT-CLOSED while `hireDefinition` is
            // unresolved: never shown-then-hidden, since the width being asked for is unknown.
            site={tool.toolName === 'WebFetch' ? siteKeyFor((tool.input as any)?.url) : undefined}
            floorStop={tool.floorStop}
            checkNote={tool.checkNote}
            blocked={hireBlocked}
            // CommandAsk or the opened body already shows the whole command above these buttons.
            commandShownAbove
            // `tool.floorStop`: a floor (protected-folder removal, secret file)
            // forced this ask below every rule, so a grant could never skip it.
            suppressAlwaysAllow={!!ask?.noAlways || tool.toolName === 'max_steps' || tool.toolName === 'doom_loop' || tool.external === true
              || !!tool.floorStop
              || tool.toolName === 'AskAgent' || tool.toolName === 'AgentStep'
              || (tool.toolName === 'Task' && !!tool.input?.task_id)
              || (tool.toolName === 'Task' && !tool.input?.task_id && !hireDefinition)
              // A hire with no work_dir has NO permission subject at all
              // (tools/task.ts permissionSubject returns undefined), so
              // rememberedRuleFor mints nothing and execute() refuses the call
              // outright. Offering "Always allow" there — with a note promising
              // a width — promises a grant that nothing can keep.
              || (tool.toolName === 'Task' && !tool.input?.task_id && !tool.input?.work_dir)}
            // D2: say what the grant covers. A built-in already behaved this way
            // and its wording is unchanged from what shipped, so no existing
            // card's copy moves. A file-defined helper gets the sentence that
            // matches the subject tools/task.ts will actually build for it.
            alwaysAllowNote={tool.toolName === 'Task' && !tool.input?.task_id && hireDefinition
              // Reviewed wording.
              ? (hireDefinition.grantScope === 'user'
                  ? "Always allow covers this specialist in every project. If its file changes, you'll be asked again."
                  : hireDefinition.grantScope === 'project'
                    ? `Always allow covers this specialist in ${grantFolderName(tool.input?.work_dir, sessionCwd)} only, because it is defined inside the project. If its file changes, you'll be asked again.`
                    : undefined)
              : undefined}
            // A non-tool ask has no tool record or phone pending-answer to update: its `answer` is the whole round trip.
            onResponded={ask ? undefined : onRespondedCb}
            onFailed={ask ? undefined : onFailedCb}
            onAnswerNow={ask ? undefined : answerNow}
            answerUnconfirmed={tool.answerUnconfirmed}
          />
        );
      })()}</ApprovalGroup>)}

      {/* The admin password card: this command's sudo is waiting for the computer password. The card reads
          'awaiting-approval', like a permission ask, so it can't be mistaken for a running command. */}
      {tool.status === 'awaiting-approval' && tool.passwordAsk && (
        <AdminPasswordPrompt
          ask={tool.passwordAsk}
          onSubmit={async (password) => {
            const requestId = tool.passwordAsk!.requestId;
            const ok = await window.claude.native.submitAdminPassword(requestId, password);
            // WHY dispatch on false: an expired ask has nothing left on the
            // main side to send a PasswordResolved push for THIS device (the
            // socket it would have delivered to is already gone) — say so
            // locally instead of leaving the field disabled forever (design
            // §2.6: "a card whose ask was withdrawn shows the ask as ended;
            // no field"). A successful submit needs no local dispatch: main's
            // own broker.withdraw() already broadcasts PasswordResolved to
            // every device, this one included.
            // sessionId is absent only in the workbench's standalone tool
            // gallery (?view=tools), which never wires a real IPC call for
            // this to matter — guarded rather than asserted so that view
            // still renders.
            if (!ok && sessionId) dispatch({ type: 'PASSWORD_RESOLVED', sessionId, requestId });
          }}
        />
      )}
      {tool.shellRun?.status === 'running' && tool.shellRun.admin && (
        <AdminRunStrip run={tool.shellRun} sessionId={sessionId} />
      )}

      {/* Expanded details — per-tool parsed views, raw fallback otherwise.
          Skill cards never render a body (the only response is the redundant
          "Launching skill: X" line). */}
      {!staticHeader && expanded && !(tool.toolName === 'AgentStep' && tool.status === 'awaiting-approval') && (
        <div data-testid="tool-card-body">
          <ToolBody tool={tool} sessionId={sessionId} />
        </div>
      )}
    </div>
  );
})
