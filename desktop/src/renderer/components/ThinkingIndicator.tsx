import { retryWaitLine } from './error-card-copy';
import { useState, useEffect, useRef } from 'react';
import BrailleSpinner from './BrailleSpinner';
import { useOnScreen } from '../state/on-screen-context';

// "Streaming" grace after the last token: bridges token gaps.
const STREAMING_GRACE_MS = 2_000;

/**
 * Coarse ETA on purpose: prefill slows as context grows, so early estimates run short.
 */
export function formatEta(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 2_000) return null;                       // a number here only flickers
  if (ms < 60_000) return `about ${Math.round(ms / 5_000) * 5}s left`;
  const mins = Math.round(ms / 60_000);
  return `about ${mins} min${mins === 1 ? '' : 's'} left`;
}

/**
 * Advance a progress reading between server reports, for display only. llama.cpp reports once per
 * batch, so raw values jump. Never passes 99% or runs more than one batch ahead, so a stalled
 * prefill visibly stops.
 */
export function interpolateProcessed(
  p: { processed?: number; promptTokens: number; timeMs?: number },
  msSinceReport: number,
  batchSize = 2048,
): number | undefined {
  if (p.processed == null || p.promptTokens <= 0) return p.processed;
  if (!p.timeMs || p.timeMs <= 0 || p.processed <= 0) return p.processed;
  const rate = p.processed / p.timeMs;                 // tokens per ms, measured
  const projected = p.processed + rate * Math.max(0, msSinceReport);
  const ceiling = Math.min(
    p.processed + batchSize,                           // at most one batch ahead
    Math.floor(p.promptTokens * 0.99),                 // never claim done
  );
  return Math.min(projected, Math.max(p.processed, ceiling));
}

/**
 * High-water mark so the percentage never goes backwards: extrapolation can overshoot, and a
 * warm-cache reading can come in low. A fresh one per prefill run.
 */
export function monotonic(): (v: number | undefined) => number | undefined {
  let high = -Infinity;
  return (v) => {
    if (v == null || !Number.isFinite(v)) return v;
    high = Math.max(high, v);
    return high;
  };
}

/** Label while the model reads: percentage and ETA as progress arrives. No token counts: they mean nothing here. */
export function prefillLabel(p: {
  promptTokens: number; source?: 'prompt' | 'tool-output';
  processed?: number; cached?: number; etaMs?: number | null;
}): string {
  const what = p.source === 'tool-output' ? 'Reading tool output' : 'Reading your prompt';
  const parts: string[] = [];
  if (p.processed != null && p.promptTokens > 0) {
    // 100% only when truly done: rounding reaches it at 99.5% while prefill still runs.
    const done = p.processed >= p.promptTokens;
    const pct = done ? 100 : Math.min(99, Math.floor((p.processed / p.promptTokens) * 100));
    parts.push(`${pct}%`);
  }
  const eta = formatEta(p.etaMs);
  if (eta) parts.push(eta);
  return parts.length > 0 ? `${what} — ${parts.join(', ')}…` : `${what}…`;
}

const THINKING_LINES = [
  'Thinking',
  'Cogitating',
  'Pondering',
  'Ruminating',
  'Noodling',
  'Percolating',
  'Brainstorming',
  'Deliberating',
  'Marinating',
  'Musing',
  'Contemplating',
  'Stewing',
  'Mulling it over',
  'Chewing on it',
  'Untangling',
  'Connecting dots',
  'Rearranging neurons',
  'Consulting the vibes',
  'Findangling',
  'Embellishing',
  'Simmering',
  'Calibrating',
  'Perplexing',
];

interface ThinkingIndicatorProps {
  /** Native only: provider silent. `willRetry` promises an auto-retry countdown. */
  stallWarning?: { retryInMs: number; willRetry: boolean; reason?: string } | null;
  /** Native prefill: reading a long prompt, not hanging. */
  promptProcessing?: { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number } | null;
  /** While output is fresh the indicator renders nothing. */
  lastOutputAt?: number | null;
  /** So a provider-error retry can name the provider. */
  providerType?: string | null;
  /** A sent picture is still being shrunk: nothing else is happening yet. */
  preparingPicture?: boolean;
}

export default function ThinkingIndicator({ stallWarning, promptProcessing, lastOutputAt, providerType, preparingPicture }: ThinkingIndicatorProps = {}) {
  // EVERY hook runs before any early return, or React throws "Rendered fewer hooks".
  const [lineIndex, setLineIndex] = useState(() =>
    Math.floor(Math.random() * THINKING_LINES.length),
  );
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [, forceTick] = useState(0);
  const [, setPrefillTick] = useState(0);
  const prefillSeenAt = useRef<{ key: string; at: number } | null>(null);
  // One clamp per prefill RUN, in a ref so re-renders don't reset it.
  const clampRef = useRef<((v: number | undefined) => number | undefined) | null>(null);
  // Timers stop in hidden chats; values derive from timestamps, so return is correct.
  const onScreen = useOnScreen();
  // When the current stall's countdown started.
  const stallStart = useRef<{ warning: object; at: number } | null>(null);

  // Rotate words only while not stalled.
  useEffect(() => {
    if (stallWarning || !onScreen) return;
    const id = setInterval(() => {
      setLineIndex(Math.floor(Math.random() * THINKING_LINES.length));
    }, 2500);
    return () => clearInterval(id);
  }, [stallWarning, onScreen]);

  // Stall countdown, derived from the stall's start time so a hidden chat shows the true number.
  // A new stallWarning object restarts it.
  useEffect(() => {
    if (!stallWarning) { stallStart.current = null; setSecondsLeft(0); return; }
    if (stallStart.current?.warning !== stallWarning) {
      stallStart.current = { warning: stallWarning, at: Date.now() };
    }
    const at = stallStart.current.at;
    const total = Math.ceil(stallWarning.retryInMs / 1000);
    let id: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      const elapsed = Date.now() - at;
      const n = Math.max(0, total - Math.floor(elapsed / 1000));
      setSecondsLeft(n);
      // Tick on whole seconds after the start; stop at zero.
      if (n > 0 && onScreen) id = setTimeout(update, 1000 - (elapsed % 1000));
    };
    update();
    return () => { if (id != null) clearTimeout(id); };
  }, [stallWarning, onScreen]);

  // Identity of the current server reading.
  const ppKey = promptProcessing
    ? `${promptProcessing.processed}/${promptProcessing.promptTokens}/${promptProcessing.timeMs ?? 0}`
    : '';
  // Stamped in an effect: mutating mid-render triggers React warnings.
  useEffect(() => {
    if (!promptProcessing) {
      prefillSeenAt.current = null;
      clampRef.current = null;   // next turn starts from zero
      return;
    }
    prefillSeenAt.current = { key: ppKey, at: Date.now() };
  }, [ppKey, promptProcessing]);

  // 250ms tick so extrapolation advances; paused while hidden.
  useEffect(() => {
    if (!promptProcessing || !onScreen) return;
    const id = setInterval(() => setPrefillTick((n) => n + 1), 250);
    return () => clearInterval(id);
  }, [promptProcessing, onScreen]);

  const streamingNow = lastOutputAt != null && Date.now() - lastOutputAt < STREAMING_GRACE_MS;
  useEffect(() => {
    // Hidden: returning re-renders and rechecks from the clock.
    if (!streamingNow || !onScreen) return;
    // Reappear once the grace expires.
    const remaining = STREAMING_GRACE_MS - (Date.now() - (lastOutputAt ?? 0));
    const id = setTimeout(() => forceTick((n) => n + 1), Math.max(50, remaining));
    return () => clearTimeout(id);
  }, [streamingNow, lastOutputAt, onScreen]);

  // ── Hooks done; conditional rendering from here ───────────────────────────
  //
  // Hide while output arrives (it is the proof of life), unless stalled.
  if (streamingNow && !stallWarning && !preparingPicture) return null;

  // Elapsed time for THIS reading. Compare the key: effects run after render, so the ref may
  // still hold the previous reading's stamp, which would project a full batch ahead.
  const since = prefillSeenAt.current?.key === ppKey ? Date.now() - prefillSeenAt.current.at : 0;
  const smoothedPrefill = promptProcessing
    ? {
      ...promptProcessing,
      // Never counts down (see monotonic).
      processed: (clampRef.current ??= monotonic())(interpolateProcessed(promptProcessing, since)),
      // ETA counts down between reports too.
      etaMs: promptProcessing.etaMs != null ? Math.max(0, promptProcessing.etaMs - since) : promptProcessing.etaMs,
    }
    : null;

  // A stall warning outranks prefill copy. A provider-error retry names its reason; the
  // stream watchdog has none.
  const retryLine = stallWarning?.reason ? retryWaitLine(stallWarning.reason, providerType, secondsLeft) : null;
  const label = retryLine ?? (stallWarning
    ? `This is taking a while, something may be wrong...${
        stallWarning.willRetry
          ? secondsLeft > 0 ? ` Trying again in ${secondsLeft}s...` : ' Trying again...'
          : ''
      }`
    : smoothedPrefill
      ? prefillLabel(smoothedPrefill)
      : preparingPicture ? 'Preparing your picture…' : THINKING_LINES[lineIndex]);

  return (
    // data-testid: the visible words are random. theme-engine glass targets `.in-view .bg-inset`.
    // select-none: Ctrl+A skips it.
    <div data-testid="thinking-indicator" className="flex items-center gap-2 px-4 py-1.5 in-view select-none">
      <div className="flex items-center gap-2 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5">
        <BrailleSpinner size="base" />
        <span className="text-sm text-fg-dim">
          {label}
        </span>
      </div>
    </div>
  );
}
