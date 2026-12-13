// A watch tab replaced by the local session of the same chat: the person stays on the same chat and keeps what they typed.
import { describe, expect, it, vi } from 'vitest';
import { carryDraft, chooseAfterDestroyedHere } from '../src/renderer/state/swap-tab';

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
