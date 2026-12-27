// Pins for the clear-up pass on chat-on-another-device wording and phone naming (Destin's notes on the built screens).
import { describe, expect, it, vi } from 'vitest';

describe('a phone says "This phone"', () => {
  it('the Android app on its own backend names this device "This phone"; a computer, or a phone paired to a computer, says "This computer"', async () => {
    vi.resetModules();
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const had = g.window;
    g.window = { __PLATFORM__: 'android' };
    try {
      const platform = await import('../../src/renderer/platform');
      const { deviceLabel } = await import('../../src/renderer/components/mesh/mesh-words');
      platform.setConnectionMode('local');
      expect(deviceLabel({ name: 'Phone', isThis: true, offline: false })).toBe('This phone');
      platform.setConnectionMode('remote');   // (a phone paired to a computer: the work really is on the computer)
      expect(deviceLabel({ name: 'Phone', isThis: true, offline: false })).toBe('This computer');
      g.window.__PLATFORM__ = 'electron';
      platform.setConnectionMode('local');
      expect(deviceLabel({ name: 'Desktop', isThis: true, offline: false })).toBe('This computer');
    } finally { g.window = had; }
  });
});

describe('a chat stored only on a device that is off', () => {
  it('says the approved sentence with the real device name, in the failure box and in the Resume popup alike', async () => {
    const { failureWords, watchWords } = await import('../../src/renderer/components/mesh/mesh-words');
    const { continueFailure } = await import('../../src/renderer/components/MeshChatBits');
    const s = 'This chat is stored on Laptop, which is offline. It will open when Laptop is on.';
    expect(watchWords.storedOffline('Laptop')).toBe(s);
    expect(failureWords({ reason: 'chat-unreachable' }, 'Laptop')).toEqual({ message: s });
    expect(continueFailure({ reason: 'chat-unreachable' }, 'Laptop')).toBe(s);
  });
});
