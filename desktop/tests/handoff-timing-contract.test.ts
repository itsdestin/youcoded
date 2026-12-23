// The three coupled handoff constants. The holder waits for the transcript to go quiet (QUIESCE_MAX_MS), then
// awaits the sync push (HANDOFF_SYNC_TIMEOUT_MS); the requester gives up after REQUESTER_MAX_MS and offers
// FORCE, so it must exceed the holder's worst case or healthy handoffs trip that dialog.
import { describe, it, expect } from 'vitest';
import { QUIESCE_MAX_MS, HANDOFF_SYNC_TIMEOUT_MS } from '../src/main/conversations/service';
import { REQUESTER_MAX_MS } from '../src/main/conversations/takeover';

describe('handoff timing contract', () => {
  it('the requester budget exceeds the holder worst case (quiesce + awaited push)', () => {
    const holderWorstCase = QUIESCE_MAX_MS + HANDOFF_SYNC_TIMEOUT_MS;
    expect(REQUESTER_MAX_MS).toBeGreaterThan(holderWorstCase);
  });

  it('keeps a real slack margin, not a hairline pass', () => {
    // Slack covers poll granularity (1s), hub round trips and a slow disk; 2s is the minimum.
    const slack = REQUESTER_MAX_MS - (QUIESCE_MAX_MS + HANDOFF_SYNC_TIMEOUT_MS);
    expect(slack).toBeGreaterThanOrEqual(2_000);
  });

  it('documents the values these fixes were sized against', () => {
    // A tripwire: retuning a constant should send you to the WHY at its definition.
    expect(QUIESCE_MAX_MS).toBe(6_000);
    expect(HANDOFF_SYNC_TIMEOUT_MS).toBe(15_000);
    expect(REQUESTER_MAX_MS).toBe(25_000);
  });
});
