// @vitest-environment jsdom
// Task 19: how a screen frames a document from the walled-off address. What this pins: a host without the wall keeps
// the old in-page frame; on the computer the address is asked for, handed back when the frame goes away, never
// reused for another document; and a failure is shown, never answered by quietly framing the document in the page.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useWallFrame, wallAvailable, WALL_FAILED_MESSAGE } from '../../src/renderer/components/wall/use-wall-frame';

let open: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
const withWall = (answers?: Array<unknown>) => {
  let n = 0;
  open = vi.fn(async () => (answers ? answers[Math.min(n++, answers.length - 1)] : { ok: true, token: `t${++n}`, url: `ycwall://t${n}/` }));
  close = vi.fn(async () => ({ ok: true }));
  (window as any).claude = { capabilities: { wall: true }, wall: { open, close } };
};
afterEach(() => { delete (window as any).claude; });

describe('a host without the wall', () => {
  it('keeps the old frame: capabilities.wall false, or no bridge', () => {
    (window as any).claude = { capabilities: { wall: false }, wall: { open: vi.fn(), close: vi.fn() } };
    expect(wallAvailable()).toBe(false);
    const { result } = renderHook(() => useWallFrame('page', '<p>x</p>'));
    expect(result.current).toEqual({ mode: 'srcdoc' });
    expect((window as any).claude.wall.open).not.toHaveBeenCalled();
    (window as any).claude = { capabilities: { wall: true } };
    expect(wallAvailable()).toBe(false);
  });
  it('says nothing is wanted when there is no document yet', () => {
    withWall();
    expect(renderHook(() => useWallFrame('page', null)).result.current).toEqual({ mode: 'srcdoc' });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('on the computer', () => {
  beforeEach(() => withWall());
  it('asks for the kind and document, shows "opening" until main answers, then the address', async () => {
    const { result } = renderHook(() => useWallFrame('html-preview', '<p>x</p>'));
    expect(result.current).toEqual({ mode: 'opening' });
    await waitFor(() => expect(result.current).toEqual({ mode: 'ready', url: 'ycwall://t1/' }));
    expect(open).toHaveBeenCalledWith('html-preview', '<p>x</p>');
  });
  it('gives the address back when the frame goes away, and when the document changes (never framing the old one for the new)', async () => {
    const { result, rerender, unmount } = renderHook(({ d }) => useWallFrame('page', d), { initialProps: { d: '<p>a</p>' } });
    await waitFor(() => expect(result.current.mode).toBe('ready'));
    rerender({ d: '<p>b</p>' });
    expect(result.current).toEqual({ mode: 'opening' });          // the old address is not shown for the new document
    await waitFor(() => expect(result.current).toEqual({ mode: 'ready', url: 'ycwall://t2/' }));
    expect(close).toHaveBeenCalledWith('t1');
    unmount();
    expect(close).toHaveBeenCalledWith('t2');
  });
  it('never frames a closed address again when the document changes and changes back before an answer', async () => {
    const { result, rerender } = renderHook(({ d }) => useWallFrame('page', d), { initialProps: { d: '<p>a</p>' } });
    await waitFor(() => expect(result.current.mode).toBe('ready'));
    open.mockImplementationOnce(() => new Promise(() => {}));
    rerender({ d: '<p>b</p>' });
    rerender({ d: '<p>a</p>' });
    expect(result.current).toEqual({ mode: 'opening' });
  });
  it('gives the address back when there is no document any more (closed, waiting for an approval)', async () => {
    const { result, rerender } = renderHook(({ d }: { d: string | null }) => useWallFrame('page', d), { initialProps: { d: '<p>a</p>' as string | null } });
    await waitFor(() => expect(result.current.mode).toBe('ready'));
    rerender({ d: null });
    expect(close).toHaveBeenCalledWith('t1');
  });
  it('an answer that arrives after the screen moved on is handed straight back and never framed', async () => {
    let release!: (v: unknown) => void;
    open = vi.fn(() => new Promise((r) => { release = r; }));
    close = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { capabilities: { wall: true }, wall: { open, close } };
    const { unmount } = renderHook(() => useWallFrame('page', '<p>a</p>'));
    unmount();
    await act(async () => { release({ ok: true, token: 'late', url: 'ycwall://late/' }); });
    expect(close).toHaveBeenCalledWith('late');
  });
});

describe('when the wall cannot open', () => {
  it('shows main\'s sentence and a retry, and never falls back to the in-page frame', async () => {
    withWall([{ ok: false, code: 'TOO_MANY', message: 'Too many pages are open in this window.' }, { ok: true, token: 'tok', url: 'ycwall://tok/' }]);
    const { result } = renderHook(() => useWallFrame('page', '<p>a</p>'));
    await waitFor(() => expect(result.current.mode).toBe('failed'));
    expect(result.current).toMatchObject({ mode: 'failed', message: 'Too many pages are open in this window.' });
    await act(async () => { (result.current as any).retry(); });
    await waitFor(() => expect(result.current).toEqual({ mode: 'ready', url: 'ycwall://tok/' }));
  });
  it('a call that throws gets the one plain sentence, not an invented cause', async () => {
    withWall();
    open.mockRejectedValue(new Error('socket hang up'));
    const { result } = renderHook(() => useWallFrame('page', '<p>a</p>'));
    await waitFor(() => expect(result.current.mode).toBe('failed'));
    expect((result.current as any).message).toBe(WALL_FAILED_MESSAGE);
  });
});
