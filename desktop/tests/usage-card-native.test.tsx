// @vitest-environment jsdom
// The /usage card in a native session. The status bar hides the 5h/7d chips there, so this
// card must show them, and say they are account-wide.

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import UsageCard from '../src/renderer/components/UsageCard';
import type { UsageSnapshot } from '../src/renderer/state/chat-types';

afterEach(() => cleanup());

// Utilization is a PERCENT (0-100), not a ratio.
const nativeSnapshot: UsageSnapshot = {
  entryId: 'u1',
  timestamp: 1,
  costUsd: 1.5,
  costIsPartial: false,
  countsFromSessionTotals: true,
  specialistRuns: 0,
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 50,
  cacheCreationTokens: 10,
  contextTokens: null,
  contextPercent: 40,
  // A native session has no Claude Code statusline, so it never learns wall
  // time or API time. These stay null forever there.
  duration: null,
  apiDuration: null,
  linesAdded: 12,
  linesRemoved: 3,
  fiveHourUtilization: 42,
  fiveHourResetsAt: new Date(Date.now() + 3.6e6).toISOString(),
  sevenDayUtilization: 15,
  sevenDayResetsAt: new Date(Date.now() + 8.6e7).toISOString(),
};

describe('UsageCard in a native session', () => {
  it('still shows the Claude subscription numbers', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(screen.getByText('15%')).toBeInTheDocument();
  });

  it('draws the subscription bars at the real level, not pinned to full', () => {
    // The figure and the bar must agree. A bar clamped at 100 next to the text
    // "42%" is the card contradicting itself.
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.getByRole('progressbar', { name: '5-hour limit' })).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByRole('progressbar', { name: '7-day limit' })).toHaveAttribute('aria-valuenow', '15');
  });

  it('labels those bars as account-wide, not session-scoped', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.getByText(/across your whole Claude account/i)).toBeInTheDocument();
  });

  it('says what the session numbers count, in the bar’s own words', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.getByText(/Counts this session so far, including specialists\./i)).toBeInTheDocument();
  });

  it('shows the session numbers it has', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.getByText('1,000')).toBeInTheDocument();
    expect(screen.getByText('+12')).toBeInTheDocument();
  });

  it('omits a row it cannot fill rather than rendering it empty', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.queryByText('--')).toBeNull();
    expect(screen.queryByText(/elapsed/i)).toBeNull();
  });

  it('flags a partial total in the same words the status bar uses', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, costUsd: 1.5, costIsPartial: true }} />);
    expect(screen.getByText('$1.50')).toBeInTheDocument();
    // Byte-for-byte, not a substring: this sentence exists in StatusBar.tsx
    // too, and the whole point is that the two surfaces say the SAME thing.
    expect(
      screen.getByText('Models with no available price are not included in this total.'),
    ).toBeInTheDocument();
  });

  it('says a cost could not be totalled rather than showing a false zero', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, costUsd: null, costIsPartial: true }} />);
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getByText('not listed')).toBeInTheDocument();
    // Byte-for-byte match with the cost chip's tooltip in StatusBar.tsx. A
    // looser match would let the card drift back to "no price is published",
    // which asserts a cause nobody checked (Task 22).
    expect(
      screen.getByText(
        "This provider bills for usage, but no price is available for this model here, so the session cost can't be totalled.",
      ),
    ).toBeInTheDocument();
  });

  it('drops the cost block entirely when nothing was priced and nothing is billed', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, costUsd: null, costIsPartial: false }} />);
    expect(screen.queryByText(/session cost/i)).toBeNull();
    expect(screen.queryByText('not listed')).toBeNull();
  });
});

describe('UsageCard in a Claude Code session', () => {
  // These numbers come from Claude Code's own statusline, not from this app's
  // per-turn accounting, so this app's "including specialists" promise is a
  // claim it cannot back here.
  const ccSnapshot: UsageSnapshot = {
    ...nativeSnapshot,
    countsFromSessionTotals: false,
    specialistRuns: 0,
    duration: 300,
    apiDuration: 90,
  };

  it('does not claim this app counted the session', () => {
    render(<UsageCard snapshot={ccSnapshot} />);
    expect(screen.queryByText(/Counts this session so far/i)).toBeNull();
  });

  it('still shows the account-wide caption', () => {
    render(<UsageCard snapshot={ccSnapshot} />);
    expect(screen.getByText(/across your whole Claude account/i)).toBeInTheDocument();
  });
});

describe('UsageCard rows that a session either has or genuinely lacks', () => {
  // The card shows the native context figure, not only Claude Code's statusline one.
  it('shows the context row a native session now has', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, contextPercent: 61 }} />);
    expect(screen.getByText('Context remaining')).toBeInTheDocument();
    expect(screen.getByText('61%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Context remaining' })).toHaveAttribute('aria-valuenow', '61');
  });

  // A real zero cached tokens must print: bail on null, not on falsy, like the status bar.
  const coldCache: UsageSnapshot = {
    ...nativeSnapshot,
    countsFromSessionTotals: false,
    costUsd: null,
    costIsPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    contextPercent: null,
    linesAdded: null,
    linesRemoved: null,
    fiveHourUtilization: null,
    fiveHourResetsAt: null,
    sevenDayUtilization: null,
    sevenDayResetsAt: null,
  };

  it('shows a Claude Code cold-cache zero, because zero is what it measured', () => {
    render(<UsageCard snapshot={coldCache} />);
    expect(screen.getByText('Cache')).toBeInTheDocument();
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('claims no hit rate it cannot compute', () => {
    // 0 of 0 is not 0% and is not 100% — it is unanswerable, so the label stays
    // bare rather than inventing a statistic.
    render(<UsageCard snapshot={coldCache} />);
    expect(screen.queryByText(/hit/i)).toBeNull();
  });

  it('hides the cache cell for a native session that has measured nothing', () => {
    // The snapshot collapses a native totals zero to null upstream (nothing has
    // run yet), so absent stays absent here.
    render(<UsageCard snapshot={{ ...coldCache, cacheReadTokens: null, cacheCreationTokens: null, inputTokens: 5 }} />);
    expect(screen.queryByText('Cache')).toBeNull();
  });
});

describe('UsageCard for a session that has measured nothing', () => {
  // A new session with no numbers yet gets one line saying so, not an empty card.
  const blank: UsageSnapshot = {
    entryId: 'u-blank',
    timestamp: 1,
    costUsd: null,
    costIsPartial: false,
    countsFromSessionTotals: true,
    specialistRuns: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    contextTokens: null,
    contextPercent: null,
    duration: null,
    apiDuration: null,
    linesAdded: null,
    linesRemoved: null,
    fiveHourUtilization: null,
    fiveHourResetsAt: null,
    sevenDayUtilization: null,
    sevenDayResetsAt: null,
  };

  it('says so in one plain line instead of rendering an empty card', () => {
    render(<UsageCard snapshot={blank} />);
    expect(
      screen.getByText("No usage to show yet — numbers appear here after the assistant's first reply."),
    ).toBeInTheDocument();
  });

  it('does not say it on a card that has numbers', () => {
    render(<UsageCard snapshot={nativeSnapshot} />);
    expect(screen.queryByText(/No usage to show yet/i)).toBeNull();
  });
});

// The context row is context REMAINING (like the status pill), so wording and colour scale
// run that way. Colour is pinned on the bar's fill; numbers use the text colour.
describe('UsageCard context row — remaining, not used', () => {
  const ctx = (pct: number): UsageSnapshot => ({ ...nativeSnapshot, contextPercent: pct });
  // The coloured fill inside the bar (ProgressBar renders track > fill).
  const fillOf = (bar: HTMLElement) => bar.firstElementChild as HTMLElement;

  it('labels the row by what the number actually means', () => {
    render(<UsageCard snapshot={ctx(90)} />);
    expect(screen.getByText('Context remaining')).toBeInTheDocument();
    expect(screen.queryByText(/context used/i)).toBeNull();
  });

  it('reads the same to a screen reader as it looks to a sighted user', () => {
    render(<UsageCard snapshot={ctx(90)} />);
    const bar = screen.getByRole('progressbar', { name: 'Context remaining' });
    expect(bar).toHaveAttribute('aria-valuenow', '90');
    expect(screen.queryByRole('progressbar', { name: 'Context used' })).toBeNull();
  });

  it('colours a mostly-free context window green, not red', () => {
    render(<UsageCard snapshot={ctx(90)} />);
    expect(screen.getByText('90%')).not.toHaveStyle({ color: '#10b981' });
    expect(fillOf(screen.getByRole('progressbar', { name: 'Context remaining' }))).toHaveStyle({
      backgroundColor: '#10b981',
    });
  });

  it('colours a nearly-full context window red', () => {
    render(<UsageCard snapshot={ctx(12)} />);
    expect(screen.getByText('12%')).not.toHaveStyle({ color: '#ef4444' });
    expect(fillOf(screen.getByRole('progressbar', { name: 'Context remaining' }))).toHaveStyle({
      backgroundColor: '#ef4444',
    });
  });

  it('warns in amber once most of the window is gone', () => {
    render(<UsageCard snapshot={ctx(35)} />);
    expect(screen.getByText('35%')).not.toHaveStyle({ color: '#f59e0b' });
    expect(fillOf(screen.getByRole('progressbar', { name: 'Context remaining' }))).toHaveStyle({
      backgroundColor: '#f59e0b',
    });
  });

  // The 5-hour and 7-day bars are UTILISATION — high really is bad there — so
  // the inverted context scale must not have been applied to them.
  it('leaves the subscription bars on the utilisation scale', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, fiveHourUtilization: 90, sevenDayUtilization: 12 }} />);
    expect(fillOf(screen.getByRole('progressbar', { name: '5-hour limit' }))).toHaveStyle({ backgroundColor: '#ef4444' });
    expect(fillOf(screen.getByRole('progressbar', { name: '7-day limit' }))).toHaveStyle({ backgroundColor: '#10b981' });
  });

  // Values exactly ON the thresholds, so moving either boundary by one point fails.
  it('at exactly 20% remaining the context row is amber, not red', () => {
    // 20 is the FIRST value that is no longer critical: red is `< 20`, so 20
    // itself must warn in amber.
    render(<UsageCard snapshot={ctx(20)} />);
    expect(screen.getByText('20%')).not.toHaveStyle({ color: '#f59e0b' });
    expect(fillOf(screen.getByRole('progressbar', { name: 'Context remaining' }))).toHaveStyle({
      backgroundColor: '#f59e0b',
    });
  });

  it('at exactly 50% remaining the context row is green, not amber', () => {
    // Amber is `< 50`, so half a window still free is healthy, not a warning.
    render(<UsageCard snapshot={ctx(50)} />);
    expect(screen.getByText('50%')).not.toHaveStyle({ color: '#10b981' });
    expect(fillOf(screen.getByRole('progressbar', { name: 'Context remaining' }))).toHaveStyle({
      backgroundColor: '#10b981',
    });
  });

  it('at exactly 80% utilisation a subscription bar is red, not amber', () => {
    // The mirror image of the row above: on the utilisation scale red starts AT
    // 80 (`>= 80`), because there high is the bad direction.
    render(<UsageCard snapshot={{ ...nativeSnapshot, fiveHourUtilization: 80, sevenDayUtilization: null }} />);
    expect(screen.getByText('80%')).not.toHaveStyle({ color: '#ef4444' });
    expect(fillOf(screen.getByRole('progressbar', { name: '5-hour limit' }))).toHaveStyle({
      backgroundColor: '#ef4444',
    });
  });

  it('at exactly 50% utilisation a subscription bar is amber, not green', () => {
    // Amber starts AT 50 (`>= 50`) — the opposite edge from the context row,
    // where 50 is the first GREEN value.
    render(<UsageCard snapshot={{ ...nativeSnapshot, fiveHourUtilization: 50, sevenDayUtilization: null }} />);
    expect(screen.getByText('50%')).not.toHaveStyle({ color: '#f59e0b' });
    expect(fillOf(screen.getByRole('progressbar', { name: '5-hour limit' }))).toHaveStyle({
      backgroundColor: '#f59e0b',
    });
  });
});

describe('UsageCard lines-changed total', () => {
  it('says beside the total when a large change was left out, and nothing when none was', () => {
    const { container, unmount } = render(<UsageCard snapshot={{ ...nativeSnapshot, largeChangesLeftOut: 1 }} />);
    expect(container).toHaveTextContent('lines changed · 1 large change not counted');
    unmount();
    const two = render(<UsageCard snapshot={{ ...nativeSnapshot, largeChangesLeftOut: 2 }} />);
    expect(two.container).toHaveTextContent('2 large changes not counted');
    two.unmount();
    expect(render(<UsageCard snapshot={nativeSnapshot} />).container).not.toHaveTextContent('not counted');
  });

  it('shows the total with the note when the only edit was large', () => {
    const { container } = render(<UsageCard snapshot={{ ...nativeSnapshot, linesAdded: null, linesRemoved: null, largeChangesLeftOut: 1 }} />);
    expect(container).toHaveTextContent('lines changed · 1 large change not counted');
  });
});
