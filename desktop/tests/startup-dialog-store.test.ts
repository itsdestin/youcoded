// What a switched-off message box says, and who counts as started.
import { describe, it, expect } from 'vitest';
import { composerDisabledReason } from '../src/renderer/state/startup-dialog-store';

it('a switched-off box says why', () => {
  expect(composerDisabledReason({ ended: true })).toBe('This chat has ended');
  expect(composerDisabledReason({ ended: false })).toBe('This chat moved to another device');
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
