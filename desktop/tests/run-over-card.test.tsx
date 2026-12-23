// @vitest-environment jsdom
// The shared end-of-run card: Flappy and 2048 behave alike (both celebrate a new best). That every solo
// game uses it, and that endRun never stops play, are ast-grep rules (solo-game-uses-run-over-card,
// arcade-end-run-keeps-playing).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import RunOverCard from '../src/renderer/components/game/RunOverCard';

afterEach(cleanup);

describe('the end of a run', () => {
  it('always offers a retry', () => {
    const onRetry = vi.fn();
    render(<RunOverCard reason="No moves left" score="12,480" isBest={false} onRetry={onRetry} />);
    fireEvent.click(screen.getByText('Play again'));
    expect(onRetry).toHaveBeenCalled();
  });

  it('celebrates a new best', () => {
    render(<RunOverCard reason="You hit a pipe" score="31 pipes" isBest onRetry={vi.fn()} />);
    expect(screen.getByText('New best')).toBeInTheDocument();
  });

  it('shows the target to beat when the run fell short', () => {
    // Not a scolding — the reason to press again.
    render(<RunOverCard reason="You hit a pipe" score="9 pipes" isBest={false} best="31 pipes" onRetry={vi.fn()} />);
    expect(screen.getByText(/Your best: 31 pipes/)).toBeInTheDocument();
    expect(screen.queryByText('New best')).toBeNull();
  });

  it('offers a way out, not only a way back in', () => {
    const onExit = vi.fn();
    render(<RunOverCard reason="x" score="1" isBest={false} onRetry={vi.fn()} onExit={onExit} />);
    fireEvent.click(screen.getByText('Back to games'));
    expect(onExit).toHaveBeenCalled();
  });
});

describe('a zero is not an achievement', () => {
  it('does not celebrate a scoreless run', () => {
    render(<RunOverCard reason="You hit the ground" score="0 pipes" isBest={false} onRetry={vi.fn()} />);
    expect(screen.queryByText('New best')).toBeNull();
  });

  it('does not print a zero as a target to beat', () => {
    // "Your best: 0 pipes" is not a target; it is a slightly insulting way of
    // saying nothing.
    render(<RunOverCard reason="You hit the ground" score="0 pipes" isBest={false} onRetry={vi.fn()} />);
    expect(screen.queryByText(/Your best/)).toBeNull();
  });
});
