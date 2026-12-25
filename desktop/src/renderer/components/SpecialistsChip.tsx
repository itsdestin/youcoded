import { useState } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import { useSpecialistSummary, type SpecialistSummary, type HelperView, type AskSegment } from '../hooks/useSpecialists';
import { SpecialistAskBlock } from './specialists/SpecialistAskBlock';
import { SpecialistActions } from './specialists/SpecialistActions';
import { RunStatusLine } from './specialists/RunStatusLine';
import ToolBody, { AgentSections } from './tool-views/ToolBody';
import { askLine } from './tool-card/tool-display';
import { Callout, CARD_LEVEL_1, Dialog, Pill, SectionLabel, Tooltip } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { CheckIcon, FailIcon, QuestionIcon, StoppedIcon, EndedIcon, SubagentsIcon } from './Icons';
import { useScreenOpen } from '../shoot-mode';
import { liveReport } from '../state/native-run-facts';
import type { SessionRuntime } from '../state/status-widgets';
import { endedTag } from '../utils/tool-outcome';

const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The specialists status-bar chip and its management popup, where a session's helpers are managed (an ask buried
 * in a Task card is impossible to navigate). One card per helper, in the order a person asks: WHO → WHAT → HOW
 * FAR → WHAT IT NEEDS (ask with real buttons) → WHAT YOU CAN DO. Finished cards swap progress for a report
 * preview. Grouped Needs you → Working → Finished.
 */
// `compact` (the phone layout's pill row): state icon and count only; the tooltip/aria-label says the whole thing.
export default function SpecialistsChip({ sessionId, compact = false, runtime }: { sessionId: string | null | undefined; compact?: boolean; runtime?: SessionRuntime }) {
  const summary = useSpecialistSummary(sessionId ?? undefined);
  const [open, setOpen] = useState(false);
  useScreenOpen('chat/specialists', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  useEscClose(open, () => setOpen(false));
  if (summary.helpers.length === 0) return null;

  const { needsYou, working, finished, failed, stopped, ended, noun } = summary;
  // A Claude Code session says "subagents", its own word; native hires stay "specialists".
  const plural = `${noun}s`;
  const Noun = noun === 'subagent' ? 'Subagents' : 'Specialists';
  const label = needsYou > 0
    ? `${needsYou} need${needsYou === 1 ? 's' : ''} you`
    : working > 0
      // Capitalised in the chip only: it names a thing, like a tab.
      ? `${working} ${working === 1 ? Noun.slice(0, -1) : Noun}`
      // Failures and stops are said as such, never folded into "finished" with a check; failures first.
      // No finished count: it would count only the loaded part of the chat and only grow.
      // Antigravity's "ended" is treated like "stopped": shown only while nothing has finished.
      : [failed > 0 && `${failed} failed`, stopped > 0 && finished === 0 && `${stopped} stopped`, ended > 0 && finished === 0 && `${ended} ended`]
        .filter(Boolean).join(' · ') || Noun;
  const tooltip = needsYou > 0
    ? `${needsYou} ${noun} ask${needsYou === 1 ? '' : 's'} waiting on you — click to answer`
    : working > 0
      ? `${working} ${working === 1 ? noun : plural} working — click to manage`
      : failed > 0
        ? `${failed} ${failed === 1 ? noun : plural} failed — click to see`
        : stopped > 0 && finished === 0
          ? `${stopped} ${stopped === 1 ? noun : plural} stopped — click to see`
          : ended > 0 && finished === 0
            ? `${ended} ${ended === 1 ? noun : plural} ended — click to see`
          : `${Noun} finished in the background — click to see`;

  return (
    <>
      <Tooltip text={tooltip}>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border cursor-pointer hover:brightness-125 transition-colors"
        style={needsYou > 0
          // Amber = the same "waiting on you" tone the permission chip family uses.
          // Words in the text colour, amber in the tint and outline (small-fixes-3#SF3-10).
          ? { backgroundColor: 'rgba(251,191,36,0.15)', color: 'var(--fg-2)', borderColor: 'rgba(251,191,36,0.5)' }
          : { backgroundColor: 'var(--inset)', color: 'var(--fg-muted)', borderColor: 'var(--edge-dim)' }}
        aria-label={tooltip}
        data-testid="specialists-chip"
      >
        {needsYou > 0 ? <QuestionIcon className="w-3 h-3" />
          : working > 0 ? <BrailleSpinner size="xs" />
          : failed > 0 ? <FailIcon className="w-3 h-3" />
          : stopped > 0 && finished === 0 ? <StoppedIcon className="w-3 h-3" />
          : ended > 0 && finished === 0 ? <EndedIcon className="w-3 h-3" />
          : <SubagentsIcon className="w-3 h-3" />}
        <span>{compact && needsYou === 0 && working > 0 ? working : label}</span>
      </button>
      </Tooltip>
      {open && (
        <Dialog
          screen="chat/specialists"
          open
          title={Noun}
          onClose={() => setOpen(false)}
          subtitle={[
            needsYou > 0 ? `${needsYou} waiting on you` : null,
            working > 0 ? `${working} working` : null,
            failed > 0 ? `${failed} failed` : null,
            stopped > 0 ? `${stopped} stopped` : null,
            ended > 0 ? `${ended} ended` : null,
          ].filter(Boolean).join(' · ')}
          size="document"
        >
          <SpecialistManager summary={summary} sessionId={sessionId ?? undefined} canResume={runtime !== 'antigravity'} onJump={() => setOpen(false)} />
        </Dialog>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------

// WHY SectionLabel, not a hand-typed eyebrow class (labels batch, guide: no
// spaced capitals — decisions H-3/L-1…L-4). Padding lives on a wrapper below
// — SectionLabel owns only margin/layout (design lint no-restyle).
const SECTION_LABEL_WRAPPER_CLASS = 'px-1 pt-1 pb-1.5';

function SpecialistManager({ summary, sessionId, canResume, onJump }: { summary: SpecialistSummary; sessionId?: string; canResume: boolean; onJump: () => void }) {
  const groups: Array<{ id: HelperView['group']; label: string }> = [
    { id: 'needs-you', label: 'Needs you' },
    { id: 'working', label: 'Working' },
    { id: 'finished', label: summary.ended > 0 ? 'Ended' : 'Finished' }, // "Finished" would say more than is known
  ];
  return (
    <div className="space-y-4">
      {groups.map(g => {
        const items = summary.helpers.filter(h => h.group === g.id);
        if (items.length === 0) return null;
        return (
          <section key={g.id}>
            <div className={SECTION_LABEL_WRAPPER_CLASS}>
              <SectionLabel>{g.label}</SectionLabel>
            </div>
            <div className="space-y-2">
              {items.map(h => <HelperCard key={h.run.childId} h={h} sessionId={sessionId} canResume={canResume} onJump={onJump} />)}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** Status pill — the one word that answers "what state is this helper in". */
function StatusPill({ h }: { h: HelperView }) {
  // Every state is the shared Pill. Words stay in the text colour; amber is in the tint and outline.
  if (h.group === 'needs-you') return <Pill tone="warning" className="gap-1"><QuestionIcon className="w-3 h-3" />Needs you</Pill>;
  // Green, not blue: StatusDot.tsx reads green = Working, blue = Response ready.
  // The word stays on a theme text colour, green in the ring and tint (SessionStrip's STATUS_PILL): #4CAF50 as
  // text measures ~1.5-2:1 on the light themes (floor 4.5:1). Re-measure before using text-green-400.
  if (h.run.status === 'running') return <Pill tone="ok" className="gap-1"><BrailleSpinner size="xs" />{h.run.stale ? 'May be stuck' : 'Working'}</Pill>;
  if (h.run.status === 'interrupted' || h.run.status === 'ended') {
    const Icon = h.run.status === 'ended' ? EndedIcon : StoppedIcon;
    return <Pill tone="neutral" className="gap-1"><Icon className="w-3 h-3" />{sentence(endedTag(h.tool.ccBackground) || 'ended')}</Pill>;
  }
  // Fix: `danger` was never a real token (no --color-danger anywhere in globals.css,
  // confirmed by building the stylesheet and finding zero `danger` output) — this
  // pill rendered with NO color at all. `destructive` is the app's real semantic
  // token for this state (see globals.css comment above --color-destructive-fg).
  if (h.run.status === 'failed' || liveReport(h.tool)?.status === 'failed') return <Pill tone="danger" className="gap-1"><FailIcon className="w-3 h-3" />Failed</Pill>;
  return <Pill tone="neutral" className="gap-1"><CheckIcon className="w-3 h-3" />Finished</Pill>;
}

function HelperCard({ h, sessionId, canResume, onJump }: { h: HelperView; sessionId?: string; canResume: boolean; onJump: () => void }) {
  const { run, tool } = h;
  const first = run.title.split(' ')[0];
  const done = h.group === 'finished';
  const jump = () => { jumpToCard(h.parentToolCallId); onJump(); };
  // WHAT IT NEEDS: each ask is the shared compact Callout, request and buttons on one line, inset in the card.
  const asks = h.asks.map(seg => {
    // The password card is whole by itself: it says who asks and what for.
    if (seg.passwordAsk) return <div key={seg.passwordAsk.requestId} data-testid="helper-card-ask"><SpecialistAskBlock segment={seg} sessionId={sessionId} specialistName={first} compact /></div>;
    const { wants, label } = askLine(first, segToTool(seg));
    const subject = askSubject(seg.input);
    // Buttons never stand beside a shortened line: the whole request is open above them.
    const whole = !seg.requestId?.startsWith('agy:');
    const said = (
      <div className="text-xs leading-snug">
        <span className="font-medium text-fg">{wants}</span>
        {subject && subject !== label && !(whole && seg.input?.command) && <div className="text-2xs font-mono text-fg-dim break-all">{subject}</div>}
      </div>
    );
    return (
      <Callout key={seg.requestId} tone="warning" compact>
        <div data-testid="helper-card-ask">
          {whole && <>{said}<div className="step-held step-held-flush"><ToolBody tool={segToTool(seg)} sessionId={sessionId} /></div></>}
          <SpecialistAskBlock segment={seg} sessionId={sessionId} specialistName={first} compact leading={whole ? undefined : said} />
        </div>
      </Callout>
    );
  });

  return (
    <div
      // No amber outline: "Needs you" is said by the status pill and notice box, not by repainting the card.
      // CARD_LEVEL_1 is the shared first-level card.
      className={`${CARD_LEVEL_1} overflow-hidden ${done ? 'opacity-80' : ''}`}
      data-testid={`helper-card-${run.childId}`}
    >
      {/* ── WHO / WHAT / HOW FAR ─────────────────────────────────────────── */}
      <div className="px-3 pt-2.5 pb-2 space-y-1.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <div className="min-w-0 flex-1 text-2xs text-fg-muted leading-snug">
            {/* The name is the link to the card (dotted underline says out-link); no separate Show-in-chat button. */}
            {/* A helper whose card is not loaded has nowhere to jump to, so its name is plain text, not a dead link. */}
            {h.parked ? <span className="text-sm font-semibold text-fg">{run.title}</span> : (
            <Tooltip text="Show this specialist's card in the conversation">
            <button
              type="button"
              onClick={jump}
              className="text-sm font-semibold text-fg text-left align-baseline underline decoration-dotted decoration-fg-muted underline-offset-2 hover:decoration-fg"
            >
              {run.title}
            </button>
            </Tooltip>
            )}
                {/* No role tag: the helper's name already says it. */}
            {/* A CC subagent has no model line (Claude Code does not report which
                model ran it), so its TYPE — Explore / Plan / general-purpose —
                takes that slot: with `description` used as the name above, the
                type is what tells two same-shaped helpers apart. */}
            {h.agentTypeLabel && h.agentTypeLabel !== run.title ? ` · ${h.agentTypeLabel}` : ''}
            {run.model ? ` · on ${run.model.label}` : ''}
            {run.background && run.status === 'running' ? ' · in the background' : ''}
          </div>
              {/* Top-right: Note / Stop while running, else the status pill. */}
          {/* Send-a-note / Stop go through the `specialists:*` channels, which
              only the native engine implements — a CC subagent gets the status
              pill instead. Offering dead buttons is worse than offering none. */}
          {run.status === 'running' && sessionId && h.kind === 'native'
            ? <div className="shrink-0"><SpecialistActions sessionId={sessionId} run={run} compact /></div>
            : <StatusPill h={h} />}
        </div>
        {run.description && <div className="text-xs text-fg-2">{run.description}</div>}
        <RunStatusLine run={run} report={liveReport(tool)} elapsedUnknown={h.elapsedUnknown} canResume={canResume} waiting={h.waiting} />
        {/* The chat card's own Briefing / Activity / Report sections (one representation of a helper's work). Ask
            buttons inside Activity are suppressed: the band below has them. */}
        <AgentSections tool={tool} sessionId={sessionId} suppressAsk accordion />
      </div>

      {/* At the card's foot, after Briefing and Activity. */}
      {asks.length > 0 && <div className="px-3 pb-3 space-y-2">{asks}</div>}
    </div>
  );
}

/** The exact thing being approved, in full — a command, a path, a URL — not
 *  the card's abbreviated "· cache/" detail. */
function askSubject(input: Record<string, unknown>): string {
  for (const k of ['command', 'file_path', 'path', 'url', 'pattern']) {
    const v = input[k];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

function segToTool(seg: AskSegment) {
  return { toolUseId: seg.toolUseId, toolName: seg.toolName, input: seg.input, status: seg.status };
}

/** Scroll the launching Task card into view and flash it. ToolCard stamps
 *  `data-tool-use-id` on its root for exactly this. */
export function jumpToCard(toolUseId: string): void {
  const el = document.querySelector<HTMLElement>(`[data-tool-use-id="${CSS.escape(toolUseId)}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('specialist-jump-flash');
  setTimeout(() => el.classList.remove('specialist-jump-flash'), 1600);
}
