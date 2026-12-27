// @vitest-environment jsdom
// The watched chat's terminal view: it draws what the other device sends and can send nothing into that terminal.
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WatchedTerminal from '../src/renderer/components/mesh/WatchedTerminal';
import * as device from '../src/renderer/device';

vi.mock('../src/renderer/state/watch-state', async (load) => ({ ...(await load<object>()), isWatchedChat: () => true }));

const calls: Array<[string, unknown[]]> = [];
const watchTerminal = vi.fn();
/** Any other use of the app's bridge (typing, resizing, repaint, a terminal) is recorded and fails the test. */
const bridge = (name: string): any => new Proxy({}, { get: (_t, key: string) => (...args: unknown[]) => { if (key === 'onWatchState') return () => {}; calls.push([`${name}.${key}`, args]); return Promise.resolve(); } });
const shown = { cols: 80, lines: [[['$ echo ', null, null, 0], ['hi', 2, null, 1]], [['\x1b[6n', null, null, 0]]] };

beforeEach(() => {
  vi.useFakeTimers(); calls.length = 0; watchTerminal.mockReset();
  watchTerminal.mockImplementation(async (r: { on: boolean }) => ({ ok: true, rev: 1, ...(r.on ? { screen: shown } : {}) }));
  (window as any).claude = { mesh: { watchTerminal }, session: bridge('session'), terminal: bridge('terminal') };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const mount = async (visible = true) => { const r = render(<WatchedTerminal sessionId="s1" visible={visible} notice="This lives on Laptop." />); await act(async () => { await vi.advanceTimersByTimeAsync(10); }); return r; };

describe('WatchedTerminal', () => {
  it('draws the screen; a key goes to the running device by name, and pasting and clicking reach nothing', async () => {
    const watchCall = vi.fn(async () => ({ ok: true, result: { status: 'done' } }));
    (window as any).claude.mesh.watchCall = watchCall;
    const r = await mount();
    expect(r.container.textContent).toContain('$ echo hi');
    const area = r.container.querySelector('[data-watched-terminal]')!.querySelector('div')!;
    fireEvent.keyDown(area, { key: 'Enter' }); fireEvent.keyDown(area, { key: 'c', ctrlKey: true });
    fireEvent.paste(area, { clipboardData: { getData: () => 'rm -rf /\r' } });
    fireEvent.click(area);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(watchCall.mock.calls).toEqual([['s1', 'session:terminal-key', { key: 'enter' }], ['s1', 'session:terminal-key', { key: 'ctrl-c' }]]);
    expect(calls).toEqual([]);
    for (const [req] of watchTerminal.mock.calls) expect(Object.keys(req).sort()).toEqual(['on', 'sessionId', 'since']);
    expect(r.container.querySelector('textarea, input, .xterm')).toBeNull();
  });
  it('a phone says how many columns fit its screen; a computer says nothing about width', async () => {
    const box = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 72 } as DOMRect);
    await mount();
    expect(watchTerminal.mock.calls[0][0]).not.toHaveProperty('cols');
    cleanup(); watchTerminal.mockClear();
    const touch = vi.spyOn(device, 'phoneTerminalLayout').mockReturnValue(true);
    await mount();
    expect(watchTerminal.mock.calls[0][0]).toMatchObject({ cols: 50 });
    box.mockRestore(); rect.mockRestore(); touch.mockRestore();
  });
  it('asks only while open: not when hidden, and says it stopped when it closes', async () => {
    await mount(false);
    expect(watchTerminal).not.toHaveBeenCalled();
    cleanup();
    const r = await mount();
    r.rerender(<WatchedTerminal sessionId="s1" visible={false} notice="x" />);
    expect(watchTerminal.mock.calls.at(-1)![0]).toMatchObject({ on: false });
    const after = watchTerminal.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(watchTerminal.mock.calls.length).toBe(after);
  });
  it('an older app on the other device leaves today’s one-line notice', async () => {
    watchTerminal.mockImplementation(async () => ({ ok: false, reason: 'old' }));
    const r = await mount();
    expect(r.container.textContent).toContain('This lives on Laptop.');
  });
});
