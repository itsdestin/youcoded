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

  it('one press keeps one id, and Cancel stays usable until the hand-over is written', async () => {
    const ids: string[] = []; let written = false; const greyed = vi.fn(); let end: (r: unknown) => void = () => {};
    const call = (press: string) => { ids.push(press); return new Promise<any>((r) => { end = r; }); };
    const cancel = vi.fn(async (_press: string, look?: boolean) => ({ handedOver: !!look && written }));
    const done = continueWhenArrived(call, { stopped: () => false, waiting: () => {}, cancel, handedOver: greyed });
    await tick(2_000);
    expect(greyed).not.toHaveBeenCalled();
    written = true; await tick(1_000);
    expect(greyed).toHaveBeenCalled();
    // looking cancels nothing
    expect(cancel.mock.calls.every(([press, look]) => look === true && press === ids[0])).toBe(true);
    end(arriving); await tick(3_000); end({ ok: true, sessionId: 's' });
    expect(await done).toMatchObject({ ok: true });
    const next = continueWhenArrived(call, { stopped: () => false, waiting: () => {} });
    end({ ok: true, sessionId: 's' }); await next;
    expect([ids[1] === ids[0], ids[2] === ids[0]]).toEqual([true, false]);
  });

  it('given up after the hand-over is written: not cancelled, and asked until the chat is here', async () => {
    let stopped = false;
    const call = vi.fn().mockResolvedValueOnce(arriving).mockResolvedValue({ ok: true, sessionId: 's' });
    const cancel = vi.fn(async () => ({ handedOver: true }));
    const done = continueWhenArrived(call, { stopped: () => stopped, waiting: () => {}, cancel });
    stopped = true; await tick(5_000);
    expect(await done).toMatchObject({ ok: true });
    // (only ever looked at, never cancelled)
    expect(cancel.mock.calls.every((c) => (c as unknown[])[1] === true)).toBe(true);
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
