// @vitest-environment jsdom
// The games pane moves between chats and the terminal view; the game being played must survive the move.
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { useKeptPane } from '../src/renderer/components/use-kept-pane';

afterEach(cleanup);

function Board() {
  const [moves, setMoves] = useState(0);
  return <button onClick={() => setMoves((m) => m + 1)}>moves: {moves}</button>;
}

function Shell({ shown, open = true }: { shown: 'chat-a' | 'chat-b' | 'terminal'; open?: boolean }) {
  const pane = useKeptPane(open ? <Board /> : null);
  return (
    <>
      {(['chat-a', 'chat-b', 'terminal'] as const).map((id) => <div key={id} data-testid={id}>{shown === id ? pane.slot : null}</div>)}
      {pane.portal}
    </>
  );
}

describe('the games pane', () => {
  it('keeps the board through chat and view switches', () => {
    const view = render(<Shell shown="chat-a" />);
    fireEvent.click(screen.getByRole('button'));
    for (const shown of ['chat-b', 'terminal', 'chat-a'] as const) {
      view.rerender(<Shell shown={shown} />);
      expect(screen.getByTestId(shown).textContent).toBe('moves: 1');
    }
  });

  it('is gone once the pane is closed, and starts fresh when reopened', () => {
    const view = render(<Shell shown="chat-a" />);
    fireEvent.click(screen.getByRole('button'));
    view.rerender(<Shell shown="chat-a" open={false} />);
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(<Shell shown="chat-a" />);
    expect(screen.getByRole('button').textContent).toBe('moves: 0');
  });
});
