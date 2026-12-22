// The screen forgets a closed chat's pending model switch (app-chats-and-screens.test.tsx drives it through App).
import { describe, it, expect } from 'vitest';
import { pendingModelAfterClose } from '../src/renderer/state/closed-session-state';

describe('pendingModelAfterClose', () => {
  it('ends the switch when the open chat closes', () => expect(pendingModelAfterClose('opus', 'a', 'a')).toBeNull());
  it('leaves a switch in progress alone when a different chat closes', () => expect(pendingModelAfterClose('opus', 'b', 'a')).toBe('opus'));
  it('nothing pending stays nothing', () => expect(pendingModelAfterClose(null, 'a', 'a')).toBeNull());
});
