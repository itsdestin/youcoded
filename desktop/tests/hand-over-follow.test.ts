// The follow rules for a chat taken to another device, without the rest of the app (state/hand-over-follow.ts).
import { describe, it, expect } from 'vitest';
import { createHandOverFollow } from '../src/renderer/state/hand-over-follow';

const box = { readDraftPayload: () => ({ text: '', attachments: [] }), transferDraft: () => {} } as any;

describe('hand-over follow: a person on a different chat stays there', () => {
  it('names the new tab before it exists while another chat is on screen: creating it must not pull the person away', () => {
    const f = createHandOverFollow();
    // the engine names the new tab first; the old tab is gone and "other" is on screen
    const out = f.destroyed({ id: 'old', focusId: 'new', selected: 'other', existingIds: ['other'], box });
    expect(out).toEqual({ select: null, wait: null });
    expect(f.created('new', 'other')).toBe(false); // the window must not select it
  });
  it('a tab that has nothing to do with a hand-over is still selected on creation', () => {
    const f = createHandOverFollow();
    expect(f.created('fresh', 'other')).toBe(true);
  });
  it('when the old tab WAS on screen the new tab is still brought forward when it appears', () => {
    const f = createHandOverFollow();
    const out = f.destroyed({ id: 'old', focusId: 'new', selected: 'old', existingIds: ['old'], box });
    expect(out).toEqual({ select: null, wait: 'new' });
    expect(f.created('new', 'old')).toBe(true);
  });
});
