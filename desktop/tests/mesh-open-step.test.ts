import { describe, it, expect } from 'vitest';
import { meshOpenStep } from '../src/renderer/components/MeshChatBits';

// Welcome back: a single row's Resume for a chat that runs on another device must behave like the bulk Resume.
describe('meshOpenStep', () => {
  it('marks the row as launched in Welcome back when the chat opened as a watched chat', () => {
    expect(meshOpenStep({ ok: true }, true)).toBe('mark-launched');
  });
  it('closes the list in the normal Resume list when the chat opened', () => {
    expect(meshOpenStep({ ok: true }, false)).toBe('close-list');
  });
  it('shows the existing offline popup when the device went off after the list was drawn', () => {
    expect(meshOpenStep({ ok: false, reason: 'device-offline' }, true)).toBe('offline-popup');
  });
  it('reports a failure for any other refusal or a missing answer', () => {
    expect(meshOpenStep({ ok: false, reason: 'gone' }, true)).toBe('failure');
    expect(meshOpenStep(undefined, false)).toBe('failure');
  });
});
