import { useState, useCallback, memo } from 'react';
import { isNotifyUserToolName } from '../../../shared/notify-user';
import type { SubagentSegment } from '../../../shared/types';
import MarkdownContent from '../MarkdownContent';
import ToolBody from './ToolBody';
import { askLine, friendlyToolDisplay } from '../tool-card/tool-display';
import { isAgyAsk } from './AgyAskDetails';
import { SpecialistAskBlock } from '../specialists/SpecialistAskBlock';
import { AgentStepDetails } from './LinkedAgentViews';
import { CheckIcon, FailIcon, ChevronIcon, QuestionIcon, NoteIcon, StoppedIcon } from '../Icons';
import { checkStopReason, notRunKind } from '../../../shared/tool-result-words';
import BrailleSpinner from '../BrailleSpinner';
import { useExpandAllToggle, getInitialExpanded } from '../../hooks/useExpandAllToggle';
import { segmentToToolState, needsUserAnswer } from '../../utils/specialist-cards';

/**
 * A subagent's inline timeline inside the parent AgentView card, mirroring the chat: consecutive tool calls form a
 * group of compact rows with the chat's natural-language titles, text between groups renders as prose, and each
 * row expands to its ToolBody. A NATIVE specialist's permission ask renders here (the row grows the same buttons);
 * steers show as 'note' rows and the child's reasoning as a collapsed 'thinking' row. The left border frames the
 * nested work.
 */
export function SubagentTimeline({ segments, sessionId, specialistName, suppressAsk = false }: {
  segments: SubagentSegment[];
  /** Needed only for a nested ask's response dispatch + folder name. */
  sessionId?: string;
  /** First name of the helper, for the ask/note copy ("Wren wants to…"). */
  specialistName?: string;
  /** Host already renders the ask's buttons elsewhere (the specialists popup's
   *  band): keep the ? row, drop the buttons, so one ask never shows twice
   *  in one card. */
  suppressAsk?: boolean;
}) {
  if (!segments || segments.length === 0) return null;
  const groups = groupSegments(segments);
  return (
    <div className="subagent-timeline space-y-2 text-xs">
      {groups.map(g =>
        g.kind === 'text' ? <SubagentText key={g.id} content={g.content} />
        : g.kind === 'thinking' ? <SubagentThinking key={g.id} content={g.content} />
        : g.kind === 'note' ? <SubagentNote key={g.id} content={g.content} from={g.from} specialistName={specialistName} />
        : <SubagentToolGroup key={g.id} tools={g.tools} sessionId={sessionId} specialistName={specialistName} suppressAsk={suppressAsk} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Grouping — bundle consecutive tool segments so they render together,
// matching how the main chat timeline groups tool calls.
// ---------------------------------------------------------------------------

type RenderGroup =
  | { kind: 'text'; id: string; content: string }
  | { kind: 'thinking'; id: string; content: string }
  | { kind: 'note'; id: string; content: string; from: 'user' | 'assistant' }
  | { kind: 'tools'; id: string; tools: ToolSegment[] };

type ToolSegment = Extract<SubagentSegment, { type: 'tool' }>;

function groupSegments(segments: SubagentSegment[]): RenderGroup[] {
  const groups: RenderGroup[] = [];
  let currentTools: ToolSegment[] | null = null;
  for (const seg of segments) {
    if (seg.type === 'tool' && isNotifyUserToolName(seg.toolName)) continue; // WHY: a helper's notification reaches nobody, and the chat draws none
    if (seg.type === 'tool') {
      if (!currentTools) {
        currentTools = [];
        groups.push({ kind: 'tools', id: `tg-${seg.id}`, tools: currentTools });
      }
      currentTools.push(seg);
    } else if (seg.type === 'note') {
      currentTools = null;
      groups.push({ kind: 'note', id: seg.id, content: seg.content, from: seg.from });
    } else if (seg.type === 'thinking') {
      currentTools = null;
      groups.push({ kind: 'thinking', id: seg.id, content: seg.content });
    } else {
      currentTools = null;
      groups.push({ kind: 'text', id: seg.id, content: seg.content });
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Text bubble — subagent narration between tool groups.
// ---------------------------------------------------------------------------

function SubagentText({ content }: { content: string }) {
  return (
    <div className="text-fg-dim">
      <MarkdownContent content={content} />
    </div>
  );
}

// The child's reasoning — collapsed by default (same disclosure the main
// chat's reasoning bubble uses), so a chatty local model doesn't bury the
// tool rows. Never rendered in the parent's own thinking bubble.
function SubagentThinking({ content }: { content: string }) {
  const [open, setOpen] = useState(() => getInitialExpanded());
  useExpandAllToggle(() => setOpen(true), () => setOpen(false));
  return (
    <div className="rounded-lg border border-dashed border-edge-dim/60 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 px-3 py-1 text-left hover:bg-inset/50 transition-colors"
      >
        <span className="text-xs italic text-fg-muted">Thinking</span>
        <ChevronIcon className="w-3 h-3 shrink-0 text-fg-muted ml-auto" expanded={open} />
      </button>
      {open && (
        <div className="px-3 pb-2 text-fg-muted italic">
          <MarkdownContent content={content} />
        </div>
      )}
    </div>
  );
}

// A steer — the note the user or the assistant sent mid-run. Reads as an
// aside in the trail: who sent it, then the text.
function SubagentNote({ content, from, specialistName }: { content: string; from: 'user' | 'assistant'; specialistName?: string }) {
  const who = from === 'user' ? 'You' : 'The assistant';
  return (
    <div className="flex items-start gap-1.5 px-3 py-1 rounded-lg bg-inset/40 border border-edge-dim/60">
      <NoteIcon className="w-3 h-3 shrink-0 text-fg-muted mt-0.5" />
      <div className="min-w-0 text-fg-dim">
        <span className="font-medium text-fg-2">{who}</span>
        <span className="text-fg-muted"> sent {specialistName ?? 'the specialist'} a note: </span>
        <span>{content}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool group — one slim box per step, as in the main chat's opened list (StepList).
// ---------------------------------------------------------------------------

function SubagentToolGroup({ tools, sessionId, specialistName, suppressAsk }: { tools: ToolSegment[]; sessionId?: string; specialistName?: string; suppressAsk?: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    getInitialExpanded() ? new Set(tools.map(t => t.id)) : new Set()
  );
  // WHY: useCallback (empty deps — the functional setExpanded form closes over
  // nothing) keeps `toggle` REFERENTIALLY STABLE across renders, so it can be
  // passed straight through as a memoized row's prop instead of baked into a
  // fresh per-row closure. A streaming subagent re-renders this group on every
  // new tool event; older segment objects keep their identity (chat-reducer.ts
  // appends rather than cloning), so SubagentToolRow's memo only pays off if
  // `toggle` (and the row's own primitive `id`) don't also churn every time.
  const toggle = useCallback((id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Ctrl+O: expand opens every row in this group; collapse empties the set.
  useExpandAllToggle(
    () => setExpanded(new Set(tools.map(t => t.id))),
    () => setExpanded(new Set()),
  );
  return (
    <div className="space-y-1">
      {tools.map((t) => (
        <SubagentToolRow
          key={t.id}
          segment={t}
          expanded={expanded.has(t.id)}
          id={t.id}
          toggle={toggle}
          sessionId={sessionId}
          specialistName={specialistName}
          suppressAsk={suppressAsk}
        />
      ))}
    </div>
  );
}

// Memoised so toggling ONE row's `expanded` doesn't re-render every row of a dense subagent (contentVisibility:auto
// only cheapens paint). `id` + `toggle` instead of a bound `onToggle` keep props stable: `toggle` never changes
// identity and `id` is a primitive.
const SubagentToolRow = memo(function SubagentToolRow({
  segment, expanded, id, toggle, sessionId, specialistName, suppressAsk,
}: {
  segment: ToolSegment;
  expanded: boolean;
  id: string;
  toggle: (id: string) => void;
  sessionId?: string;
  specialistName?: string;
  suppressAsk?: boolean;
}) {
  const tool = segmentToToolState(segment);
  // Same natural-language title derivation the main ChatView uses for its
  // ToolCards, so subagent rows read like "Reading <file name>" rather than
  // "READ /path/to/config.ts".
  const { label, detail } = friendlyToolDisplay(tool);
  // needsUserAnswer, not a bare requestId check: a nested password ask is 'awaiting-approval' too, with no
  // requestId of its own on this row.
  const awaiting = needsUserAnswer(segment);
  const blockedWhy = checkStopReason(segment.error);
  const isStep = segment.toolName === 'AgentStep';
  // Buttons never stand beside a shortened line: the whole request is open above them.
  const asksHere = awaiting && !suppressAsk && !isStep;
  const open = expanded || asksHere;

  return (
    <div
      className="step-box"
      style={{ contentVisibility: 'auto' }}
    >
      <button
        type="button"
        onClick={() => toggle(id)}
        aria-expanded={open}
        className="step-head hover:bg-inset/50 transition-colors"
      >
        <StatusIcon status={segment.status} error={segment.error} />
        <span className="text-xs text-fg-2">
          {awaiting ? askLine((isAgyAsk(tool) && segment.askedBy?.title) || specialistName || 'The specialist', tool).wants : label}
        </span>
        {detail && (
          <span className="text-xs text-fg-muted truncate flex-1 min-w-0">{detail}</span>
        )}
        <ChevronIcon className="w-3 h-3 shrink-0 text-fg-muted ml-auto" expanded={open} />
      </button>
      {blockedWhy && <div className="pb-2 pl-8 pr-2.5 text-xs leading-snug text-fg-2 break-words">Blocked. {blockedWhy}</div>}
      {/* An outside agent's ask: the whole command or change sits above its buttons. */}
      {asksHere && <ToolBody tool={tool} sessionId={sessionId} />}
      {awaiting && isStep && <AgentStepDetails tool={tool} />}
      {awaiting && !suppressAsk && (
        <SpecialistAskBlock segment={segment} sessionId={sessionId} specialistName={specialistName} />
      )}
      {expanded && !asksHere && !(awaiting && isStep) && <ToolBody tool={tool} sessionId={sessionId} />}
    </div>
  );
});

function StatusIcon({ status, error }: { status: ToolSegment['status']; error?: string }) {
  if (status === 'running') return <BrailleSpinner size="xs" />;
  if (status === 'awaiting-approval') return <QuestionIcon className="w-3 h-3 shrink-0 text-fg-dim" />;
  // Stopped or refused is grey, as on a top-level card.
  if (status === 'failed' && notRunKind(error)) return <StoppedIcon className="w-3 h-3 shrink-0 text-fg-dim" />;
  if (status === 'failed')  return <FailIcon  className="w-3 h-3 shrink-0 text-fg-dim" />;
  return <CheckIcon className="w-3 h-3 shrink-0 text-fg-dim" />;
}

// ---------------------------------------------------------------------------

