// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => ({ username: 'You', chatMessages: [{ from: 'Jake', text: 'good luck' }] }),
}));
import GameChat from '../src/renderer/components/game/GameChat';

afterEach(cleanup);

describe('GameChat', () => {
  // scrollIntoView scrolls every ancestor too: it pushed the whole window up, top bar and all.
  it('scrolls only its own message list to the newest message', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const set = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => 0, set });
    render(<GameChat connection={{ sendChat: vi.fn() } as any} />);
    expect(screen.getByText('good luck')).toBeTruthy();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(500);
  });
});
