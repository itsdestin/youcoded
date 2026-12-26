// A step waiting on the person. Everything a Yes agrees to is on the card, with nothing to open.
import { memo, type ReactNode } from 'react';
import type { ToolCallState } from '../../shared/types';
import { siteKeyFor } from '../../shared/site-key';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { answerPermission } from '../state/phone-actions';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { useSpecialistDefinition, useSpecialistRunByChild } from '../hooks/useSpecialists';
import { asString } from '../utils/tool-input';
import { isValidQuestions } from './ask-question-normalize';
import { dangerOf } from './ask-card/danger';
import { useAskQueuePlace } from './ask-card/queue-context';
import { toolWords } from './ask-card/tool-words';
import { hireWords, useHireCannotStart } from './ask-card/hire-words';
import { useConnectionChange, isConnectionsFileWrite } from './connections/McpFileChange';
import { AdminPasswordPrompt } from './permissions/AdminPasswordPrompt';
import { ExpiredApprovalActions } from './ExpiredApprovalActions';
import { NativePlanCard, PlanApprovalCard } from './PlanApprovalCard';
import { ApprovalGroup } from './tool-card/ApprovalGroup';
import { AskUserQuestionCard } from './tool-card/AskUserQuestionCard';
import { PermissionAsk, type AskWords } from './tool-card/PermissionAsk';
import { waitingAskText } from './tool-card/waiting-ask-text';
import { basename } from './tool-card/tool-display';
import { isAgyHelperAsk } from './tool-views/AgyAskDetails';
import ToolBody from './tool-views/ToolBody';

/** Is this a step the person has to answer (or one whose buttons stopped working)? */
export function isWaitingAsk(tool: ToolCallState): boolean {
  return tool.status === 'awaiting-approval' && !!(tool.requestId || tool.expired || tool.passwordAsk);
}

/** The folder a project-wide grant is pinned to: `work_dir` resolved against the session folder, as tools/task.ts
 *  does it. Never a guess: a note naming the wrong folder is worse than one naming none. */
function grantFolderName(workDir: unknown, sessionCwd?: string): string {
  const raw = (typeof workDir === 'string' ? workDir.trim() : '').replace(/\\/g, '/');
  const absolute = raw.startsWith('/') || /^[A-Za-z]:\//.test(raw);
  const parts = absolute ? [] : (sessionCwd ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  return parts[parts.length - 1] || 'this project';
}

/** A second place that draws this card (the Inbox). It sends the answer itself, and puts its own buttons and facts
 *  on the card; the card then takes no Enter for a Yes and is not the chat's announced step. */
export interface AskHost { answer: (decision: object) => Promise<unknown>; aside: ReactNode; above: ReactNode; cwd: string; skip?: boolean }

export const ToolAskCard = memo(function ToolAskCard({ tool, sessionId, host }: { tool: ToolCallState; sessionId?: string; host?: AskHost }) {
  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  const place = useAskQueuePlace();
  const storeCwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  const cwd = host?.cwd ?? storeCwd;
  const { requestId, input } = tool;
  const isTask = tool.toolName === 'Task';
  const taskId = isTask ? asString(input.task_id) : '';
  const target = useSpecialistRunByChild(sessionId, taskId || undefined);
  // The folder is given only for a hire: asking for it reads the project's specialists from disk.
  const hireAgent = isTask && !taskId ? asString(input.agent) : '';
  const definition = useSpecialistDefinition(hireAgent ? cwd : undefined, hireAgent || undefined);
  const blocked = useHireCannotStart(!!hireAgent, tool, definition);
  const connections = useConnectionChange(tool);

  const tell = (action: Parameters<typeof dispatch>[0]) => { dispatch(action); window.claude?.remote?.broadcastAction?.(action); };

  if (tool.passwordAsk) {
    const passwordId = tool.passwordAsk.requestId;
    return (
      <div data-tool-use-id={tool.toolUseId}>
        <AdminPasswordPrompt
          ask={tool.passwordAsk}
          aside={place.count}
          onSubmit={async (password) => {
            const ok = await window.claude.native.submitAdminPassword(passwordId, password);
            // An expired request sends this screen nothing, so it is closed here. A good one is closed by the computer.
            if (!ok && sessionId) dispatch({ type: 'PASSWORD_RESOLVED', sessionId, requestId: passwordId });
          }}
        />
      </div>
    );
  }

  const who = tool.specialist?.title ?? (isAgyHelperAsk(tool) ? 'A specialist' : '');
  const base: AskWords = isTask
    ? hireWords({ input, definition, targetTitle: target?.title, targetRunning: target ? target.status === 'running' : undefined, cwd, automaticModels: tool.automaticModels, blockedTools: tool.blockedTools })
    : tool.toolName === 'Workflow' ? { icon: 'list', title: 'Run this workflow?', thing: <div className="ask-panel"><ToolBody tool={tool} sessionId={sessionId} /></div> }
    : toolWords(tool, cwd);
  const why = [who ? `${who} is asking.` : '', base.why, isConnectionsFileWrite(tool) ? connections : '', tool.external && who ? 'This is outside the project folder, so it asks every time.' : '']
    .filter(Boolean).map((w, i) => <span key={i}>{w} </span>);
  const words: AskWords = { ...base, why: why.length ? why : undefined };

  const isPlan = tool.toolName === 'ExitPlanMode';
  // Our own engine's plans have no terminal menu to read.
  const nativePlan = isPlan && (tool.permissionMode !== undefined || !!requestId?.startsWith('native-'));
  const answered = () => { if (sessionId && requestId) tell({ type: 'PERMISSION_RESPONDED', sessionId, requestId }); };
  // The host said the socket is gone, so the card must close: its buttons could never work.
  const undeliverable = () => { if (sessionId && requestId) tell({ type: 'PERMISSION_EXPIRED', sessionId, requestId, reason: 'delivery-failed' }); };
  const settle = () => { if (sessionId) tell({ type: 'PERMISSION_CARD_RESOLVED', sessionId, toolUseId: tool.toolUseId }); };
  const plan = asString(input.plan);

  let card: ReactNode;
  if (tool.expired || !requestId) {
    // The hook's connection died, but Claude Code's own menu may still be up. A plan needs no connection: it is
    // answered through that menu.
    card = isPlan && !nativePlan && sessionId
      ? <PlanApprovalCard sessionId={sessionId} plan={plan} allows={input.allowedPrompts} onAnswered={settle} />
      : <ExpiredApprovalActions sessionId={sessionId} words={words} toolName={tool.toolName} input={input} cwd={cwd}
          danger={dangerOf({ ...tool, command: asString(input.command) || undefined })?.note} onDismiss={settle} />;
  } else if (tool.toolName === 'AskUserQuestion' && isValidQuestions(input)) {
    // Keyed: the picks belong to this request, never the next one.
    card = <AskUserQuestionCard key={requestId} tool={tool} requestId={requestId} asker={who || undefined} host={host}
      onResponded={host ? undefined : answered} onFailed={host ? undefined : undeliverable} />;
  } else if (nativePlan) {
    card = <NativePlanCard key={requestId} requestId={requestId} plan={plan} allows={input.allowedPrompts} returnMode={tool.permissionMode} host={host}
      onResponded={host ? undefined : answered} onFailed={host ? undefined : undeliverable} />;
  } else if (isPlan && sessionId) {
    card = (
      <PlanApprovalCard
        sessionId={sessionId}
        plan={plan}
        allows={input.allowedPrompts}
        onAnswered={() => {
          // Closed FIRST, so letting go of the socket cannot come back as "answered elsewhere". Then the hook is let go
          // with NO decision: a deny that beat the keystroke would reject the approved plan.
          answered();
          window.claude.session.respondToPermission(requestId, {}).catch(() => {}); // benign: the card is already closed here
        }}
      />
    );
  } else {
    const budget = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
    const outsideAgent = tool.toolName === 'AskAgent' || tool.toolName === 'AgentStep';
    const command = tool.toolName === 'AgentStep' ? undefined : asString(input.command) || undefined;
    card = (
      <PermissionAsk
        key={requestId}
        requestId={requestId}
        card={host ? { ...words, aside: host.aside, thing: <>{host.above}{words.thing}</> } : words}
        answer={host?.answer}
        noKeyboard={!!tool.specialist || !!host}
        // The engine answers these with words of its own, and an outside agent takes only a yes or a no.
        noNote={budget || tool.toolName === 'AgentStep'}
        suggestions={tool.permissionSuggestions}
        denyListed={tool.denyListed}
        floorStop={tool.floorStop}
        risk={tool.risk}
        checkNote={tool.checkNote}
        toolName={tool.toolName}
        external={tool.external}
        specialistName={tool.specialist?.title}
        permissionMode={tool.permissionMode}
        command={command}
        agentCommand={tool.toolName === 'AgentStep' ? asString(input.command) || undefined : undefined}
        filePath={asString(input.file_path) || undefined}
        chainsHonoured={tool.chainsHonoured}
        folderName={cwd ? basename(cwd) : undefined}
        site={tool.toolName === 'WebFetch' ? siteKeyFor(input.url as string) : undefined}
        blocked={blocked}
        // None where a rule could never be used: a budget stop, outside the project, a floor, an outside agent, and a
        // hire with no folder or one still being looked up (its width is not known yet).
        suppressAlwaysAllow={budget || outsideAgent || tool.external === true || !!tool.floorStop
          || (isTask && (!!taskId || !definition || !input.work_dir))}
        alwaysAllowNote={!hireAgent || !definition ? undefined
          : definition.grantScope === 'user' ? "Always allow covers this specialist in every project. If its file changes, you'll be asked again."
          : definition.grantScope === 'project' ? `Always allow covers this specialist in ${grantFolderName(input.work_dir, cwd)} only, because it is defined inside the project. If its file changes, you'll be asked again.`
          : undefined}
        onResponded={host ? undefined : answered}
        onFailed={host ? undefined : undeliverable}
        // A phone answers at once (state/phone-actions.ts); the computer's window and a helper's request do not.
        onAnswerNow={host ? undefined : (decision) => !!sessionId && !tool.specialist && answerPermission({
          sessionId, requestId, decision, dispatch,
          tools: () => chatStore.getSession(sessionId).toolCalls,
          broadcast: (a) => window.claude?.remote?.broadcastAction?.(a),
        })}
        answerUnconfirmed={tool.answerUnconfirmed}
      />
    );
  }
  if (host) return <>{card}</>;
  return (
    <div data-tool-use-id={tool.toolUseId}>
      <ApprovalGroup label={waitingAskText(tool)} sessionId={sessionId}>{card}</ApprovalGroup>
    </div>
  );
});
