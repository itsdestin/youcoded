// R-4 phase 3: the screen forgets a closed chat's pending model switch — in BOTH places App.tsx drops a chat.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { pendingModelAfterClose } from '../src/renderer/state/closed-session-state';

describe('pendingModelAfterClose', () => {
  it('ends the switch when the open chat closes', () => expect(pendingModelAfterClose('opus', 'a', 'a')).toBeNull());
  it('leaves a switch in progress alone when a different chat closes', () => expect(pendingModelAfterClose('opus', 'b', 'a')).toBe('opus'));
  it('nothing pending stays nothing', () => expect(pendingModelAfterClose(null, 'a', 'a')).toBeNull());
});

describe('App.tsx uses them on both close paths', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/App.tsx'), 'utf8');
  it('the session:destroyed handler and removeSessionLocally each drop the pending switch', () => {
    expect(src.split('pendingModelAfterClose(prev, id, openSessionIdRef.current)').length - 1).toBe(2);
  });
});
