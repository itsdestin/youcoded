import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startSessionSummaryPush } from '../src/main/session-summary-push';
import type { SessionSummary } from '../src/shared/session-summary-types';

const sum = (o: Partial<SessionSummary> = {}): SessionSummary =>
  ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, alerts: 0, ...o });

describe('with every window minimised and no phone', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a card goes out so its alert is heard, and its answer goes out so no light stays red; the same news twice does not', () => {
    let now: Record<string, SessionSummary> = { a: sum() };
    const deliver = vi.fn();
    const push = startSessionSummaryPush({ records: { summaries: () => now }, deliver, hasAudience: () => false });
    const change = (next: Record<string, SessionSummary>) => { now = next; push.notify(); vi.advanceTimersByTime(60); };
    change({ a: sum({ awaitingCount: 1, haltedCount: 1, alerts: 1 }) });
    expect(deliver).toHaveBeenCalledTimes(1);
    change({ a: sum({ alerts: 1 }) });
    expect(deliver).toHaveBeenCalledTimes(2);
    change({ a: sum({ alerts: 1 }) });
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    push.stop();
  });
});
