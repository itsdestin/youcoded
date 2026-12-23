// @vitest-environment jsdom
// The phone's terminal keys and scroll arrows while the connection is down: the computer refuses the input, so the
// page says so instead of doing nothing.
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import TerminalToolbar, { TerminalScrollButtons } from '../src/renderer/components/TerminalToolbar';

beforeAll(() => { (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }; });
afterEach(() => { cleanup(); delete (window as any).claude; });

function stub(canSend: boolean) {
  const sendInput = vi.fn();
  (window as any).claude = { session: { sendInput, canSend: () => canSend } };
  const notices: string[] = [];
  window.addEventListener('youcoded:notice', (e: any) => notices.push(e.detail.message));
  return { sendInput, notices };
}

describe('terminal keys on a lost connection', () => {
  it('a key and a scroll arrow each say nothing was sent', () => {
    const { sendInput, notices } = stub(false);
    render(<><TerminalToolbar sessionId="s1" /><TerminalScrollButtons sessionId="s1" /></>);
    fireEvent.click(screen.getByText('Esc'));
    fireEvent.click(screen.getByLabelText('Scroll up'));
    expect(sendInput).not.toHaveBeenCalled();
    expect(notices).toEqual(['Not connected — that key wasn’t sent.', 'Not connected — that key wasn’t sent.']);
  });

  it('sends as before while connected', () => {
    const { sendInput, notices } = stub(true);
    render(<TerminalToolbar sessionId="s1" />);
    fireEvent.click(screen.getByText('Esc'));
    expect(sendInput).toHaveBeenCalledWith('s1', '\x1b');
    expect(notices).toEqual([]);
  });
});
