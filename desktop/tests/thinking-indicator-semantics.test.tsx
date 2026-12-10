// @vitest-environment jsdom
// The thinking indicator answers one question, "is it alive?", and appears ONLY when the user has no other evidence of progress (no spinner
// during live token output; ChatView already suppresses it for running tools and pending approvals, `lastOutputAt` covers streaming).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import React from 'react';
import ThinkingIndicator from '../src/renderer/components/ThinkingIndicator';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ThinkingIndicator — when it may appear at all', () => {
  it('renders NOTHING while output is actively arriving', () => {
    const { container } = render(<ThinkingIndicator lastOutputAt={Date.now()} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders once output has paused past the grace window', () => {
    const { container } = render(<ThinkingIndicator lastOutputAt={Date.now() - 10_000} />);
    expect(container.innerHTML).not.toBe('');
  });

  it('renders when no output has ever arrived — the first-token wait', () => {
    const { container } = render(<ThinkingIndicator lastOutputAt={null} />);
    expect(container.innerHTML).not.toBe('');
  });

  it('a stall warning OUTRANKS streaming — if something may be wrong, say so', () => {
    // WHY: suppressing a genuine "this may be broken" warning because a token landed a moment ago would hide the message the user most needs.
    render(
      <ThinkingIndicator
        lastOutputAt={Date.now()}
        stallWarning={{ retryInMs: 15_000, willRetry: true }}
      />,
    );
    expect(screen.getByText(/taking a while/i)).toBeTruthy();
  });
});

describe('ThinkingIndicator — what it says while waiting', () => {
  it('names the prompt on the first step, and tool output after a tool call', () => {
    // WHY kept: the "your prompt" cause once appeared after a Read, where the new context is the file, not anything the user typed.
    const first = render(<ThinkingIndicator promptProcessing={{ promptTokens: 25_000, budgetMs: 600_000, source: 'prompt' }} />);
    expect(screen.getByText(/25,000/)).toBeTruthy();
    expect(screen.getByText(/prompt/i)).toBeTruthy();
    first.unmount();
    render(<ThinkingIndicator promptProcessing={{ promptTokens: 98_000, budgetMs: 600_000, source: 'tool-output' }} />);
    expect(screen.getByText(/98,000/)).toBeTruthy();
    expect(screen.queryByText(/prompt/i)).toBeNull();
  });

  it('falls back to the generic rotation with no prefill payload', () => {
    render(<ThinkingIndicator />);
    expect(screen.queryByText(/Reading your prompt|Reading tool output/)).toBeNull();
  });

  it('a stall warning outranks the prefill notice too', () => {
    render(
      <ThinkingIndicator
        promptProcessing={{ promptTokens: 25_000, budgetMs: 600_000, source: 'prompt' }}
        stallWarning={{ retryInMs: 15_000, willRetry: false }}
      />,
    );
    expect(screen.getByText(/taking a while/i)).toBeTruthy();
    expect(screen.queryByText(/Reading your prompt/)).toBeNull();
  });
});

import { formatEta, prefillLabel, interpolateProcessed, monotonic } from '../src/renderer/components/ThinkingIndicator';
import { OnScreenContext } from '../src/renderer/state/on-screen-context';
import BrailleSpinner from '../src/renderer/components/BrailleSpinner';

describe('formatEta — deliberately coarse', () => {
  // Nearly over says nothing (a number would flicker toward zero); seconds round to 5s buckets; missing or nonsense input is null rather than NaN.
  it.each([1_500, null, undefined, NaN, -5])('formatEta(%s) says nothing', (ms) => {
    expect(formatEta(ms as any)).toBeNull();
  });

  it('rounds seconds to multiples of 5 and switches to minutes (singular vs plural) for long waits', () => {
    expect(formatEta(9_894)).toMatch(/10/);
    expect(formatEta(23_100)).toMatch(/25/);
    expect(formatEta(61_000)).toMatch(/\b1 min\b(?!s)/);
    expect(formatEta(200_000)).toMatch(/\b3 mins\b/);
  });
});

describe('prefillLabel', () => {
  it('states the size when there is no live progress yet, and a percentage once progress is reported', () => {
    expect(prefillLabel({ promptTokens: 25_000, source: 'prompt' })).toContain('25,000');
    const label = prefillLabel({ promptTokens: 5_519, processed: 2_048, source: 'prompt', etaMs: 9_894 });
    expect(label).toContain('37%');
    expect(label).toContain('5,519');
    expect(label).toMatch(/10s/); // the rounded time left rides along
  });

  it('still names tool output (not the prompt) with live progress attached', () => {
    const label = prefillLabel({ promptTokens: 98_000, processed: 49_000, source: 'tool-output', etaMs: 30_000 });
    expect(label).toContain('50%');
    expect(label).not.toMatch(/prompt/i);
    expect(prefillLabel({ promptTokens: 98_000, source: 'prompt' })).toMatch(/prompt/i);
  });

  it('omits the ETA when none can be projected', () => {
    const withEta = prefillLabel({ promptTokens: 5_519, processed: 0, source: 'prompt', etaMs: 30_000 });
    const without = prefillLabel({ promptTokens: 5_519, processed: 0, source: 'prompt', etaMs: null });
    expect(without).toContain('0%');
    expect(without.length).toBeLessThan(withEta.length);
    expect(without).not.toMatch(/\b30\b/);
  });

  it('never shows more than 100%', () => {
    expect(prefillLabel({ promptTokens: 100, processed: 130, source: 'prompt' })).toContain('100%');
    expect(prefillLabel({ promptTokens: 100, processed: 130, source: 'prompt' })).not.toMatch(/1[1-9]\d%/);
  });
});

// Smoothing: llama.cpp reports once per 2,048-token batch (a 7,149-token prompt yields ~4 readings: 0, 29, 57, 100%), which reads as broken,
// so we extrapolate between reports from the rate the server itself measured.
describe('interpolateProcessed', () => {
  const READING = { processed: 2048, promptTokens: 7149, timeMs: 20_000 };  // ~102 tok/s

  it('advances between reports instead of sitting frozen', () => {
    const at0 = interpolateProcessed(READING, 0)!;
    const at5s = interpolateProcessed(READING, 5_000)!;
    expect(at0).toBe(2048);
    expect(at5s).toBeGreaterThan(at0);
  });

  it('never advances more than one batch past the last real reading', () => {
    // A stalled prefill must visibly STOP, not glide to the finish line.
    expect(interpolateProcessed(READING, 10 * 60_000)!).toBeLessThanOrEqual(2048 + 2048);
  });

  it('never claims completion the server has not confirmed', () => {
    const nearEnd = { processed: 7100, promptTokens: 7149, timeMs: 60_000 };
    expect(interpolateProcessed(nearEnd, 10 * 60_000)!).toBeLessThan(7149);
  });

  it('never moves backwards from the reported value', () => {
    const late = { processed: 7148, promptTokens: 7149, timeMs: 60_000 };
    expect(interpolateProcessed(late, 5_000)!).toBeGreaterThanOrEqual(7148);
  });

  it('leaves a reading alone when there is no rate to extrapolate from', () => {
    expect(interpolateProcessed({ processed: 0, promptTokens: 7149, timeMs: 0 }, 5_000)).toBe(0);
    expect(interpolateProcessed({ promptTokens: 7149 } as any, 5_000)).toBeUndefined();
  });
});

// WHY (rules of hooks): the suppression branch once sat ABOVE the prefill hooks, so an early-returning render ran fewer hooks than the last and React threw "Rendered fewer hooks than expected", taking down the chat view. These drive the exact transitions.
describe('ThinkingIndicator — hook order survives every transition', () => {
  it('survives toggling from suppressed to shown and back', () => {
    const { rerender, container } = render(<ThinkingIndicator lastOutputAt={Date.now()} />);
    expect(container.innerHTML).toBe('');

    expect(() => rerender(<ThinkingIndicator lastOutputAt={Date.now() - 10_000} />)).not.toThrow();
    expect(container.innerHTML).not.toBe('');

    expect(() => rerender(<ThinkingIndicator lastOutputAt={Date.now()} />)).not.toThrow();
    expect(container.innerHTML).toBe('');
  });

  it('survives gaining and losing a prefill reading while suppressed', () => {
    const { rerender } = render(<ThinkingIndicator lastOutputAt={Date.now()} />);
    expect(() => {
      rerender(<ThinkingIndicator lastOutputAt={Date.now()} promptProcessing={{ promptTokens: 5000, budgetMs: 0, processed: 100, timeMs: 500 }} />);
      rerender(<ThinkingIndicator lastOutputAt={Date.now() - 10_000} promptProcessing={{ promptTokens: 5000, budgetMs: 0, processed: 2048, timeMs: 5000 }} />);
      rerender(<ThinkingIndicator lastOutputAt={Date.now()} />);
    }).not.toThrow();
  });

  it('survives a stall warning appearing during suppression', () => {
    const { rerender, container } = render(<ThinkingIndicator lastOutputAt={Date.now()} />);
    expect(() => rerender(
      <ThinkingIndicator lastOutputAt={Date.now()} stallWarning={{ retryInMs: 15_000, willRetry: true }} />,
    )).not.toThrow();
    expect(container.innerHTML).not.toBe('');
  });
});

// WHY (monotonic display): prefill only moves forward, but interpolateProcessed can overshoot a sparse next report and toReport's warm-cache origin is unverified, so the DISPLAY refuses to count backwards.
describe('monotonic', () => {
  it('passes an increasing sequence through untouched', () => {
    const m = monotonic();
    expect([10, 20, 55, 100].map((v) => m(v))).toEqual([10, 20, 55, 100]);
  });

  it('holds at the high-water mark instead of going backwards, then resumes climbing past it', () => {
    const m = monotonic();
    m(60);
    expect(m(45)).toBe(60);
    expect(m(70)).toBe(70);
  });

  it('a fresh instance starts over — a new turn is not the old turn', () => {
    monotonic()(90);
    expect(monotonic()(5)).toBe(5);
  });

  it('ignores null/undefined rather than latching them as a floor', () => {
    const m = monotonic();
    m(40);
    expect(m(undefined)).toBeUndefined();
    expect(m(50)).toBe(50);
  });
});

// WHY: the clamp has to be WIRED, not merely exported (monotonic had five green tests while nothing in the component called it).
describe('ThinkingIndicator — the displayed percentage never counts down', () => {
  const reading = (processed: number) => ({
    promptTokens: 1000, budgetMs: 0, source: 'prompt' as const,
    processed, timeMs: 0, etaMs: null,
  });

  it('holds the high-water mark when a later reading comes in lower', () => {
    const { rerender } = render(<ThinkingIndicator promptProcessing={reading(600)} />);
    expect(screen.getByText(/60% of 1,000 tokens/)).toBeTruthy();

    rerender(<ThinkingIndicator promptProcessing={reading(450)} />);
    expect(screen.getByText(/60% of 1,000 tokens/)).toBeTruthy();
    expect(screen.queryByText(/45% of/)).toBeNull();
  });

  it('resumes climbing once a reading passes the mark', () => {
    const { rerender } = render(<ThinkingIndicator promptProcessing={reading(600)} />);
    rerender(<ThinkingIndicator promptProcessing={reading(450)} />);
    rerender(<ThinkingIndicator promptProcessing={reading(800)} />);
    expect(screen.getByText(/80% of 1,000 tokens/)).toBeTruthy();
  });

  it('a NEW prefill run starts from zero, not the last run\'s ceiling', () => {
    // Without the reset a second turn would open at 100% and stay there.
    const { rerender } = render(<ThinkingIndicator promptProcessing={reading(900)} />);
    expect(screen.getByText(/90% of 1,000 tokens/)).toBeTruthy();
    rerender(<ThinkingIndicator promptProcessing={null} />);           // run ends
    rerender(<ThinkingIndicator promptProcessing={reading(100)} />);   // next turn
    expect(screen.getByText(/10% of 1,000 tokens/)).toBeTruthy();
  });
});

// WHY (stale stamp): `prefillSeenAt` stores `{ key, at }` but elapsed time never compared the key, so the render RECEIVING a new report measured
// from the PREVIOUS report's stamp and projected a full batch ahead; the monotonic clamp then latched the overshoot ("27 -> 52 -> 70 -> 85 -> 100").
describe('ThinkingIndicator — a new reading is not projected forward on arrival', () => {
  const reading = (processed: number, timeMs: number) => ({
    promptTokens: 10_000, budgetMs: 0, source: 'prompt' as const, processed, timeMs, etaMs: null,
  });

  it('shows the new report\'s OWN value, not one batch past it', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<ThinkingIndicator promptProcessing={reading(2_000, 4_000)} />);
      // Long enough to saturate the one-batch ceiling.
      act(() => { vi.advanceTimersByTime(6_000); });
      rerender(<ThinkingIndicator promptProcessing={reading(4_000, 8_000)} />);
      expect(screen.getByText(/40% of 10,000 tokens/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still extrapolates forward once time passes on the CURRENT reading', () => {
    // The fix must not disable smoothing, only stop the double-count.
    vi.useFakeTimers();
    try {
      render(<ThinkingIndicator promptProcessing={reading(2_000, 4_000)} />);
      act(() => { vi.advanceTimersByTime(2_000); });
      // 0.5 tok/ms over 2s ≈ +1,000 tokens → past 20%, still under the ceiling.
      expect(screen.queryByText(/20% of 10,000 tokens/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// A chat that is not on screen: every open session keeps its chat mounted, so a thinking line in a background tab used to run its word rotation,
// countdown and prefill ticks for nobody. They stand still while hidden; each number comes from timestamps, so the first frame back is right.
describe('BrailleSpinner visibility and shared animation', () => {
  it('keeps hidden subscribers idle while visible spinners share one timer and resume immediately', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    let hiddenCommits = 0;
    const pane = (visible: boolean) => (
      <OnScreenContext.Provider value={visible}>
        <React.Profiler id="hidden-spinner" onRender={() => { hiddenCommits++; }}>
          <BrailleSpinner />
        </React.Profiler>
      </OnScreenContext.Provider>
    );
    const hidden = render(pane(false));
    expect(vi.getTimerCount()).toBe(0);
    const hiddenGlyph = hidden.container.textContent;
    const first = render(<BrailleSpinner />);
    const second = render(<BrailleSpinner />);
    expect(vi.getTimerCount()).toBe(1);
    const visibleGlyph = first.container.textContent;
    const before = hiddenCommits;
    act(() => { vi.advanceTimersByTime(160); });
    expect(first.container.textContent).not.toBe(visibleGlyph);
    expect(second.container.textContent).toBe(first.container.textContent);
    expect(hidden.container.textContent).toBe(hiddenGlyph);
    expect(hiddenCommits).toBe(before);
    const currentGlyph = first.container.textContent;
    first.unmount(); second.unmount();
    expect(vi.getTimerCount()).toBe(0);
    hidden.rerender(pane(true));
    expect(hidden.container.textContent).toBe(currentGlyph);
    expect(vi.getTimerCount()).toBe(1);
    hidden.rerender(pane(false));
    const afterHide = hiddenCommits;
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(hiddenCommits).toBe(afterHide);
  });

  it('always uses a defined theme colour throughout the colour cycle', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const r = render(<BrailleSpinner />);
    for (let phase = 0; phase < 6; phase++) {
      act(() => { vi.advanceTimersByTime(600); });
      expect(r.container.querySelector('span')!.style.color).not.toBe('');
    }
  });
});

describe('ThinkingIndicator in a hidden chat', () => {
  // Visible indicators share the glyph driver; hidden ones must own no timers at all, including that subscription.
  const spinnerTimers = () => {
    const r = render(<BrailleSpinner size="base" />);
    const n = vi.getTimerCount();
    r.unmount();
    return n;
  };
  const inPane = (onScreen: boolean, props: React.ComponentProps<typeof ThinkingIndicator>) => (
    <OnScreenContext.Provider value={onScreen}>
      <ThinkingIndicator {...props} />
    </OnScreenContext.Provider>
  );
  const prefill = { promptTokens: 10_000, budgetMs: 0, source: 'prompt' as const, processed: 2_000, timeMs: 4_000, etaMs: null };
  const stall = { retryInMs: 15_000, willRetry: true };

  it('runs no timers while hidden — words, prefill ticks or countdown', () => {
    vi.useFakeTimers();
    render(inPane(false, { promptProcessing: prefill }));
    expect(vi.getTimerCount()).toBe(0);
    cleanup();
    render(inPane(false, { stallWarning: stall }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs them on screen (so the test above can fail)', () => {
    vi.useFakeTimers();
    const base = spinnerTimers();
    render(inPane(true, { promptProcessing: prefill }));
    expect(vi.getTimerCount()).toBeGreaterThan(base);
  });

  it('shows the true countdown the moment the chat comes back', () => {
    vi.useFakeTimers();
    const stallWarning = { ...stall };
    const r = render(inPane(true, { stallWarning }));
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByText(/Trying again in 13s/)).toBeTruthy();
    r.rerender(inPane(false, { stallWarning }));
    act(() => { vi.advanceTimersByTime(5_000); });
    r.rerender(inPane(true, { stallWarning }));
    expect(screen.getByText(/Trying again in 8s/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByText(/Trying again in 7s/)).toBeTruthy();
  });

  it('counts on the same whole seconds after the stall began as before', () => {
    vi.useFakeTimers();
    const base = spinnerTimers();
    render(inPane(true, { stallWarning: { retryInMs: 4_500, willRetry: true } }));
    expect(screen.getByText(/Trying again in 5s/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(999); });
    expect(screen.getByText(/Trying again in 5s/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByText(/Trying again in 4s/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(4_000); });
    expect(screen.getByText(/Trying again\.\.\./)).toBeTruthy();
    expect(vi.getTimerCount()).toBe(base);   // nothing left to count
  });
});
