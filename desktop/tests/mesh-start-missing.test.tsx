// @vitest-environment jsdom
// The bar of a chat that moved here and cannot start: its own Install / Sign in button, and the chat starts once that is done.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StuckStrip } from '../src/renderer/components/mesh/StuckStrip';
import { resetSignIn, startSignIn } from '../src/renderer/state/provider-sign-in-store';

afterEach(() => { cleanup(); resetSignIn('claude'); vi.useRealTimers(); delete (window as any).claude; });

const bridge = () => {
  const b = {
    mesh: { continueHere: vi.fn(async () => ({ ok: true })) },
    claudeCode: { install: vi.fn(async () => ({ success: true })), signIn: vi.fn(async () => true), status: vi.fn(async () => ({ state: 'signed-in' })) },
  };
  (window as any).claude = b;
  return b;
};

describe('a chat that could not start here', () => {
  it('offers Install when Claude Code is missing, and starts the chat once it is installed', async () => {
    const b = bridge();
    render(<StuckStrip sessionId="s1" stuck={{ kind: 'missing', missing: 'claude-missing', chatId: 'claude-code:c' }} />);
    expect(screen.getByText('Claude Code is not installed')).toBeTruthy();
    fireEvent.click(screen.getByText('Install Claude Code'));
    await waitFor(() => expect(b.mesh.continueHere).toHaveBeenCalledWith({ chatId: 'claude-code:c' }));
  });
  it('starts by itself once the person has signed in', async () => {
    vi.useFakeTimers();
    const b = bridge();
    render(<StuckStrip sessionId="s1" stuck={{ kind: 'signed-out', chatId: 'claude-code:c' }} />);
    expect(b.mesh.continueHere).not.toHaveBeenCalled();
    await act(async () => { void startSignIn('claude'); await vi.advanceTimersByTimeAsync(5_000); });
    expect(b.mesh.continueHere).toHaveBeenCalledTimes(1);
  });
});
