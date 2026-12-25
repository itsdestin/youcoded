import React, { useState, useRef, useEffect } from 'react';
import { useGameState } from '../../state/game-context';
import { GameConnection } from '../../state/game-types';
import { SectionLabel, TextInput } from '../ui';

interface Props {
  connection: GameConnection;
}

export default function GameChat({ connection }: Props) {
  const state = useGameState();
  const [text, setText] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Only the list scrolls: scrollIntoView would also push the whole window up.
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [state.chatMessages]);

  const send = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    connection.sendChat(trimmed);
    setText('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  };

  // The you-vs-them colour pair, as on the board and leaderboard.
  const colorForSender = (from: string): string =>
    from === state.username ? 'text-accent' : 'text-fg-muted';

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="dialog-header px-3 py-1.5 shrink-0">
        <SectionLabel>Game chat</SectionLabel>
      </div>

      <div ref={listRef} className="scroll-mask scroll-smooth flex-1 overflow-y-auto px-3 py-1.5 flex flex-col gap-1">
        {state.chatMessages.length === 0 ? (
          <p className="text-xs text-fg-muted italic">No messages yet</p>
        ) : (
          state.chatMessages.map((msg, i) => (
            <div key={i} className="flex gap-1.5 text-xs">
              <span className={`font-medium shrink-0 ${colorForSender(msg.from)}`}>
                {msg.from}:
              </span>
              <span className="text-fg-2 break-words min-w-0">{msg.text}</span>
            </div>
          ))
        )}
      </div>

      <div className="px-3 py-2 shrink-0">
        {/* Not an InputGroup: there is no submit button; Enter sends. */}
        <TextInput
          type="text"
          size="md"
          aria-label="Game chat message"
          className="w-full"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Say something..."
          maxLength={200}
        />
      </div>
    </div>
  );
}
