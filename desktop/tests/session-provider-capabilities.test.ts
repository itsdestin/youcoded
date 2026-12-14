import { describe, expect, it } from 'vitest';
import { PROVIDER_CAPS, capsOf, isClaudeCode, isSessionProvider, providerOrLegacyClaude } from '../src/shared/session-capabilities';
import type { SessionProvider } from '../src/shared/types';
import { AgyAcpClient } from '../src/main/agy/acp-client';

// Every value of the union, written out so a new SessionProvider member that is not added here
// fails `tsc` (the Record) before it can reach a runtime default.
const ALL: Record<SessionProvider, true> = { claude: true, native: true, shell: true, antigravity: true };

describe('provider capabilities', () => {
  it('provides the ACP operations needed by the first session slice', () => {
    expect(typeof AgyAcpClient.prototype.initialize).toBe('function');
    expect(typeof AgyAcpClient.prototype.newSession).toBe('function');
    expect(typeof AgyAcpClient.prototype.prompt).toBe('function');
    expect(typeof AgyAcpClient.prototype.cancel).toBe('function');
    expect(typeof AgyAcpClient.prototype.resume).toBe('function');
    expect(typeof AgyAcpClient.prototype.load).toBe('function');
  });

  it('has exactly one capability row for every session provider', () => {
    expect(Object.keys(PROVIDER_CAPS).sort()).toEqual(Object.keys(ALL).sort());
    for (const p of Object.keys(ALL)) expect(isSessionProvider(p)).toBe(true);
  });

  it('declares the non-PTY ACP provider without inheriting Claude process behavior', () => {
    const provider: SessionProvider = 'antigravity';
    expect(PROVIDER_CAPS[provider]).toEqual({
      usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true,
      supportsQueue: false, supportsResume: true, ownsStore: true,
      stopVia: 'acp-cancel', transcriptFormat: 'native', launchable: false,
    });
  });

  it('only Claude Code is the Claude Code provider', () => {
    expect(isClaudeCode('claude')).toBe(true);
    expect(isClaudeCode(undefined)).toBe(true); // legacy payload with no provider
    for (const p of ['native', 'shell', 'antigravity', '__test__', '']) expect(isClaudeCode(p)).toBe(false);
  });

  it('an unknown provider is refused, never defaulted', () => {
    expect(() => capsOf('__test__')).toThrow(/Unknown session provider/);
    expect(() => providerOrLegacyClaude('__test__')).toThrow(/Unknown session provider/);
    expect(providerOrLegacyClaude(undefined)).toBe('claude');
    expect(isSessionProvider('toString')).toBe(false); // prototype keys are not providers
  });
});
