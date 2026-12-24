// @vitest-environment jsdom
// The window is frameless: every screen that stands in for the app header must still let you move and close it.
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { RootErrorBoundary } from '../src/renderer/components/RootErrorBoundary';

let close: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  close = vi.fn(); openExternal = vi.fn();
  (window as any).claude = {
    window: { close, minimize: vi.fn(), maximize: vi.fn() },
    capabilities: { nativeWindows: true },
    shell: { openExternal },
    firstRun: { getState: async () => null, onStateChanged: (cb: unknown) => cb },
    off: vi.fn(),
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; vi.restoreAllMocks(); });

const closeWindow = () => fireEvent.click(screen.getByRole('button', { name: 'Close' }));
const Broken = (): React.ReactElement => { throw new Error('boom in the app'); };

describe('window controls before and instead of the app header', () => {
  it('setup can be closed', async () => {
    await act(async () => { render(<FirstRunView onComplete={() => {}} />); });
    closeWindow();
    expect(close).toHaveBeenCalled();
  });

  it('the whole-app crash screen says so, and offers reload, a report and the window buttons', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<RootErrorBoundary><Broken /></RootErrorBoundary>);
    expect(screen.getByText('YouCoded stopped working')).toBeTruthy();
    expect(screen.getByText('boom in the app')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    expect(openExternal.mock.calls[0][0]).toContain('github.com/itsdestin/youcoded/issues/new');
    expect(openExternal.mock.calls[0][0]).toContain(encodeURIComponent('boom in the app'));
    closeWindow();
    expect(close).toHaveBeenCalled();
  });

  // The in-app close prompt died with the app: without an answer here the X does nothing, forever.
  it.each([['Close', true], ['Cancel', false]])('the crash screen answers a close: %s', async (button, goes) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let ask!: (r: { requestId: string; sessions: number }) => void;
    const answerClose = vi.fn(async () => {});
    Object.assign((window as any).claude.window, { onCloseRequest: (cb: typeof ask) => { ask = cb; return () => {}; }, answerClose });
    render(<RootErrorBoundary><Broken /></RootErrorBoundary>);
    act(() => ask({ requestId: 'r1', sessions: 2 }));
    expect(screen.getByText(/2 conversations will stop/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: button === 'Close' ? 'Close window' : button }));
    expect(answerClose).toHaveBeenCalledWith(goes ? { requestId: 'r1', close: true, reopen: true } : { requestId: 'r1', close: false });
    expect(screen.queryByText(/conversations will stop/)).toBeNull();
  });

  it('the public bug report does not carry the name of the person\'s account folder', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Leaky = (): React.ReactElement => {
      const error = new Error('cannot read /home/jane/notes.txt');
      error.stack = [
        'Error: cannot read /home/jane/notes.txt',
        '    at a (file:///C:/Users/Jane%20Doe/AppData/app.js:1:2)',
        '    at b (C:\\Users\\Jane Doe\\AppData\\app.js:3:4)',
        '    at c (/Users/jane/Applications/app.js:5:6)',
      ].join('\n');
      throw error;
    };
    render(<RootErrorBoundary><Leaky /></RootErrorBoundary>);
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    const body = new URL(openExternal.mock.calls[0][0]).searchParams.get('body')!;
    expect(body).not.toMatch(/jane/i);
    expect(body).toContain('/home/user/notes.txt');
    expect(body).toContain('C:\\Users\\user\\AppData\\app.js:3:4');
  });
});
