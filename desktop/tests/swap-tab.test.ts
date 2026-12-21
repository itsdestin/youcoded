// A watch tab replaced by the local session of the same chat: the person stays on the same chat (the typed text needs no moving: tabs of a chat share one draft, tests/chat-draft.test.ts).
import { describe, expect, it } from 'vitest';
import { chooseAfterDestroyedHere } from '../src/renderer/state/swap-tab';

describe('which tab is selected after a watch tab is replaced', () => {
  it('the local session of the same chat when the watch tab was on screen', () => {
    expect(chooseAfterDestroyedHere({ destroyedId: 'watch', currentId: 'watch', remainingIds: ['other', 'local'], focusSessionId: 'local' })).toBe('local');
  });
  it('unchanged when another tab was on screen', () => {
    expect(chooseAfterDestroyedHere({ destroyedId: 'watch', currentId: 'other', remainingIds: ['other', 'local'], focusSessionId: 'local' })).toBe('other');
  });
  it('without a named focus the last remaining tab, as before', () => {
    expect(chooseAfterDestroyedHere({ destroyedId: 'a', currentId: 'a', remainingIds: ['b', 'c'] })).toBe('c');
    expect(chooseAfterDestroyedHere({ destroyedId: 'a', currentId: 'a', remainingIds: [] })).toBeNull();
  });
});
