import { describe, expect, it } from 'vitest';
import { PROVIDER_CAPS } from '../src/shared/session-capabilities';
import type { SessionProvider } from '../src/shared/types';
import { AgyAcpClient } from '../src/main/agy/acp-client';

describe('provider capabilities', () => {
  it('provides the ACP operations needed by the first session slice', () => {
    expect(typeof AgyAcpClient.prototype.initialize).toBe('function');
    expect(typeof AgyAcpClient.prototype.newSession).toBe('function');
    expect(typeof AgyAcpClient.prototype.prompt).toBe('function');
    expect(typeof AgyAcpClient.prototype.cancel).toBe('function');
    expect(typeof AgyAcpClient.prototype.resume).toBe('function');
    expect(typeof AgyAcpClient.prototype.load).toBe('function');
  });

  it('declares the non-PTY ACP provider without inheriting Claude process behavior', () => {
    const provider: SessionProvider = 'antigravity';
    expect(PROVIDER_CAPS[provider]).toEqual({
      usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true,
      supportsQueue: false, supportsResume: true, ownsStore: true,
    });
  });
});
