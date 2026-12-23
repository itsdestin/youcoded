// @vitest-environment jsdom
// The bar must not show another runtime's chips: 5h/7d and Fast mode are Claude Code only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, cleanup, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import '@testing-library/jest-dom/vitest';
import StatusBar from '../src/renderer/components/StatusBar';
import { emptyTotals, addTurnUsage, addSubagentUsage } from '../src/renderer/state/session-totals';

/** Find a chip by the words of its hover hint (`data-hint`, the app's own <Tooltip>). */
const hintNodes = () => Array.from(document.querySelectorAll('[data-hint]'));
const matchHint = (re: RegExp | string) =>
  hintNodes().filter((el) => {
    const h = el.getAttribute('data-hint') ?? '';
    return typeof re === 'string' ? h === re : re.test(h);
  });
function byHint(re: RegExp | string): HTMLElement {
  const found = matchHint(re);
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one hint matching ${re}, found ${found.length}` +
        (found.length ? '' : `\nhints present: ${hintNodes().map((e) => e.getAttribute('data-hint')).join(' | ')}`),
    );
  }
  return found[0] as HTMLElement;
}
const queryByHint = (re: RegExp | string): HTMLElement | null => (matchHint(re)[0] as HTMLElement) ?? null;

// StatusBar needs a ChatProvider (SpecialistsChip reads the chat store).
function render(ui: ReactElement) {
  return rtlRender(ui, { wrapper: makeStoreWrapper(['s1']).wrapper });
}

// Explicit cleanup: without vitest `globals`, Testing Library's auto cleanup never runs.
afterEach(cleanup);

beforeEach(() => {
  // This repo's jsdom ships no localStorage (Node's experimental global
  // storage needs --localstorage-file, which isn't passed) — stub it the same
  // way tests/remote-shim-refusals.test.ts does.
  (window as any).localStorage = {
    _s: {} as Record<string, string>,
    getItem(k: string) { return this._s[k] ?? null; },
    setItem(k: string, v: string) { this._s[k] = v; },
    removeItem(k: string) { delete this._s[k]; },
  };
  // SessionTagsChip renders whenever sessionId is set and reads these over window.claude.
  (window as any).claude = {
    tags: { list: async () => [] },
    session: { getMeta: async () => ({}) },
    on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
  };
});

const statusData = {
  usage: {
    five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3.6e6).toISOString() },
    seven_day: { utilization: 17, resets_at: new Date(Date.now() + 8.6e7).toISOString() },
  },
  updateStatus: null,
  announcement: null,
  contextPercent: null,
  gitBranch: null,
  sessionStats: null,
  syncWarnings: [],
} as any;

describe('StatusBar runtime relevance', () => {
  it('shows the subscription chips and the Fast chip in a Claude Code session', () => {
    render(<StatusBar statusData={statusData} provider="claude" fast sessionId="s1" />);
    expect(screen.getByText('5h:')).toBeInTheDocument();
    expect(screen.getByText('7d:')).toBeInTheDocument();
    // The Fast chip is icon-only, so query by accessible name; getByText never finds it.
    expect(screen.getByRole('button', { name: /fast/i })).toBeInTheDocument();
  });

  it('renders none of them in a native session', () => {
    render(<StatusBar statusData={statusData} provider="native" fast sessionId="s1" />);
    expect(screen.queryByText('5h:')).toBeNull();
    expect(screen.queryByText('7d:')).toBeNull();
    expect(screen.queryByRole('button', { name: /fast/i })).toBeNull();
    // Positive control: absence checks alone would pass if the bar never mounted.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('treats an unwired provider as Claude Code, so nothing hides by accident', () => {
    render(<StatusBar statusData={statusData} fast sessionId="s1" />);
    expect(screen.getByText('5h:')).toBeInTheDocument();
  });
});

describe('StatusBar renders no empty chips', () => {
  // A chip with no value hides.
  const widgets = ['session-time', 'active-ratio', 'tokens-in', 'tokens-out', 'output-speed', 'cache-stats', 'cache-hit-rate'];

  it('renders no "--" anywhere in a native session with no data', () => {
    window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(widgets));
    const { container } = render(<StatusBar statusData={statusData} provider="native" sessionId="s1" />);
    expect(container.textContent).not.toContain('--');
    // Positive control (see the runtime-relevance describe above for why):
    // proves this render actually mounted the bar rather than the assertion
    // above passing vacuously on an empty container.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('renders no "--" in a Claude Code session whose stats have not arrived yet', () => {
    window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(widgets));
    const { container } = render(<StatusBar statusData={statusData} provider="claude" sessionId="s1" />);
    expect(container.textContent).not.toContain('--');
    // Positive control, same reasoning as above.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('still renders the chip once it has a value', () => {
    window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(['active-ratio']));
    const withStats = { ...statusData, sessionStats: { duration: 1000, apiDuration: 250 } };
    render(<StatusBar statusData={withStats} provider="claude" sessionId="s1" />);
    expect(screen.getByText('25%')).toBeInTheDocument();
  });
});

const withWidgets = (ids: string[]) =>
  window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(ids));

describe('StatusBar live native session totals', () => {
  it('shows first request before any turn completes and keeps absent costs hidden', () => {
    withWidgets(['tokens-in', 'tokens-out', 'cache-stats', 'session-cost']);
    const { wrapper, store } = makeStoreWrapper(['s1']);
    rtlRender(<StatusBar statusData={statusData} provider="native" nativeTotals={emptyTotals()} sessionId="s1" />, { wrapper });
    expect(screen.queryByText('In:')).toBeNull();
    act(() => store.dispatch({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 's1',
      usageProgress: { inputTokens: 40, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
      timestamp: 10, uuid: 'first' }));
    expect(byHint(/Input tokens: 40\./)).toBeInTheDocument();
    expect(byHint(/Output tokens: 5\./)).toBeInTheDocument();
    expect(byHint(/Reused from earlier: 0 tokens\. Saved for reuse: 0\./)).toBeInTheDocument();
    expect(screen.queryByText('Cost:')).toBeNull();
  });

  it('shows cumulative request progress plus durable specialists and replaces it at completion', () => {
    withWidgets(['tokens-in', 'tokens-out', 'cache-stats', 'cache-hit-rate', 'session-cost']);
    const { wrapper, store } = makeStoreWrapper(['s1']);
    const totals = { ...emptyTotals(), inputTokens: 100, outputTokens: 20, cacheReadTokens: 30,
      costUsd: 0.02, anyPriced: true, specialistCostUsd: 0.02, specialistRuns: 1 };
    const progress = (inputTokens: number, outputTokens: number, cacheReadTokens: number, costUsd: number) =>
      ({ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens: 0, costUsd });
    const ui = (t = totals) => <StatusBar statusData={statusData} provider="native" nativeTotals={t} sessionId="s1" />;
    const view = rtlRender(ui(), { wrapper });
    act(() => store.dispatch({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 's1',
      usageProgress: progress(200, 30, 50, 0.04), timestamp: 10, uuid: 'p1' }));
    expect(byHint(/Input tokens: 300\./)).toBeInTheDocument();
    expect(byHint(/Output tokens: 50\./)).toBeInTheDocument();
    expect(byHint(/Reused from earlier: 80 tokens\. Saved for reuse: 0\./)).toBeInTheDocument();
    expect(screen.getByText('$0.06')).toBeInTheDocument();
    act(() => store.dispatch({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 's1',
      usageProgress: progress(350, 55, 90, 0.07), timestamp: 11, uuid: 'p2' }));
    expect(byHint(/Input tokens: 450\./)).toBeInTheDocument();
    expect(screen.getByText('$0.09')).toBeInTheDocument();
    act(() => store.dispatch({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: 's1',
      uuid: 'done', timestamp: 12, model: null, anthropicRequestId: null,
      stopReason: 'end_turn', usage: progress(350, 55, 90, 0.07) }));
    view.rerender(ui({ ...totals, inputTokens: 450, outputTokens: 75, cacheReadTokens: 120, costUsd: 0.09 }));
    expect(byHint(/Input tokens: 450\./)).toBeInTheDocument();
    expect(screen.getByText('$0.09')).toBeInTheDocument();
  });
});

describe('StatusBar session totals', () => {
  it('renders cumulative In/Out from totals in a native session, abbreviated, with the exact count in the tooltip', () => {
    withWidgets(['tokens-in', 'tokens-out']);
    const totals = { ...emptyTotals(), inputTokens: 12_345, outputTokens: 678 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} sessionId="s1" />);
    // The chip's displayed value stays abbreviated (formatTokens) even though
    // this is now a whole-session total that can run much larger than a
    // single turn — a status-bar chip must not read "1,234,567".
    expect(screen.getByText('12.3k')).toBeInTheDocument();
    expect(screen.getByText('678')).toBeInTheDocument();
    // The exact count is still pinned somewhere: the tooltip.
    expect(byHint(/Input tokens: 12,345\./)).toBeInTheDocument();
    expect(byHint(/Output tokens: 678\./)).toBeInTheDocument();
  });

  it('renders a derived Code changes count in a native session', () => {
    withWidgets(['code-changes']);
    const totals = { ...emptyTotals(), linesAdded: 40, linesRemoved: 9 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} sessionId="s1" />);
    expect(screen.getByText('+40')).toBeInTheDocument();
    expect(screen.getByText('-9')).toBeInTheDocument();
  });

  it('renders NOTHING for Code changes when nothing has been edited — never "No changes"', () => {
    withWidgets(['code-changes']);
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={emptyTotals()} sessionId="s1" />);
    expect(screen.queryByText(/no changes/i)).toBeNull();
    expect(screen.queryByText(/lines/i)).toBeNull();
    // Positive control: the bar did mount.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('says what the numbers include', () => {
    withWidgets(['tokens-in']);
    const totals = { ...emptyTotals(), inputTokens: 10, specialistRuns: 2 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} sessionId="s1" />);
    expect(byHint(/including specialists/i)).toBeInTheDocument();
  });
});

describe('StatusBar — a brand-new native session has measured nothing', () => {
  // A fresh native session's totals are all zeros, not null: a chip must gate on having
  // measured something, not on `value != null`.
  it('renders no In, Out, Cached or Reuse chip for a session that has completed no turns', () => {
    withWidgets(['tokens-in', 'tokens-out', 'cache-stats', 'cache-hit-rate']);
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={emptyTotals()} sessionId="s1" />);
    expect(screen.queryByText('In:')).toBeNull();
    expect(screen.queryByText('Out:')).toBeNull();
    expect(screen.queryByText('Cached:')).toBeNull();
    expect(screen.queryByText('Reuse:')).toBeNull();
    // Positive control: proves the bar mounted rather than the four absence
    // checks above passing vacuously on an empty container.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('still renders In, Out and Cached once the session has a real measurement', () => {
    withWidgets(['tokens-in', 'tokens-out', 'cache-stats']);
    const totals = { ...emptyTotals(), inputTokens: 500, outputTokens: 300, cacheReadTokens: 200 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} sessionId="s1" />);
    expect(screen.getByText('In:')).toBeInTheDocument();
    expect(screen.getByText('500')).toBeInTheDocument();
    expect(screen.getByText('Out:')).toBeInTheDocument();
    expect(screen.getByText('300')).toBeInTheDocument();
    expect(screen.getByText('Cached:')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();
  });

  it('still renders Reuse once the session has real prompt and cache-read tokens', () => {
    withWidgets(['cache-hit-rate']);
    // turnsWithUsage: 2 so a real (non-first-turn) percentage is exercised.
    const totals = { ...emptyTotals(), inputTokens: 1000, cacheReadTokens: 400 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} turnsWithUsage={2} sessionId="s1" />);
    expect(screen.getByText('Reuse:')).toBeInTheDocument();
    expect(screen.getByText('40%')).toBeInTheDocument();
  });

  it('uses friendlier zero-reuse tooltip copy for a native session with real prompt tokens but no cache hits', () => {
    withWidgets(['cache-hit-rate']);
    const totals = { ...emptyTotals(), inputTokens: 1000, cacheReadTokens: 0 };
    render(<StatusBar statusData={statusData} provider="native" nativeTotals={totals} turnsWithUsage={2} sessionId="s1" />);
    expect(byHint(
      "Nothing was reused from earlier this session; all 1,000 tokens sent were read fresh. Counts this session so far, including specialists."
    )).toBeInTheDocument();
  });
});

describe('StatusBar — a measured zero is a real reading, not an unmeasured one (regression)', () => {
  // Real zeros must still render: inputTokens > 0 means a turn was counted, and every other
  // zero beside it is genuine.
  it('renders Out: 0 and Cached: 0 for a Claude Code session with real zeros', () => {
    withWidgets(['tokens-in', 'tokens-out', 'cache-stats']);
    const withStats = { ...statusData };
    render(
      <StatusBar
        statusData={withStats}
        provider="claude"
        sessionId="s1"
        nativeTotals={{
          ...emptyTotals(),
          inputTokens: 1500,      // a turn WAS counted…
          outputTokens: 0,        // …and these zeros are its real readings
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        }}
      />,
    );
    // Non-zero In still renders (sanity — proves the fixture is wired right).
    expect(screen.getByText('In:')).toBeInTheDocument();
    expect(screen.getByText('1.5k')).toBeInTheDocument();
    // The regression: Out: 0 and Cached: 0 are REAL measurements and must show.
    expect(screen.getByText('Out:')).toBeInTheDocument();
    expect(screen.getByText('Cached:')).toBeInTheDocument();
    // Both chips display the literal measured value: 0.
    expect(screen.getAllByText('0')).toHaveLength(2);
  });
});

describe('Session cost chip', () => {
  const costTotals = (over: Partial<ReturnType<typeof emptyTotals>>) => ({ ...emptyTotals(), ...over });

  it('shows a cost when priced work happened', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 1.3749, anyPriced: true })} />);
    expect(screen.getByText('$1.37')).toBeInTheDocument();
  });

  it('renders NOTHING — never $0.00 — for a local session that costs nothing to run', () => {
    withWidgets(['session-cost']);
    // A local session gets no "Free" chip: free-to-run and metered-but-unpriced differ.
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0, anyFree: true })} />);
    // Assert the chip label is gone: a '$' search passes against a literal '--'.
    expect(screen.queryByText('Cost:')).toBeNull();
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(screen.queryByText('not listed')).toBeNull();
    // Positive control: the three absence checks above would also pass if the
    // bar never mounted.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('renders NOTHING when the session has measured nothing at all', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({})} />);
    expect(screen.queryByText('Cost:')).toBeNull();
    expect(screen.queryByText('not listed')).toBeNull();
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  // A free local session and a metered one with no known price must not look identical.
  it('says "not listed" when the provider bills but this model has no published price', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0, anyUnpriced: true })} />);
    expect(screen.getByText('Cost:')).toBeInTheDocument();
    expect(screen.getByText('not listed')).toBeInTheDocument();
    // It is an absence, not a figure — no dollar amount may appear.
    expect(screen.queryByText(/\$/)).toBeNull();
    // "not available", not "not published": an empty catalog after a failed fetch looks the
    // same as a model with no rate (docs/error-message-standards.md).
    expect(byHint(
      "This provider bills for usage, but no price is available for this model here, so the session cost can't be totalled."
    )).toBeInTheDocument();
  });

  // Both flags can be true at once: a free local parent that delegated to a
  // metered specialist. A real figure must win — "not listed" alongside a
  // number would read as two different answers to the same question.
  it('prefers a real figure over "not listed" when free, unpriced and priced work all happened', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({
        costUsd: 0.61, anyPriced: true, anyUnpriced: true, anyFree: true,
        specialistRuns: 2, specialistCostUsd: 0.61,
      })} />);
    expect(screen.getByText('$0.61')).toBeInTheDocument();
    expect(screen.getByText('· specialists')).toBeInTheDocument();
    expect(screen.queryByText('not listed')).toBeNull();
  });

  // Checkpoint #4: name where the money came from on the chip itself, not only
  // in a tooltip nobody hovers.
  it('names specialist spend on the chip and splits it in the tooltip', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 1.2, anyPriced: true, specialistRuns: 1, specialistCostUsd: 0.3 })} />);
    expect(screen.getByText('$1.20')).toBeInTheDocument();
    expect(screen.getByText('· specialists')).toBeInTheDocument();
    // One specialist is "1 specialist", not "1 specialists".
    expect(byHint(/\$0\.30 of this was spent by 1 specialist this session delegated to\./)).toBeInTheDocument();
  });

  it('shows no specialist marker when the session delegated nothing', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0.42, anyPriced: true })} />);
    expect(screen.getByText('$0.42')).toBeInTheDocument();
    expect(screen.queryByText('· specialists')).toBeNull();
    expect(queryByHint(/specialists this session delegated to/)).toBeNull();
  });

  // The sub-cent guard from commit 4c5b06d3 must survive the new marker: the
  // marker is appended to the SAME chip that guard protects.
  it('keeps the <$0.01 guard when the specialist marker is appended', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0.0004, anyPriced: true, specialistRuns: 1, specialistCostUsd: 0.0004 })} />);
    expect(screen.getByText('<$0.01')).toBeInTheDocument();
    expect(screen.getByText('· specialists')).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).toBeNull();
    // The tooltip's split figure gets the same guard — a sub-cent split must
    // not read "$0.00 of this was spent by…".
    expect(byHint(/<\$0\.01 of this was spent by 1 specialist this session delegated to\./)).toBeInTheDocument();
  });

  // A fraction of a cent is REAL money. toFixed(2) alone rounds it to "$0.00",
  // which spec §5 forbids — and it is the first thing a native session on a
  // cheap metered model shows (a few hundred tokens ≈ $0.0004).
  it('renders <$0.01 for a real sub-cent cost, never $0.00', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0.0004, anyPriced: true })} />);
    expect(screen.queryByText('Cost:')).toBeTruthy();
    expect(screen.queryByText('<$0.01')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  // Same guard on the Claude Code side — that runtime HAD this behaviour
  // before the native-cost work and must keep it.
  it('renders <$0.01 for a sub-cent Claude Code session cost', () => {
    withWidgets(['session-cost']);
    const withCost = { ...statusData, sessionStats: { costUsd: 0.003 } };
    render(<StatusBar statusData={withCost} provider="claude" sessionId="s1" />);
    expect(screen.queryByText('<$0.01')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('shows the cost of a metered SPECIALIST under a free local parent', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0.42, anyPriced: true, anyUnpriced: true, specialistRuns: 1 })} />);
    expect(screen.getByText('$0.42')).toBeInTheDocument();
  });

  it('says the figure is partial when some work had no price', () => {
    withWidgets(['session-cost']);
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1"
      nativeTotals={costTotals({ costUsd: 0.42, anyPriced: true, anyUnpriced: true })} />);
    // The whole sentence, byte-for-byte with UsageCard's PARTIAL_NOTE: the bar and the card
    // must not describe one total differently.
    expect(
      byHint(/Models with no available price are not included in this total\./),
    ).toBeInTheDocument();
  });
});

// The real accumulator feeding the real bar: a local turn is stamped `costUsd: null,
// free: true` and must not read as "unpriced".
describe('Session cost — a purely local session, end to end', () => {
  // Built through the real accumulator, never by hand: hand-built flags are
  // what let this through the first time.
  const localSessionTotals = () => {
    let t = emptyTotals();
    t = addTurnUsage(t, { inputTokens: 1200, outputTokens: 340, costUsd: null, free: true });
    t = addTurnUsage(t, { inputTokens: 1500, outputTokens: 120, costUsd: null, free: true });
    return t;
  };

  it('draws no cost chip at all, and never the words "not listed"', () => {
    withWidgets(['session-cost']);
    const { container } = render(<StatusBar statusData={statusData} provider="native"
      sessionId="s1" nativeTotals={localSessionTotals()} />);
    expect(screen.queryByText('Cost:')).toBeNull();
    expect(screen.queryByText('not listed')).toBeNull();
    // textContent as well as queryByText: the string must not appear anywhere
    // on the bar, however it happens to be split across elements.
    expect(container.textContent).not.toContain('not listed');
    expect(screen.queryByText(/\$/)).toBeNull();
    // Positive control: every assertion above is an absence, and absences pass
    // just as happily against a bar that never mounted.
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  it('still draws no cost chip when that local session delegated to a free local specialist', () => {
    withWidgets(['session-cost']);
    let t = localSessionTotals();
    t = addSubagentUsage(t, { inputTokens: 300, outputTokens: 60, costUsd: null, free: true });
    const { container } = render(<StatusBar statusData={statusData} provider="native"
      sessionId="s1" nativeTotals={t} />);
    expect(screen.queryByText('Cost:')).toBeNull();
    expect(container.textContent).not.toContain('not listed');
    expect(screen.getByText('Add tags')).toBeInTheDocument();
  });

  // The other half of the same defect: the Customize menu's local sentence is
  // gated on !anyUnpriced, so a wrongly-unpriced local session made it
  // unreachable dead code. Same real totals, driven through the real menu.
  it('offers the Cost row with the local sentence the defect made unreachable', () => {
    render(<StatusBar statusData={statusData} provider="native"
      sessionId="s1" nativeTotals={localSessionTotals()} />);
    fireEvent.click(screen.getByRole('button', { name: /status bar widgets|customize/i }));
    expect(screen.getByText("Models on your own machine don't cost anything to run")).toBeInTheDocument();
    expect(screen.queryByText('not listed')).toBeNull();
  });

  // Guard the other direction so the fix can't be "never mark anything
  // unpriced": a metered model with no published rate is a different state and
  // still has to say so.
  it('still says "not listed" for a metered session whose model has no published price', () => {
    withWidgets(['session-cost']);
    let t = emptyTotals();
    t = addTurnUsage(t, { inputTokens: 1200, outputTokens: 340, costUsd: null });
    render(<StatusBar statusData={statusData} provider="native" sessionId="s1" nativeTotals={t} />);
    expect(screen.getByText('Cost:')).toBeInTheDocument();
    expect(screen.getByText('not listed')).toBeInTheDocument();
  });
});
