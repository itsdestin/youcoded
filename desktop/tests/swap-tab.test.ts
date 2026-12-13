// A watch tab replaced by the local session of the same chat: the person stays on the same chat and keeps what they typed.
import { describe, expect, it, vi } from 'vitest';
import { carryDraft, chooseAfterDestroyedHere, showCarriedDraftTab } from '../src/renderer/state/swap-tab';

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

describe('typed text of the replaced tab', () => {
  const box = (drafts: Record<string, string>) => ({ readDraftPayload: (id?: string) => ({ text: drafts[id ?? ''] ?? '', attachments: [] as string[] }), transferDraft: vi.fn() });
  it('moves to the new tab', () => {
    const b = box({ watch: 'half a message' });
    expect(carryDraft(b, 'watch', 'local')).toBe(true);
    expect(b.transferDraft).toHaveBeenCalledWith('watch', 'local');
  });
  it('is left alone when there is nothing typed, and never overwrites text already in the new tab', () => {
    const empty = box({}); expect(carryDraft(empty, 'watch', 'local')).toBe(false);
    const both = box({ watch: 'mine', local: 'theirs' }); expect(carryDraft(both, 'watch', 'local')).toBe(false); expect(both.transferDraft).not.toHaveBeenCalled();
  });
});

// Two-computer run 11: the device that LOST the chat to a move kept the typed text in the background (the old tab had already closed, so another tab was on screen) and it vanished from view.
describe('the tab that shows the carried text (a chat moved away from this window)', () => {
  it('is the chat\'s new tab even though another tab is on screen, once text was carried', () => {
    expect(showCarriedDraftTab({ carried: true, focusId: 'watch-new', existingIds: ['other', 'watch-new'], wasOnScreen: true })).toEqual({ select: 'watch-new', wait: false });
  });
  it('waits for the new tab when it is not in the list yet', () => {
    expect(showCarriedDraftTab({ carried: true, focusId: 'watch-new', existingIds: ['other'], wasOnScreen: true })).toEqual({ select: null, wait: true });
  });
  it('does nothing when no text was carried (the person stays where they are)', () => {
    expect(showCarriedDraftTab({ carried: false, focusId: 'watch-new', existingIds: ['watch-new'], wasOnScreen: true })).toEqual({ select: null, wait: false });
  });
  it('never switches the person away from a different chat they were looking at: the text just waits in the new tab', () => {
    expect(showCarriedDraftTab({ carried: true, focusId: 'watch-new', existingIds: ['other', 'watch-new'], wasOnScreen: false })).toEqual({ select: null, wait: false });
    expect(showCarriedDraftTab({ carried: true, focusId: 'watch-new', existingIds: ['other'], wasOnScreen: false })).toEqual({ select: null, wait: false });
  });
});
