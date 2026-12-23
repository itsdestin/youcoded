import React from 'react';
import { ReadAloudChip, useIsReading } from './read-aloud/ReadAloudChip';
import { ReplyCopyButton, replyText } from './ReplyCopyButton';
import { AssistantTurn, abnormalStopReason } from '../state/chat-types';
import { stopReasonCopy } from './stop-reason-copy';
import { ToolCallState, ToolGroupState, SessionProvider } from '../../shared/types';
import { hasNestedAsk } from '../utils/specialist-cards';
import { buildToolGroupHeadline } from '../utils/tool-group-summary';
import MarkdownContent from './MarkdownContent';
import { SessionRefsEnabled } from './session-refs-context';
import ToolCard, { StackedSkillsCard } from './ToolCard';
import { isWaitingAsk } from './ToolAskCard';
import { StepList, type ReasoningStep, type Step } from './tool-card/StepList';
import { DeliverablesCard, FilesGlyph, isMadeDocument, isSentFilesTool, isSentLinksTool, SENT_FILES_TOOL } from './DeliverablesCard';
import { isSendUserLinkToolName } from '../../shared/send-user-link';
import { isNotifyUserToolName } from '../../shared/notify-user';
import { isProposeAutomationTool } from '../../shared/propose-automation';
import { AutomationDraftButton } from './automations/AutomationDraftButton';
import { MediaResults, drawsAsMediaResult } from './media/MediaResults';
import { CheckIcon, FailIcon, ChevronIcon, QuestionIcon, StoppedIcon, EndedIcon } from './Icons';
import BrailleSpinner from './BrailleSpinner';
import { formatBubbleTime } from '../utils/format-time';
import { useCompactSurface } from '../state/compact-surface-context';
import { useTheme } from '../state/theme-context';
import { useCardOpen, useRememberedOpen } from '../hooks/useExpandAllToggle';
import { isPlaceholderModelId } from '../../shared/model-ids';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';
import { toolOutcome } from '../utils/tool-outcome';
import { Tooltip } from './ui';
import { ClaudeSignInNotice, ClaudeConnectionNotice } from './SignInNotices';
import { ClaudeErrorNotice } from './ClaudeErrorNotice';
import { NOTICE_RING } from './ChatNoticeBubble';
import { sameToolEntries } from '../state/same-turn-tools';

interface Props {
  turn: AssistantTurn;
  toolGroups: Map<string, ToolGroupState>;
  toolCalls: Map<string, ToolCallState>;
  sessionId: string;
  /** Drives provider-aware stop-reason copy. */
  provider?: SessionProvider;
  showTimestamps: boolean;
  /** The turn the model is writing right now. */
  streaming?: boolean;
  /** Only the most recent reply's sign-in card offers buttons. */
  latest?: boolean;
  /** The Keep going line below already says why this turn stopped (ChatView), so no note here. */
  noteOnRow?: boolean;
}

function StopReasonFooter({ reason, provider, spentUsd }: { reason: string; provider: SessionProvider | undefined; spentUsd?: number }) {
  const copy = stopReasonCopy(reason, provider, spentUsd);
  return (
    <div className="text-xs text-fg-muted italic mt-1 pl-1 border-l-2 border-edge-dim" role="status">
      {copy}
    </div>
  );
}

// Per-turn transcript metadata, off by default (`showTurnMetadata`).
function TurnMetadataStrip({ turn }: { turn: AssistantTurn }) {
  if (!turn.usage && !turn.model) return null;
  const u = turn.usage;
  // A raw count, not a percentage: runtimes disagree on whether inputTokens includes cached reads.
  return (
    <Tooltip text="Model and token counts for this reply">
      <div
        data-no-read /* Read aloud skips this model/token strip. */
        className="text-3xs text-fg-muted mt-1 pl-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono select-text"
      >
        {/* `<synthetic>` marks a notice Claude Code wrote itself (limits, /login), not a model. */}
        {turn.model && !isPlaceholderModelId(turn.model) && (() => {
          // The mark only: this strip shows exact transcript values, so the id stays raw.
          const b = resolveModelBrand(turn.model);
          return (
            <span className="inline-flex items-center gap-1">
              {b?.icon && <span style={{ color: b.color }} className="inline-flex"><ProviderIcon icon={b.icon} size={10} /></span>}
              <span>{turn.model}</span>
            </span>
          );
        })()}
        {u && (
          <>
            <span>in {u.inputTokens.toLocaleString()}</span>
            <span>out {u.outputTokens.toLocaleString()}</span>
            {u.cacheReadTokens > 0 && <span>cached {u.cacheReadTokens.toLocaleString()}</span>}
          </>
        )}
      </div>
    </Tooltip>
  );
}

/** Collapsed summary for 2+ steps, or for reasoning alone. Exported for the workbench tool gallery. */
export function CollapsedToolGroup({ tools, steps, sessionId, slim = false }: { tools: ToolCallState[]; /** The same calls with the reasoning between them. */ steps?: readonly Step[]; sessionId: string; slim?: boolean }) {
  const reasoning = (steps ?? []).flatMap((s) => s.reasoning ?? []);
  // Named by its first step: a group keeps its identity as later ones join it.
  const [expanded, toggle] = useCardOpen(`group:${sessionId}:${steps?.[0]?.reasoning?.id ?? tools[0]?.toolUseId}`);
  const thinking = reasoning.some((r) => r.live);

  // The work's own record (toolOutcome), not the launch receipt's `status`, says whether a helper is running, failed
  // or stopped. tool-group-summary.ts reads the same function, so icon, suffix and headline agree.
  const outcomes = tools.map(toolOutcome);
  const runningCount = outcomes.filter((o) => o === 'running').length;
  // Exclusive buckets: a stopped Task also reads `failed`, but counts as stopped only.
  const failedCount = outcomes.filter((o) => o === 'failed').length;
  // The group icon shows the latest call; earlier failures are in the detail text.
  const latestToolFailed = outcomes.at(-1) === 'failed';
  const stoppedCount = outcomes.filter((o) => o === 'stopped').length;
  const refusedCount = outcomes.filter((o) => o === 'refused').length;
  const checkedCount = outcomes.filter((o) => o === 'checked').length;
  const askingCount = tools.filter(hasNestedAsk).length;
  const headline = tools.length === 0 ? (thinking ? 'Reasoning' : 'Reasoned') : buildToolGroupHeadline(tools, reasoning.length > 0);

  return (
    // slim: the buddy's small window draws the group as one borderless line.
    <div className={slim ? 'overflow-hidden' : 'border border-edge rounded-lg overflow-hidden'}>
      <button
        onClick={toggle}
        className={`w-full flex items-center gap-1.5 text-left transition-colors ${slim ? 'py-0.5 rounded-md hover:text-fg' : 'px-3 py-1.5 hover:bg-inset/50'}`}
      >
        {askingCount > 0 ? (
          <QuestionIcon className="w-3.5 h-3.5 shrink-0 text-warning-fg" />
        ) : runningCount > 0 || thinking ? (
          <BrailleSpinner size="sm" />
        ) : latestToolFailed ? (
          <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : stoppedCount > 0 || outcomes.at(-1) === 'refused' || outcomes.at(-1) === 'checked' ? (
          <span data-testid="tool-group-stopped"><StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /></span>
        ) : outcomes.includes('ended') ? (
          <EndedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : (
          <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        )}
        {!slim && <span className="text-fg-faint text-xs select-none">|</span>}
        <span className={`text-xs text-fg-dim flex-1${slim ? ' truncate' : ''}`}>
          {headline}
          {/* The headline already folds in failures while something runs; this suffix is for a settled group. */}
          {runningCount === 0 && failedCount > 0 && ` — ${failedCount} failed`}
          {runningCount === 0 && stoppedCount > 0 && ` — ${stoppedCount} stopped`}
          {runningCount === 0 && refusedCount > 0 && (refusedCount === tools.length ? ' — you said no' : ` — you said no to ${refusedCount}`)}
          {runningCount === 0 && checkedCount > 0 && (checkedCount === tools.length ? ' — stopped by the check' : ` — ${checkedCount} stopped by the check`)}
          {/* Plain text: no coloured body text. */}
          {askingCount > 0 && <span>{` — ${askingCount} waiting on you`}</span>}
        </span>
        <ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={expanded} />
      </button>
      {expanded && (tools.length === 0
        // Reasoning alone: its words, with no list of one to open again.
        ? <><div className="tapered-rule" /><div className="px-3 py-2 text-xs text-fg-2"><MarkdownContent content={reasoning.map((r) => r.content).join('\n\n')} incremental /></div></>
        : <StepList steps={steps ?? tools.map((tool) => ({ tool }))} sessionId={sessionId} working={runningCount > 0 || thinking} />)}
    </div>
  );
}

// One bubble's SendUserFile/SendUserLink calls in call order; their card draws last in the bubble.
function collectBubbleSentFiles(
  bubble: VisualBubble,
  toolGroups: Map<string, ToolGroupState>,
  toolCalls: Map<string, ToolCallState>,
): ToolCallState[] {
  const out: ToolCallState[] = [];
  for (const groupId of bubble.toolGroupIds) {
    const group = toolGroups.get(groupId);
    if (!group) continue;
    for (const id of group.toolIds) {
      const t = toolCalls.get(id);
      if (isSentFilesTool(t) || isSentLinksTool(t)) out.push(t);
    }
  }
  return out;
}

// One bubble's finished media calls, drawn after the tool cards and pulled out of their group (ToolGroupInline and
// bubbleSteps filter the same way). A running or unplaceable call keeps its tool card.
function collectBubbleMedia(
  bubble: VisualBubble,
  toolGroups: Map<string, ToolGroupState>,
  toolCalls: Map<string, ToolCallState>,
): ToolCallState[] {
  const out: ToolCallState[] = [];
  for (const groupId of bubble.toolGroupIds) {
    for (const id of toolGroups.get(groupId)?.toolIds ?? []) {
      const t = toolCalls.get(id);
      if (t && drawsAsMediaResult(t)) out.push(t);
    }
  }
  return out;
}

/**
 * Splits a turn's segments into visual bubbles: everything up to and including the moment the assistant SPOKE is one
 * bubble (one reasoning section, one message, one tool group). The next reasoning or text opens a new one.
 */
// Exported for test.
export interface VisualBubble {
  key: string;
  /** Pieces of reasoning in order; `at` is how many of the bubble's tool groups came before. */
  reasoning: Array<{ content: string; messageId: string; at: number }>;
  text?: { content: string; messageId: string; findIndex: number; apiError?: string };
  plan?: { content: string; messageId: string; toolUseId?: string; planFilePath?: string; allowedPrompts?: unknown };
  /** All of the bubble's tool groups, drawn as ONE. */
  toolGroupIds: string[];
}

// Takes only `segments` because the memo below keys on exactly that. Exported for test.
export function splitIntoBubbles(turn: Pick<AssistantTurn, 'segments'>): VisualBubble[] {
  const bubbles: VisualBubble[] = [];
  let current: VisualBubble | null = null;
  let textIndex = 0;
  const spoken = () => !!(current && (current.text || current.plan));
  const open = (key: string): VisualBubble => {
    current = { key, reasoning: [], toolGroupIds: [] };
    return current;
  };

  for (const seg of turn.segments) {
    if (seg.type === 'reasoning') {
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(`reasoning-${seg.messageId}`);
      const at = bubble.toolGroupIds.length;
      const last = bubble.reasoning.at(-1);
      if (last?.at === at) bubble.reasoning[bubble.reasoning.length - 1] = { ...last, content: `${last.content}\n\n${seg.content}` };
      else bubble.reasoning.push({ content: seg.content, messageId: seg.messageId, at });
    } else if (seg.type === 'text') {
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(seg.messageId);
      bubble.text = { content: seg.content, messageId: seg.messageId, findIndex: textIndex++, apiError: seg.apiError };
    } else if (seg.type === 'plan') {
      // A plan counts as speech.
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(seg.messageId);
      bubble.plan = { content: seg.content, messageId: seg.messageId, toolUseId: seg.toolUseId, planFilePath: seg.planFilePath, allowedPrompts: seg.allowedPrompts };
    } else if (seg.type === 'tool-group') {
      // A tool never splits a bubble.
      const bubble = current ?? open(`tools-${seg.groupId}`);
      bubble.toolGroupIds.push(seg.groupId);
    } else {
      // Unknown segment type: a remote or Android bundle can be older than its host, so draw nothing.
    }
  }
  if (current) bubbles.push(current);
  return bubbles;
}

/** A plan still waiting for its answer is on the card below, in full. */
const planShown = (bubble: VisualBubble, toolCalls: Map<string, ToolCallState>): boolean => {
  const asked = bubble.plan?.toolUseId ? toolCalls.get(bubble.plan.toolUseId) : undefined;
  return !!bubble.plan && !(asked && isWaitingAsk(asked));
};

/**
 * Would this bubble paint anything? Skills, sent files and awaiting-approval tools are drawn elsewhere and do not
 * count. Mirrors the filters in ToolGroupInline; keep the two in step. Pinned by tests/bubble-grouping-scenarios.test.tsx.
 */
function bubblePaintsSomething(
  bubble: VisualBubble,
  toolGroups: Map<string, ToolGroupState>,
  toolCalls: Map<string, ToolCallState>,
  sentFilesCount: number,
): boolean {
  if (planShown(bubble, toolCalls) || sentFilesCount > 0) return true;
  // The bubble paints made media itself.
  for (const groupId of bubble.toolGroupIds) {
    for (const id of toolGroups.get(groupId)?.toolIds ?? []) if (drawsAsMediaResult(toolCalls.get(id))) return true;
  }
  if (bubble.text && bubble.text.content.trim() !== '') return true;
  if (bubble.reasoning.some((r) => r.content.trim() !== '')) return true;
  for (const groupId of bubble.toolGroupIds) {
    const group = toolGroups.get(groupId);
    if (!group) continue;
    for (const id of group.toolIds) {
      const t = toolCalls.get(id);
      // Name comparison: isSentFilesTool()'s type predicate would narrow `t` to never. A link counts like a file.
      if (!t || t.toolName === 'Skill' || t.toolName === SENT_FILES_TOOL || isMadeDocument(t) || isSendUserLinkToolName(t.toolName)
        // "Notify user" shows only on the conversation's light, never in the chat.
        || isNotifyUserToolName(t.toolName)) continue;
      if (drawsAsMediaResult(t)) continue;
      if (t.status !== 'awaiting-approval') return true;
    }
  }
  return false;
}

// Every Skill call of the turn, drawn as a trailing row on the last bubble.
function collectTurnSkills(
  turn: Pick<AssistantTurn, 'segments'>,
  toolGroups: Map<string, ToolGroupState>,
  toolCalls: Map<string, ToolCallState>,
): ToolCallState[] {
  const skills: ToolCallState[] = [];
  for (const seg of turn.segments) {
    if (seg.type !== 'tool-group') continue;
    const group = toolGroups.get(seg.groupId);
    if (!group) continue;
    for (const id of group.toolIds) {
      const t = toolCalls.get(id);
      if (t && t.toolName === 'Skill') skills.push(t);
    }
  }
  return skills;
}

/** The turn's own tool group ids: its output depends only on these, the basis of the memo comparator. */
function turnGroupIds(turn: AssistantTurn): string[] {
  const ids: string[] = [];
  for (const seg of turn.segments) {
    if (seg.type === 'tool-group') ids.push(seg.groupId);
  }
  return ids;
}

/**
 * `toolCalls`/`toolGroups` are session-wide Maps with a new reference on any tool update, so compare only this turn's
 * entries; otherwise every turn re-parses its markdown on every streaming frame.
 */
function assistantTurnPropsAreEqual(prev: Props, next: Props): boolean {
  if (prev.turn !== next.turn) return false;
  if (prev.sessionId !== next.sessionId) return false;
  if (prev.provider !== next.provider) return false;
  if (prev.showTimestamps !== next.showTimestamps) return false;
  // The turn ending flips this without changing the turn object.
  if (prev.streaming !== next.streaming) return false;
  // `latest` also flips without a turn change; without this the sign-in card would stay.
  if (prev.latest !== next.latest) return false;
  if (prev.noteOnRow !== next.noteOnRow) return false;

  return sameToolEntries(turnGroupIds(next.turn), prev.toolGroups, prev.toolCalls, next.toolGroups, next.toolCalls);
}

export default React.memo(function AssistantTurnBubble({ turn, toolGroups, toolCalls, sessionId, provider, showTimestamps, streaming, latest, noteOnRow }: Props) {
  const { showTurnMetadata } = useTheme();
  // The buddy's small window draws steps, files and skills smaller or not at all. null = full cards.
  const toolMode = useCompactSurface()?.tools ?? null;
  // Keyed on `segments`, not `turn`: the reducer mints a new turn for every delta or stamp, so keying on `turn`
  // would re-split constantly. Pinned by tests/assistant-turn-split-depends-on-segments.test.tsx.
  const segments = turn.segments;
  const bubbles = React.useMemo(() => splitIntoBubbles({ segments }), [segments]);
  const turnSkills = React.useMemo(
    () => collectTurnSkills({ segments }, toolGroups, toolCalls),
    [segments, toolGroups, toolCalls],
  );

  // Only bubbles that paint get a shell; skills, footer and time sit on the last SHOWN one. A skill-only turn keeps
  // its final shell for that row.
  const withFiles = bubbles.map((bubble) => ({
    bubble,
    sentFiles: collectBubbleSentFiles(bubble, toolGroups, toolCalls),
    media: collectBubbleMedia(bubble, toolGroups, toolCalls),
  }));
  let shown = withFiles.filter(({ bubble, sentFiles, media }) =>
    bubblePaintsSomething(bubble, toolGroups, toolCalls, sentFiles.length + media.length)
    // 'hidden' draws text only.
    && (toolMode !== 'hidden' || !!(bubble.text || planShown(bubble, toolCalls))));
  if (shown.length === 0 && turnSkills.length > 0 && toolMode !== 'hidden') shown = withFiles.slice(-1);

  // The copy button waits for the reply to finish; a reply of tool work only has no words to copy.
  const copyable = React.useMemo(() => !streaming && replyText(segments) !== '', [segments, streaming]);

  // A turn with zero bubbles but an abnormal stopReason still gets a footer row, without a bubble shell.
  if (shown.length === 0) {
    if (!abnormalStopReason(turn.stopReason) || (noteOnRow && !showTurnMetadata)) return null;
    return (
      <div className="flex justify-start px-4 py-0.5">
        <div className="max-w-[85%]">
          {showTurnMetadata && <TurnMetadataStrip turn={turn} />}
          {!noteOnRow && <StopReasonFooter reason={turn.stopReason!} provider={provider} spentUsd={turn.usage?.spendPausedUsd} />}
          {showTimestamps && turn.timestamp && (
            <div data-no-read /* Read aloud skips the time. */ className="bubble-timestamp text-4xs text-fg-muted/60 text-right mt-1 -mb-0.5 select-none leading-none">
              {formatBubbleTime(turn.timestamp)}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {shown.map(({ bubble, sentFiles, media }, i) => {
        const isLastBubble = i === shown.length - 1;
        return (
          <ReplyBlock
            key={bubble.key}
            bubble={bubble}
            sentFiles={sentFiles}
            media={media}
            toolGroups={toolGroups}
            toolCalls={toolCalls}
            sessionId={sessionId}
            provider={provider}
            showTimestamps={showTimestamps}
            showTurnMetadata={showTurnMetadata}
            toolMode={toolMode}
            streaming={streaming}
            latest={latest}
            // The turn and what trails it only reach the last block: the turn is a new object on every word, so
            // handing it to the earlier ones would redraw them all.
            turn={isLastBubble ? turn : undefined}
            turnSkills={isLastBubble ? turnSkills : NO_SKILLS}
            showCopy={isLastBubble && copyable}
            noteOnRow={isLastBubble ? noteOnRow : undefined}
          />
        );
      })}
    </>
  );
}, assistantTurnPropsAreEqual);

const NO_SKILLS: ToolCallState[] = [];

interface ReplyBlockProps {
  bubble: VisualBubble;
  sentFiles: ToolCallState[];
  media: ToolCallState[];
  toolGroups: Map<string, ToolGroupState>;
  toolCalls: Map<string, ToolCallState>;
  sessionId: string;
  provider?: SessionProvider;
  showTimestamps: boolean;
  showTurnMetadata: boolean;
  toolMode: 'slim' | 'summary' | 'hidden' | null;
  streaming?: boolean;
  latest?: boolean;
  /** Set on the last block only, like `turnSkills`, `showCopy` and `noteOnRow`. */
  turn?: AssistantTurn;
  turnSkills: ToolCallState[];
  showCopy: boolean;
  noteOnRow?: boolean;
}

/**
 * Skip a block whose words and tool entries are unchanged. `splitIntoBubbles` rebuilds `bubble` on every word, so
 * it is compared by its text; `sentFiles` and `media` come from the tool entries compared here. Anything new that a
 * block draws must be added. Guard: tests/assistant-turn-block-renders.test.tsx.
 */
function replyBlockPropsAreEqual(prev: ReplyBlockProps, next: ReplyBlockProps): boolean {
  const a = prev.bubble;
  const b = next.bubble;
  return a.key === b.key
    && a.text?.content === b.text?.content
    && a.text?.apiError === b.text?.apiError
    && a.text?.findIndex === b.text?.findIndex
    && a.reasoning.length === b.reasoning.length
    && a.reasoning.every((r, i) => r.content === b.reasoning[i].content && r.at === b.reasoning[i].at)
    && a.plan?.content === b.plan?.content
    && a.plan?.planFilePath === b.plan?.planFilePath
    && a.plan?.allowedPrompts === b.plan?.allowedPrompts
    && a.toolGroupIds.length === b.toolGroupIds.length
    && a.toolGroupIds.every((id, i) => id === b.toolGroupIds[i])
    && prev.sessionId === next.sessionId
    && prev.provider === next.provider
    && prev.showTimestamps === next.showTimestamps
    && prev.showTurnMetadata === next.showTurnMetadata
    && prev.toolMode === next.toolMode
    && prev.streaming === next.streaming
    && prev.latest === next.latest
    && prev.turn === next.turn
    && prev.showCopy === next.showCopy
    && prev.noteOnRow === next.noteOnRow
    && prev.turnSkills.length === next.turnSkills.length
    && prev.turnSkills.every((t, i) => t === next.turnSkills[i])
    && sameToolEntries(b.toolGroupIds, prev.toolGroups, prev.toolCalls, next.toolGroups, next.toolCalls);
}

/** One visual block of a turn. Memoised: a long working turn has hundreds, and only the newest changes. */
const ReplyBlock = React.memo(function ReplyBlock({ bubble, sentFiles, media, toolGroups, toolCalls, sessionId, provider, showTimestamps, showTurnMetadata, toolMode, streaming, latest, turn, turnSkills, showCopy, noteOnRow }: ReplyBlockProps) {
  // `turn` is passed to the last block alone.
  const isLastBubble = !!turn;
  // A reply Claude Code wrote when sign-in expired becomes the sign-in card, chosen by CC's label, never its words.
  if (bubble.text?.apiError === 'authentication_failed' && bubble.toolGroupIds.length === 0) {
    return <ClaudeSignInNotice latest={!!latest} words={bubble.text.content} />;
  }
  // A notifications-only group draws nothing, so it must not change spacing.
  const hasTools = bubble.toolGroupIds.some((g) => toolGroups.get(g)?.toolIds.some((id) => !isNotifyUserToolName(toolCalls.get(id)?.toolName ?? '')) ?? true);
  // A sent-files card counts as content (prose padding).
  const showPlan = planShown(bubble, toolCalls);
  const hasContent = !!(bubble.text || showPlan || sentFiles.length || media.length);
  const reasoning = bubbleReasoning(bubble, !!streaming && isLastBubble && !bubble.text && !bubble.plan);
  const hasSteps = hasTools || reasoning.length > 0;
  const stepsOnly = hasSteps && !hasContent;
  const extras = (<>
    {hasSteps && (
      <ToolGroupInline
        reasoning={reasoning}
        groupIds={bubble.toolGroupIds}
        toolGroups={toolGroups}
        toolCalls={toolCalls}
        sessionId={sessionId}
        afterText={!!bubble.text}
        slim={toolMode === 'slim'}
      />
    )}
    {/* Outside the tool group, which folds away. A previewed past chat acts on nothing. */}
    {!sessionId.startsWith('preview:') && bubble.toolGroupIds.flatMap((g) => toolGroups.get(g)?.toolIds ?? []).map((id) => {
      const t = toolCalls.get(id);
      return t && t.status === 'complete' && isProposeAutomationTool(t.toolName) ? <AutomationDraftButton key={id} tool={t} /> : null;
    })}
    {media.length > 0 && <MediaResults tools={media} sessionId={sessionId} />}
    {sentFiles.length > 0 && (
      <DeliverablesCard tools={sentFiles} sessionId={sessionId} />
    )}
    {turnSkills.length > 0 && (
      <div className="mt-1 space-y-0.5">
        {/* Two or more skills share one card. */}
        {turnSkills.length === 1 ? (
          <ToolCard key={turnSkills[0].toolUseId} tool={turnSkills[0]} sessionId={sessionId} />
        ) : (
          <StackedSkillsCard skills={turnSkills} />
        )}
      </div>
    )}
  </>);
  // Claude Code's other error replies on the LATEST turn get the error card: nothing else offers a way on. A plan
  // limit is left to LimitResumeRow.
  const apiError = bubble.text?.apiError;
  const failed = !!latest && isLastBubble && !hasTools && !!apiError && apiError !== 'rate_limit' && !/^you.ve hit your\b/i.test(bubble.text!.content);
  const reply = (errorCard: boolean) => (
    <div className="flex justify-start px-4 py-0.5">
      <ReadAloudShell bubbleKey={bubble.key} sessionId={sessionId} readable={!!bubble.text && !errorCard} className={`assistant-bubble max-w-[85%] break-words rounded-2xl rounded-bl-sm bg-inset text-sm text-fg px-5 ${errorCard ? `${NOTICE_RING.danger} ` : ''}${stepsOnly ? 'py-2.5' : hasSteps ? 'pt-4 pb-3' : 'py-3.5'}`}>
        {errorCard && <ClaudeErrorNotice sessionId={sessionId} words={bubble.text!.content} findIndex={bubble.text!.findIndex} />}
        {bubble.text && !errorCard && (
          // This is the ONE place a `conversations` fence becomes live Preview/Resume rows; elsewhere the ids could be from
          // another device and resolve to nothing.
          <SessionRefsEnabled.Provider value={true}>
            {/* Message find must not walk reasoning, tool controls or plan cards. */}
            <span data-message-find-body={bubble.text.findIndex} className="contents">
              <MarkdownContent content={bubble.text.content} sessionId={sessionId} incremental live={streaming} />
            </span>
          </SessionRefsEnabled.Provider>
        )}
        {showPlan && bubble.plan && (
          <PlanBubbleContent
            id={`${sessionId}:${bubble.key}`}
            content={bubble.plan.content}
            planFilePath={bubble.plan.planFilePath}
            allowedPrompts={bubble.plan.allowedPrompts}
          />
        )}
        {toolMode === 'summary'
          ? <ReplySteps id={`${sessionId}:${bubble.key}`} steps={bubbleSteps(bubble.toolGroupIds, toolGroups, toolCalls)} reasoned={reasoning.length > 0} fileCount={sentFiles.length} skillCount={turnSkills.length}>{extras}</ReplySteps>
          : toolMode !== 'hidden' && extras}
        {turn && showTurnMetadata && <TurnMetadataStrip turn={turn} />}
        {turn && !noteOnRow && abnormalStopReason(turn.stopReason) && <StopReasonFooter reason={turn.stopReason!} provider={provider} spentUsd={turn.usage?.spendPausedUsd} />}
        {showTimestamps && turn?.timestamp && (
          // The time steps left of the copy button, which sits in the corner.
          <div data-no-read /* Read aloud skips the time. */ className={`bubble-timestamp text-4xs text-fg-muted/60 text-right mt-1 -mb-0.5 select-none leading-none${showCopy ? ' pr-4' : ''}`}>
            {formatBubbleTime(turn.timestamp)}
          </div>
        )}
        {showCopy && turn && <ReplyCopyButton segments={turn.segments} readable={!!bubble.text && !errorCard}
          afterCard={toolMode !== 'hidden' && (hasTools || sentFiles.length > 0 || media.length > 0 || turnSkills.length > 0)} />}
      </ReadAloudShell>
    </div>
  );
  if (!failed) return reply(false);
  const card = reply(true);
  // A connection error becomes the No internet card only if the connection check confirms offline.
  return apiError === 'server_error' || apiError === 'unknown'
    ? <ClaudeConnectionNotice fallback={card} />
    : card;
}, replyBlockPropsAreEqual);

type BubbleReasoning = ReasoningStep & { at: number };

/** `live`: the assistant is still thinking, so its newest piece is unfinished. */
function bubbleReasoning(bubble: VisualBubble, live: boolean): BubbleReasoning[] {
  return bubble.reasoning.filter((r) => r.content.trim() !== '')
    .map((r) => ({ id: r.messageId, content: r.content, at: r.at, live: live && r.at === bubble.toolGroupIds.length }));
}

/** Same filter as ToolGroupInline. */
function bubbleSteps(groupIds: string[], toolGroups: Map<string, ToolGroupState>, toolCalls: Map<string, ToolCallState>): ToolCallState[] {
  const out: ToolCallState[] = [];
  for (const gid of groupIds) {
    for (const id of toolGroups.get(gid)?.toolIds ?? []) {
      const t = toolCalls.get(id);
      if (!t || t.toolName === 'Skill' || t.status === 'awaiting-approval') continue;
      if (!isNotifyUserToolName(t.toolName) && !isSentFilesTool(t) && !isSentLinksTool(t) && !drawsAsMediaResult(t)) out.push(t);
    }
  }
  return out;
}

/** The buddy's 'summary' mode: a reply's steps as ONE status-pill-styled row that opens the usual cards in place. */
function ReplySteps({ id, steps, reasoned, fileCount, skillCount, children }: { id: string; steps: ToolCallState[]; reasoned: boolean; fileCount: number; skillCount: number; children: React.ReactNode }) {
  const [open, toggle] = useRememberedOpen(`steps:${id}`);
  const toolCount = steps.length;
  if (!toolCount && !fileCount && !skillCount && !reasoned) return null;
  const outcomes = steps.map(toolOutcome);
  const status = outcomes.includes('running')
    ? <BrailleSpinner size="sm" />
    : outcomes.at(-1) === 'failed' ? <FailIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : outcomes.at(-1) === 'stopped' || outcomes.at(-1) === 'refused' || outcomes.at(-1) === 'checked' ? <span data-testid="reply-steps-stopped"><StoppedIcon className="w-3 h-3 shrink-0 text-fg-dim" /></span>
    : outcomes.includes('ended') ? <EndedIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : toolCount || !fileCount ? <CheckIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : <FilesGlyph className="w-3 h-3 shrink-0 text-fg-dim" />;
  const words = [
    toolCount ? `${toolCount} step${toolCount === 1 ? '' : 's'}` : '',
    fileCount ? `${fileCount} file${fileCount === 1 ? '' : 's'}` : '',
    skillCount ? `${skillCount} skill${skillCount === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' · ') || 'Reasoned';
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="reply-steps w-full flex items-center gap-1.5 rounded-full border border-edge-dim bg-well px-2.5 py-0.5 text-left text-2xs text-fg-dim hover:text-fg-2 hover:border-edge transition-colors"
      >
        {status}
        <span className="flex-1">{words}</span>
        <ChevronIcon className="w-3 h-3 shrink-0 text-fg-muted" expanded={open} />
      </button>
      {open && <div className="mt-1">{children}</div>}
    </div>
  );
}

/** A plan-mode plan inside a bubble, with its allowedPrompts collapsed. */
function PlanBubbleContent({
  id,
  content,
  planFilePath,
  allowedPrompts,
}: {
  id: string;
  content: string;
  planFilePath?: string;
  allowedPrompts?: unknown;
}) {
  const [showPrompts, togglePrompts] = useCardOpen(`plan:${id}`);
  const prompts = Array.isArray(allowedPrompts) ? allowedPrompts : [];
  const fileName = planFilePath
    ? planFilePath.replace(/\\/g, '/').split('/').pop()
    : undefined;

  return (
    <div className="border border-accent/40 rounded-md bg-accent/5 px-3 py-2 my-0.5">
      <div className="flex items-center gap-2 mb-1 text-xs font-medium text-fg-2">
        <span>📋 Plan</span>
        {fileName && (
          <span className="text-fg-muted font-normal truncate">{fileName}</span>
        )}
      </div>
      <MarkdownContent content={content} />
      {prompts.length > 0 && (
        <div className="mt-2 pt-2 border-t border-edge-dim">
          <button
            onClick={togglePrompts}
            className="text-2xs text-fg-muted hover:text-fg-dim flex items-center gap-1"
          >
            <ChevronIcon className="w-3 h-3" expanded={showPrompts} />
            {prompts.length} allowed {prompts.length === 1 ? 'action' : 'actions'} if approved
          </button>
          {showPrompts && (
            // The fade is a mask, so the frame draws the fill and only the text fades.
            <div className="mt-1 bg-panel rounded-sm overflow-hidden">
              <pre className="scroll-mask text-2xs text-fg-dim p-2 overflow-auto max-h-40">
                {JSON.stringify(prompts, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A bubble's tool groups as ONE group, in call order. */
function ToolGroupInline({
  groupIds,
  reasoning,
  toolGroups,
  toolCalls,
  sessionId,
  afterText = false,
  slim = false,
}: {
  slim?: boolean;
  groupIds: string[];
  reasoning: readonly BubbleReasoning[];
  toolGroups: Map<string, ToolGroupState>;
  toolCalls: Map<string, ToolCallState>;
  sessionId: string;
  afterText?: boolean;
}) {
  const steps: Step[] = [];
  const tools: ToolCallState[] = [];
  groupIds.forEach((gid, i) => {
    for (const r of reasoning) if (r.at === i) steps.push({ reasoning: r });
    for (const id of toolGroups.get(gid)?.toolIds ?? []) {
      const t = toolCalls.get(id);
      // Awaiting-approval tools draw at the bottom of the timeline. A Task whose HELPER asks stays put.
      if (!t || t.status === 'awaiting-approval') continue;
      // Skills, sent files and notifications are drawn elsewhere (or not at all).
      if (t.toolName === 'Skill' || isNotifyUserToolName(t.toolName) || isSentFilesTool(t) || isSentLinksTool(t) || drawsAsMediaResult(t)) continue;
      steps.push({ tool: t });
      tools.push(t);
    }
  });
  for (const r of reasoning) if (r.at >= groupIds.length) steps.push({ reasoning: r });
  if (steps.length === 0) return null;

  return (
    <div className={`my-0.5 space-y-0.5 ${afterText ? 'mt-1.5' : ''}`}>
      {steps.length === 1 && tools.length === 1 && !slim ? (
        <ToolCard tool={tools[0]} sessionId={sessionId} />
      ) : (
        <CollapsedToolGroup tools={tools} steps={steps} sessionId={sessionId} slim={slim} />
      )}
    </div>
  );
}

/** A bubble with text carries data-read-key (Read aloud finds it by that) and is ringed while being read. */
function ReadAloudShell({ bubbleKey, sessionId, readable, className, children }: { bubbleKey: string; sessionId: string; readable: boolean; className: string; children: React.ReactNode }) {
  if (!readable) return <div className={className}>{children}</div>;
  return <ReadAloudShellOn bubbleKey={bubbleKey} sessionId={sessionId} className={className}>{children}</ReadAloudShellOn>;
}
function ReadAloudShellOn({ bubbleKey, sessionId, className, children }: { bubbleKey: string; sessionId: string; className: string; children: React.ReactNode }) {
  const reading = useIsReading(bubbleKey);
  // The Reading chip sits beside the bubble so it takes the bubble's glass; the wrapper takes over the width cap.
  return (
    <div className="assistant-bubble-wrap relative flex min-w-0" style={{ maxWidth: '85%' /* style, not a class: the design lint ratchet counts arbitrary class values */ }}>
      <div className={className.replace('max-w-[85%]', 'max-w-full') + (reading ? ' ring-2 ring-accent' : '')} data-read-key={bubbleKey} data-read-session={sessionId}>
        {children}
      </div>
      <ReadAloudChip bubbleKey={bubbleKey} />
    </div>
  );
}
