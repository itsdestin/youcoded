// The opened list of a reply's steps: one slim box each, about ten tall, then it scrolls.
import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { useCardOpen } from '../../hooks/useExpandAllToggle';
import { KindIcon } from '../ask-card/glyphs';
import BrailleSpinner from '../BrailleSpinner';
import { ChevronIcon } from '../Icons';
import MarkdownContent from '../MarkdownContent';
import ToolCard from '../ToolCard';

export interface ReasoningStep { id: string; content: string; live?: boolean }
export type Step = { tool: ToolCallState; reasoning?: undefined } | { reasoning: ReasoningStep; tool?: undefined };
const keyOf = (s: Step) => (s.tool ? s.tool.toolUseId : s.reasoning.id);

const CHUNK = 50;
/** This near an end counts as being at it. */
const NEAR_PX = 24;

function ReasoningRow({ step, sessionId }: { step: ReasoningStep; sessionId: string }) {
  const [open, toggle] = useCardOpen(`reasoning:${sessionId}:${step.id}`);
  return (
    <div className="step-box">
      <button type="button" onClick={toggle} aria-expanded={open} className="step-head hover:bg-inset/50 transition-colors select-none">
        {step.live ? <BrailleSpinner size="sm" /> : <KindIcon name="thought" className="w-3.5 h-3.5 text-fg-muted" />}
        <span className="flex-1 text-xs text-fg-2">Reasoning</span>
        <ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={open} />
      </button>
      {open && <><div className="tapered-rule" /><div className="step-body scroll-mask-y overflow-y-auto px-2.5 py-2 text-xs text-fg-2"><MarkdownContent content={step.content} incremental /></div></>}
    </div>
  );
}

/** `working`: starts at the newest step and stays with it until the reader scrolls up. */
export function StepList({ steps, sessionId, working }: { steps: readonly Step[]; sessionId: string; working: boolean }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(working);
  // Only [from, to) is drawn: a turn can hold hundreds of steps.
  const [range, setRange] = useState(() => (working ? { from: Math.max(0, steps.length - CHUNK), to: Infinity } : { from: 0, to: CHUNK }));
  const from = follow ? Math.max(range.from, steps.length - 2 * CHUNK) : range.from;
  const shown = steps.slice(from, follow ? undefined : range.to);
  const last = steps[steps.length - 1];

  useLayoutEffect(() => {
    // Past the end on purpose: the browser stops at the bottom, and no height is read.
    if (follow && boxRef.current) boxRef.current.scrollTop = 1e7;
  }, [follow, steps.length, last]);

  // Older steps go in above without moving what is being read.
  const heldBottom = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el && heldBottom.current !== null) el.scrollTop = el.scrollHeight - heldBottom.current;
    heldBottom.current = null;
  }, [from]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    const below = el.scrollHeight - el.clientHeight - el.scrollTop;
    const atEnd = below <= NEAR_PX && (follow || range.to >= steps.length);
    if (atEnd !== follow && (working || !atEnd)) {
      setRange({ from, to: Infinity });
      setFollow(atEnd);
    }
    if (el.scrollTop < 4 * NEAR_PX && from > 0 && !atEnd) {
      heldBottom.current = el.scrollHeight - el.scrollTop;
      setRange({ from: Math.max(0, from - CHUNK), to: Infinity });
    } else if (below < 8 * NEAR_PX && range.to < steps.length) setRange({ from, to: range.to + CHUNK });
  };

  // Opening a step means reading it, so the list stops moving under it.
  const hold = () => { if (follow) { setRange({ from, to: Infinity }); setFollow(false); } };

  // An opened step is brought whole into the part of the list the fades leave clear.
  const showWhole = (e: MouseEvent) => {
    // The page still shows how it was before this press.
    const head = (e.target as HTMLElement).closest<HTMLElement>('.step-head[aria-expanded="false"]');
    const step = head?.closest<HTMLElement>('.step-box');
    if (step) requestAnimationFrame(() => {
      const list = boxRef.current?.getBoundingClientRect();
      if (!list || !step.isConnected || head!.getAttribute('aria-expanded') !== 'true') return;
      const box = step.getBoundingClientRect();
      const over = Math.max(0, box.bottom - (list.bottom - NEAR_PX));
      boxRef.current!.scrollTop += box.top - over < list.top + NEAR_PX ? box.top - list.top - NEAR_PX : over;
    });
  };

  return (
    <div ref={boxRef} onScroll={onScroll} onClick={showWhole} onClickCapture={hold} className="step-list scroll-mask-y scroll-mask--chips overflow-y-auto px-1.5 pb-1.5 space-y-1" data-testid="step-list" tabIndex={0}>
      {shown.map((s) => (s.tool
        ? <ToolCard key={keyOf(s)} tool={s.tool} sessionId={sessionId} inGroup />
        : <ReasoningRow key={keyOf(s)} step={s.reasoning} sessionId={sessionId} />))}
    </div>
  );
}
