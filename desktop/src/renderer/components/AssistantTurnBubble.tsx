import React, { useState } from 'react';
import { ReadAloudChip, useIsReading } from './read-aloud/ReadAloudChip';
import { ReplyCopyButton, replyText } from './ReplyCopyButton';
import { AssistantTurn, abnormalStopReason } from '../state/chat-types';
import { ToolCallState, ToolGroupState, SessionProvider } from '../../shared/types';
import { assistantName } from '../utils/assistant-name';
import { hasNestedAsk } from '../utils/specialist-cards';
import { buildToolGroupHeadline } from '../utils/tool-group-summary';
import MarkdownContent from './MarkdownContent';
import { SessionRefsEnabled } from './session-refs-context';
import ToolCard, { StackedSkillsCard } from './ToolCard';
import { DeliverablesCard, FilesGlyph, isMadeDocument, isSentFilesTool, isSentLinksTool, SENT_FILES_TOOL } from './DeliverablesCard';
import { isSendUserLinkToolName } from '../../shared/send-user-link';
import { isNotifyUserToolName } from '../../shared/notify-user';
import { MediaResults, drawsAsMediaResult } from './media/MediaResults';
import { CheckIcon, FailIcon, ChevronIcon, QuestionIcon, StoppedIcon, EndedIcon } from './Icons';
import BrailleSpinner from './BrailleSpinner';
import { formatBubbleTime } from '../utils/format-time';
import { useCompactSurface } from '../state/compact-surface-context';
import { useTheme } from '../state/theme-context';
import { useExpandAllToggle, getInitialExpanded } from '../hooks/useExpandAllToggle';
import { isPlaceholderModelId } from '../../shared/model-ids';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';
import { toolOutcome } from '../utils/tool-outcome';
import { Tooltip } from './ui';
import { ClaudeSignInNotice, ClaudeConnectionNotice } from './SignInNotices';
import { ClaudeErrorNotice } from './ClaudeErrorNotice';
import { NOTICE_RING } from './ChatNoticeBubble';
import { formatUsd } from './media/media-copy';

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
}

// Non-end_turn stop reasons shown under the turn. `tool_use` is filtered upstream (transcript-watcher.ts);
// `end_turn` is filtered at the render gate.
function stopReasonCopy(reason: string, provider: SessionProvider | undefined, spentUsd?: number): string {
  const name = assistantName(provider, { capitalized: true });
  const map: Record<string, string> = {
    max_tokens: `Response truncated — ${name} hit the output token limit.`,
    stop_sequence: 'Response stopped at a configured stop sequence.',
    refusal: `${name} declined to respond.`,
    // The provider flagged its own reply as failed, with no reason given.
    error: 'The answer stopped partway.',
    pause_turn: 'Extended thinking paused mid-turn.',
    interrupted: 'Interrupted.',
    // A dismissed question otherwise looks the same as a session that silently died.
    question_dismissed: 'Question closed — waiting for you.',
    // The harness already retried once, so "twice" is fact. "Trying again may help" means a later manual nudge.
    empty_response: 'The model returned an empty response twice. Trying again may help.',
    // Plain words, never the raw code. The Keep going button is under the newest turn (ChatView KeepGoingRow).
    thinking_exhausted: 'The model used up its whole reply allowance thinking, before it wrote an answer. A lower thinking level may help.',
    max_steps: 'Stopped after reaching the step limit for one reply.',
    // "about": the figure is worked out from published prices and token counts, so it is an estimate.
    spend_limit: spentUsd === undefined ? 'Paused at your spending pause.' : `Paused after spending about ${formatUsd(spentUsd)} on this reply.`,
  };
  return map[reason] ?? `Response ended: ${reason}.`;
}


// The model's reasoning, collapsed by default so it does not dominate the chat.
function ReasoningSection({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(() => getInitialExpanded());
  useExpandAllToggle(() => setExpanded(true), () => setExpanded(false));
  return (
    <div className="mb-2">
      <Tooltip text="Show the model's reasoning">
        <button
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-1 text-2xs text-fg-muted hover:text-fg-dim select-none"
        >
          <ChevronIcon className="w-3 h-3" expanded={expanded} />
          <span className="italic">{expanded ? 'Hide reasoning' : 'Show reasoning'}</span>
        </button>
      </Tooltip>
      {expanded && (
        <div className="mt-1 pl-2 border-l-2 border-edge-dim text-xs text-fg-dim">
          <MarkdownContent content={content} incremental />
        </div>
      )}
    </div>
  );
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
    <Tooltip text="Per-turn metadata from transcript">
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

/** Collapsed summary for 2+ tools. Exported for the workbench tool gallery. */
export function CollapsedToolGroup({ tools, sessionId, slim = false }: { tools: ToolCallState[]; sessionId: string; slim?: boolean }) {
  const [expanded, setExpanded] = useState(() => getInitialExpanded());
  useExpandAllToggle(() => setExpanded(true), () => setExpanded(false));

  // The work's own record (toolOutcome), not the launch receipt's `status`, says whether a helper is running, failed
  // or stopped. tool-group-summary.ts reads the same function, so icon, suffix and headline agree.
  const outcomes = tools.map(toolOutcome);
  const runningCount = outcomes.filter((o) => o === 'running').length;
  // Exclusive buckets: a stopped Task also reads `failed`, but counts as stopped only.
  const failedCount = outcomes.filter((o) => o === 'failed').length;
  // The group icon shows the latest call; earlier failures are in the detail text.
  const latestToolFailed = outcomes.at(-1) === 'failed';
  const stoppedCount = outcomes.filter((o) => o === 'stopped').length;
  const askingCount = tools.filter(hasNestedAsk).length;
  const headline = buildToolGroupHeadline(tools);

  return (
    // slim: the buddy's small window draws the group as one borderless line.
    <div className={slim ? 'overflow-hidden' : 'border border-edge rounded-lg overflow-hidden'}>
      <button
        onClick={() => setExpanded(!expanded)}
        className={`w-full flex items-center gap-1.5 text-left transition-colors ${slim ? 'py-0.5 rounded-md hover:text-fg' : 'px-3 py-1.5 hover:bg-inset/50'}`}
      >
        {askingCount > 0 ? (
          <QuestionIcon className="w-3.5 h-3.5 shrink-0 text-amber-700" />
        ) : runningCount > 0 ? (
          <BrailleSpinner size="sm" />
        ) : latestToolFailed ? (
          <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : stoppedCount > 0 ? (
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
          {/* Plain text: no coloured body text. */}
          {askingCount > 0 && <span>{` — ${askingCount} waiting on you`}</span>}
        </span>
        <ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={expanded} />
      </button>
      {expanded && (
        // No bg, so header and body share the bubble colour; each ToolCard carries its own bg-inset.
        <div className="px-2 pb-1.5 space-y-0.5 rounded-b-lg">
          {tools.map((tool) => (
            <ToolCard key={tool.toolUseId} tool={tool} sessionId={sessionId} inGroup />
          ))}
        </div>
      )}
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
  /** Every reasoning segment, joined, keyed by the first messageId. */
  reasoning?: { content: string; messageId: string };
  text?: { content: string; messageId: string; findIndex: number; apiError?: string };
  plan?: { content: string; messageId: string; planFilePath?: string; allowedPrompts?: unknown };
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
    current = { key, toolGroupIds: [] };
    return current;
  };

  for (const seg of turn.segments) {
    if (seg.type === 'reasoning') {
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(`reasoning-${seg.messageId}`);
      bubble.reasoning = bubble.reasoning
        ? { ...bubble.reasoning, content: `${bubble.reasoning.content}\n\n${seg.content}` }
        : { content: seg.content, messageId: seg.messageId };
    } else if (seg.type === 'text') {
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(seg.messageId);
      bubble.text = { content: seg.content, messageId: seg.messageId, findIndex: textIndex++, apiError: seg.apiError };
    } else if (seg.type === 'plan') {
      // A plan counts as speech.
      if (spoken()) { bubbles.push(current!); current = null; }
      const bubble = current ?? open(seg.messageId);
      bubble.plan = { content: seg.content, messageId: seg.messageId, planFilePath: seg.planFilePath, allowedPrompts: seg.allowedPrompts };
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
  if (bubble.plan || sentFilesCount > 0) return true;
  // The bubble paints made media itself.
  for (const groupId of bubble.toolGroupIds) {
    for (const id of toolGroups.get(groupId)?.toolIds ?? []) if (drawsAsMediaResult(toolCalls.get(id))) return true;
  }
  if (bubble.text && bubble.text.content.trim() !== '') return true;
  if (bubble.reasoning && bubble.reasoning.content.trim() !== '') return true;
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

  const groupIds = turnGroupIds(next.turn);
  for (const gid of groupIds) {
    const prevGroup = prev.toolGroups.get(gid);
    const nextGroup = next.toolGroups.get(gid);
    if (prevGroup !== nextGroup) return false;
    if (!nextGroup) continue;
    for (const toolId of nextGroup.toolIds) {
      if (prev.toolCalls.get(toolId) !== next.toolCalls.get(toolId)) return false;
    }
  }
  return true;
}

export default React.memo(function AssistantTurnBubble({ turn, toolGroups, toolCalls, sessionId, provider, showTimestamps, streaming, latest }: Props) {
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
    && (toolMode !== 'hidden' || !!(bubble.text || bubble.plan || bubble.reasoning)));
  if (shown.length === 0 && turnSkills.length > 0 && toolMode !== 'hidden') shown = withFiles.slice(-1);

  // The copy button waits for the reply to finish; a reply of tool work only has no words to copy.
  const copyable = React.useMemo(() => !streaming && replyText(segments) !== '', [segments, streaming]);

  // A turn with zero bubbles but an abnormal stopReason still gets a footer row, without a bubble shell.
  if (shown.length === 0) {
    if (!abnormalStopReason(turn.stopReason)) return null;
    return (
      <div className="flex justify-start px-4 py-0.5">
        <div className="max-w-[85%]">
          {showTurnMetadata && <TurnMetadataStrip turn={turn} />}
          <StopReasonFooter reason={turn.stopReason!} provider={provider} spentUsd={turn.usage?.spendPausedUsd} />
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
        // A reply Claude Code wrote when sign-in expired becomes the sign-in card, chosen by CC's label, never its words.
        if (bubble.text?.apiError === 'authentication_failed' && bubble.toolGroupIds.length === 0) {
          return <ClaudeSignInNotice key={bubble.key} latest={!!latest} words={bubble.text.content} />;
        }
        // A notifications-only group draws nothing, so it must not change spacing.
        const hasTools = bubble.toolGroupIds.some((g) => toolGroups.get(g)?.toolIds.some((id) => !isNotifyUserToolName(toolCalls.get(id)?.toolName ?? '')) ?? true);
        // A sent-files card counts as content (prose padding).
        const hasContent = !!(bubble.text || bubble.plan || sentFiles.length || media.length);
        const hasReasoning = !!bubble.reasoning;
        const toolsOnly = hasTools && !hasContent && !hasReasoning;
        const reasoningOnly = hasReasoning && !hasContent && !hasTools;
        const isLastBubble = i === shown.length - 1;
        const showCopy = isLastBubble && copyable;
        const extras = (<>
          {hasTools && (
            <ToolGroupInline
              groupIds={bubble.toolGroupIds}
              toolGroups={toolGroups}
              toolCalls={toolCalls}
              sessionId={sessionId}
              afterText={!!bubble.text}
              slim={toolMode === 'slim'}
            />
          )}
          {media.length > 0 && <MediaResults tools={media} sessionId={sessionId} />}
          {sentFiles.length > 0 && (
            <DeliverablesCard tools={sentFiles} sessionId={sessionId} />
          )}
          {isLastBubble && turnSkills.length > 0 && (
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
          <div key={bubble.key} className="flex justify-start px-4 py-0.5">
            <ReadAloudShell bubbleKey={bubble.key} sessionId={sessionId} readable={!!bubble.text && !errorCard} className={`assistant-bubble max-w-[85%] break-words rounded-2xl rounded-bl-sm bg-inset text-sm text-fg px-5 ${errorCard ? `${NOTICE_RING.danger} ` : ''}${toolsOnly ? 'py-2.5' : hasTools ? 'pt-4 pb-3' : reasoningOnly ? 'py-2.5' : 'py-3.5'}`}>
              {bubble.reasoning && (
                <ReasoningSection content={bubble.reasoning.content} />
              )}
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
              {bubble.plan && (
                <PlanBubbleContent
                  content={bubble.plan.content}
                  planFilePath={bubble.plan.planFilePath}
                  allowedPrompts={bubble.plan.allowedPrompts}
                />
              )}
              {toolMode === 'summary'
                ? <ReplySteps steps={bubbleSteps(bubble.toolGroupIds, toolGroups, toolCalls)} fileCount={sentFiles.length} skillCount={isLastBubble ? turnSkills.length : 0}>{extras}</ReplySteps>
                : toolMode !== 'hidden' && extras}
              {isLastBubble && showTurnMetadata && <TurnMetadataStrip turn={turn} />}
              {isLastBubble && abnormalStopReason(turn.stopReason) && <StopReasonFooter reason={turn.stopReason!} provider={provider} spentUsd={turn.usage?.spendPausedUsd} />}
              {showTimestamps && isLastBubble && turn.timestamp && (
                // The time steps left of the copy button, which sits in the corner.
                <div data-no-read /* Read aloud skips the time. */ className={`bubble-timestamp text-4xs text-fg-muted/60 text-right mt-1 -mb-0.5 select-none leading-none${showCopy ? ' pr-4' : ''}`}>
                  {formatBubbleTime(turn.timestamp)}
                </div>
              )}
              {showCopy && <ReplyCopyButton segments={segments} />}
            </ReadAloudShell>
          </div>
        );
        if (!failed) return reply(false);
        const card = reply(true);
        // A connection error becomes the No internet card only if the connection check confirms offline.
        return apiError === 'server_error' || apiError === 'unknown'
          ? <ClaudeConnectionNotice key={bubble.key} fallback={card} />
          : card;
      })}
    </>
  );
}, assistantTurnPropsAreEqual);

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
function ReplySteps({ steps, fileCount, skillCount, children }: { steps: ToolCallState[]; fileCount: number; skillCount: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const toolCount = steps.length;
  if (!toolCount && !fileCount && !skillCount) return null;
  const outcomes = steps.map(toolOutcome);
  const status = outcomes.includes('running')
    ? <BrailleSpinner size="sm" />
    : outcomes.at(-1) === 'failed' ? <FailIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : outcomes.includes('ended') ? <EndedIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : toolCount ? <CheckIcon className="w-3 h-3 shrink-0 text-fg-dim" />
    : <FilesGlyph className="w-3 h-3 shrink-0 text-fg-dim" />;
  const words = [
    toolCount ? `${toolCount} step${toolCount === 1 ? '' : 's'}` : '',
    fileCount ? `${fileCount} file${fileCount === 1 ? '' : 's'}` : '',
    skillCount ? `${skillCount} skill${skillCount === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' · ');
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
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
  content,
  planFilePath,
  allowedPrompts,
}: {
  content: string;
  planFilePath?: string;
  allowedPrompts?: unknown;
}) {
  const [showPrompts, setShowPrompts] = useState(() => getInitialExpanded());
  useExpandAllToggle(() => setShowPrompts(true), () => setShowPrompts(false));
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
            onClick={() => setShowPrompts((v) => !v)}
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
  toolGroups,
  toolCalls,
  sessionId,
  afterText = false,
  slim = false,
}: {
  slim?: boolean;
  groupIds: string[];
  toolGroups: Map<string, ToolGroupState>;
  toolCalls: Map<string, ToolCallState>;
  sessionId: string;
  afterText?: boolean;
}) {
  const toolIds = groupIds.flatMap((gid) => toolGroups.get(gid)?.toolIds ?? []);
  if (toolIds.length === 0) return null;

  const tools = toolIds
    .map((id) => toolCalls.get(id))
    // Skills, sent files and notifications are drawn elsewhere (or not at all).
    .filter((t): t is ToolCallState => t !== undefined && t.toolName !== 'Skill' && !isNotifyUserToolName(t.toolName) && !isSentFilesTool(t) && !isSentLinksTool(t) && !drawsAsMediaResult(t));

  if (tools.length === 0) return null;

  // Awaiting-approval tools draw at the bottom of the timeline. A Task whose HELPER asks stays put.
  const restTools = tools.filter((t) => t.status !== 'awaiting-approval');
  if (restTools.length === 0) return null;

  return (
    <div className={`my-0.5 space-y-0.5 ${afterText ? 'mt-1.5' : ''}`}>
      {restTools.length === 1 && !slim ? (
        <ToolCard tool={restTools[0]} sessionId={sessionId} />
      ) : (
        <CollapsedToolGroup tools={restTools} sessionId={sessionId} slim={slim} />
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
