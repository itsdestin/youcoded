// The merged "needs you" summary every window and the buddy read.
import { describe, it, expect, vi } from 'vitest';

const sent = vi.hoisted(() => [] as unknown[]);
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_c: string, v: unknown) => sent.push(v) } }] },
  webContents: { fromId: () => null },
}));
const { createWindowAttention } = await import('../src/main/window-attention');

describe('createWindowAttention', () => {
  it('counts only states that need the person, and forgets ended windows and sessions', () => {
    const attention = createWindowAttention(() => null);
    attention.report(1, { sessionId: 'a', attentionState: 'ok', awaitingApproval: false });
    attention.report(2, { sessionId: 'b', attentionState: 'session-died', awaitingApproval: false });
    expect(attention.summary().anyNeedsAttention).toBe(false);
    attention.report(2, { sessionId: 'c', attentionState: 'ok', awaitingApproval: true });
    expect(attention.summary().anyNeedsAttention).toBe(true);
    attention.forgetSession('c');
    expect(attention.summary().anyNeedsAttention).toBe(false);
    attention.forgetWindow(2);
    expect(Object.keys(attention.summary().perSession)).toEqual(['a']);
    attention.report(1, { sessionId: 'a', clear: true });
    expect(attention.summary().perSession).toEqual({});
  });

  it('pushes one debounced summary and tells the buddy', () => {
    vi.useFakeTimers();
    sent.length = 0;
    const buddy = { setAttentionNeeded: vi.fn(), watchedSession: () => null };
    const attention = createWindowAttention(() => buddy);
    attention.report(1, { sessionId: 'a', attentionState: 'error', awaitingApproval: false });
    attention.report(1, { sessionId: 'b', attentionState: 'ok', awaitingApproval: false });
    vi.advanceTimersByTime(100);
    expect(sent).toHaveLength(1);
    expect(buddy.setAttentionNeeded).toHaveBeenCalledWith(true);
    vi.useRealTimers();
  });
});
