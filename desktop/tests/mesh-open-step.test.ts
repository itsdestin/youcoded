import { describe, it, expect } from 'vitest';
import { meshOpenStep } from '../src/renderer/components/MeshChatBits';

// A Resume press on a chat that runs on another device: what the Resume list does with the answer.
describe('meshOpenStep', () => {
  it('closes the list when the chat opened as a watched chat', () => {
    expect(meshOpenStep({ ok: true })).toBe('close-list');
  });
  it('shows the offline popup when the device went off after the list was drawn', () => {
    expect(meshOpenStep({ ok: false, reason: 'device-offline' })).toBe('offline-popup');
  });
  it('keeps checking while a chat that just moved has no copy listed yet', () => {
    expect(meshOpenStep({ ok: false, reason: 'copy-not-here-yet' })).toBe('checking');
  });
  it('is a failure for any other answer', () => {
    expect(meshOpenStep({ ok: false, reason: 'gone' })).toBe('failure');
    expect(meshOpenStep(undefined)).toBe('failure');
  });
});
