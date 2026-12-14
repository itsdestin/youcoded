import { describe, expect, it } from 'vitest';
import { PROVIDER_CAPS } from '../src/shared/session-capabilities';
import type { SessionProvider } from '../src/shared/types';

describe('provider capabilities', () => {
  it('declares the non-PTY ACP provider without inheriting Claude process behavior', () => {
    const provider: SessionProvider = 'antigravity';
    expect(PROVIDER_CAPS[provider]).toEqual({
      usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true,
      supportsQueue: false, supportsResume: true, ownsStore: true,
    });
  });
});
