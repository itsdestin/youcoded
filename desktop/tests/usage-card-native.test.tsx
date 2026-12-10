// @vitest-environment jsdom
// usage-card-native.test.tsx — the /usage card in a native (YouCoded-runtime)
// session.
//
// WHY this file exists: the status bar now HIDES the 5-hour and 7-day
// subscription chips in a native session, and the Customize menu explains that
// with "Claude Code sessions only". /usage is the escape hatch those chips
// point at, so this card has to keep showing the Claude subscription numbers in
// EVERY kind of session, correctly, and has to say out loud that those numbers
// are account-wide rather than about this one conversation (spec §10). If this
// card is empty or misleading here, hiding the chips is indefensible — the two
// ship together.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import UsageCard from '../src/renderer/components/UsageCard';
import type { UsageSnapshot } from '../src/renderer/state/chat-types';

afterEach(() => cleanup());

// Subscription utilization arrives as a PERCENT (0-100), not a 0-1 ratio.
// Verified against the real cache file the main process reads
// (~/.claude/.usage-cache.json → "utilization": 42) and against StatusBar.tsx,
// which prints `{usage.five_hour.utilization}%` with no conversion at all.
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

  it('flags a partial total with a note about models that have no price', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, costUsd: 1.5, costIsPartial: true }} />);
    expect(screen.getByText('$1.50')).toBeInTheDocument();
    // Key words only: exact wording is not pinned, but the note must name the missing-price cause.
    expect(screen.getByText(/no available price/i)).toBeInTheDocument();
  });

  it('says a cost could not be totalled rather than showing a false zero', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, costUsd: null, costIsPartial: true }} />);
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getByText('not listed')).toBeInTheDocument();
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
});

describe('UsageCard rows that a session either has or genuinely lacks', () => {
  // Task 26 item 1: a native session at 61% context showed a context pill on the
  // status bar and NO context row here, because the snapshot only ever carried
  // Claude Code's statusline figure. Both surfaces now read one source; this
  // pins that the card actually renders what it is handed.
  it('shows the context row a native session now has', () => {
    render(<UsageCard snapshot={{ ...nativeSnapshot, contextPercent: 61 }} />);
    expect(screen.getByText('Context remaining')).toBeInTheDocument();
    expect(screen.getByText('61%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Context remaining' })).toHaveAttribute('aria-valuenow', '61');
  });

  // Task 26 item 4: the cache cell used to be gated on `cacheTotal > 0`, which
  // threw away a real Claude Code zero. The status bar deliberately bails on
  // null and NOT on falsy for exactly this reason — a cold or expired prompt
  // cache genuinely read 0 cached tokens, and the bar printed "Cached: 0" while
  // the card printed nothing. The two surfaces must agree about one session.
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

// The number in this row is context REMAINING, not used. These pin the label and the
// screen-reader name, so the card never reads as "Context used" again.
describe('UsageCard context row — remaining, not used', () => {
  const ctx = (pct: number): UsageSnapshot => ({ ...nativeSnapshot, contextPercent: pct });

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
});
