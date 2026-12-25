// Who may type while a session is starting.
import { describe, it, expect } from 'vitest';
import { composerDisabled, composerDisabledReason } from '../src/renderer/state/startup-dialog-store';

describe('composerDisabled', () => {
  const base = { moved: false, started: false, terminalTouch: false };

  it('chat view stays gated until the session has started (text would land in a startup dialog)', () => {
    expect(composerDisabled(base)).toBe(true);
    expect(composerDisabled({ ...base, started: true })).toBe(false);
  });

  it('terminal view on a touch device is the terminal\'s keyboard — usable before the start, to answer a startup dialog', () => {
    expect(composerDisabled({ ...base, terminalTouch: true })).toBe(false);
  });

  it('a moved session still switches it off everywhere', () => {
    expect(composerDisabled({ ...base, started: true, terminalTouch: true, moved: true })).toBe(true);
  });
});

describe('composerDisabledReason', () => {
  const base = { moved: false, started: false, promptWaiting: false };
  it('says what is actually happening', () => {
    expect(composerDisabledReason(base)).toBe('Starting…');
    expect(composerDisabledReason({ ...base, moved: true, started: true })).toBe('This chat moved to another device');
  });
  it('speaks of approval only when a question is waiting for an answer', () => {
    expect(composerDisabledReason({ ...base, promptWaiting: true })).toBe('Waiting for approval...');
  });
});

import { startedIds } from '../src/renderer/state/startup-dialog-store';
describe('startedIds (a window or phone connecting mid-startup)', () => {
  it('leaves out sessions the host says are still on their startup dialogs', () => {
    expect(startedIds([
      { id: 'running' },
      { id: 'on-trust-dialog', awaitingStart: true },
      { id: 'explicitly-started', awaitingStart: false },
    ])).toEqual(['running', 'explicitly-started']);
  });
});
