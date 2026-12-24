// @vitest-environment jsdom
// "Continue here" on a chat whose messages are still arriving: asked again by itself, shown as downloading, and Cancel stops it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ContinueAsk from '../src/renderer/components/mesh/ContinueAsk';
import { ARRIVE_LIMIT_MS, continueWhenArrived } from '../src/renderer/components/mesh/continue-wait';

const arriving = { ok: false as const, failure: { reason: 'chat-arriving' as const } };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).claude; });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('waiting for a chat to arrive', () => {
  it('asks again until it goes through, and gives the last answer after ten minutes', async () => {
    const call = vi.fn().mockResolvedValueOnce(arriving).mockResolvedValueOnce(arriving).mockResolvedValue({ ok: true, sessionId: 's' });
    const done = continueWhenArrived(call, { stopped: () => false, waiting: () => {} });
    await tick(10_000);
    expect(await done).toMatchObject({ ok: true });
    expect(call).toHaveBeenCalledTimes(3);
    const never = continueWhenArrived(async () => arriving, { stopped: () => false, waiting: () => {} });
    await tick(ARRIVE_LIMIT_MS + 5_000);
    expect(await never).toEqual(arriving);
  });

  it('Cancel while a try is still out is told at once, and the try then counts as given up', async () => {
    let stopped = false; let end: (r: unknown) => void = () => {};
    const call = () => new Promise<any>((r) => { end = r; });
    const cancel = vi.fn(() => end({ ok: false, failure: { reason: 'cancelled' } }));
    const done = continueWhenArrived(call, { stopped: () => stopped, waiting: () => {}, cancel });
    await tick(5_000);
    stopped = true; await tick(1_000);
    expect(cancel).toHaveBeenCalled();
    expect(await done).toBe('stopped');
    // one that had gone through already is still finished
    const went = continueWhenArrived(call, { stopped: () => true, waiting: () => {}, cancel: () => end({ ok: true, sessionId: 's' }) });
    await tick(1_000);
    expect(await went).toMatchObject({ ok: true });
  });

  it('the popup says it is downloading, and Cancel stops the asking', async () => {
    let live: (e: unknown) => void = () => {};
    const continueHere = vi.fn(async () => arriving);
    (window as any).claude = {
      on: { sessionLive: (cb: (e: unknown) => void) => { live = cb; return () => {}; } },
      mesh: { continueHere, chats: async () => [{ chatId: 'claude-code:c1', deviceName: 'Desktop', runtime: 'claude-code', deviceOnline: true }] },
    };
    render(<ContinueAsk />);
    await act(async () => { live({ kind: 'mesh-needs-continue', chatId: 'claude-code:c1', sessionId: 's1' }); });
    await act(async () => { fireEvent.click(screen.getByText('Continue here')); });
    await tick(5_000);
    expect(screen.getByText('Downloading messages...')).toBeTruthy();
    expect(continueHere.mock.calls.length).toBeGreaterThan(1);
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    const asked = continueHere.mock.calls.length;
    await tick(20_000);
    expect(continueHere.mock.calls.length).toBe(asked);
    expect(screen.queryByText('Downloading messages...')).toBeNull();
  });
});
