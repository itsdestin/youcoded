// The app's side of the mesh bridge: which session runs a chat, and peer calls going through the real channel table (only `peerAllowed` entries run).
import { describe, expect, it, vi } from 'vitest';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';

const app = (live: Record<string, string>, pairs: Array<[string, string]> = []) => makeMeshHostApp({
  isLive: (id) => id in live, providerOf: (id) => live[id], claudeIdOf: (id) => pairs.find(([d]) => d === id)?.[1], claudePairs: () => pairs,
  runtime: () => null, broadcast: vi.fn(),
});
describe('mesh host app', () => {
  it('maps chats to the sessions this device runs, both ways', () => {
    const a = app({ n1: 'native', c1: 'claude' }, [['c1', 'claude-conv-1']]);
    expect(a.sessionIdForChat('native:n1')).toBe('n1');
    expect(a.sessionIdForChat('claude-code:claude-conv-1')).toBe('c1');
    expect(a.sessionIdForChat('claude-code:other')).toBeNull();
    expect(a.sessionIdForChat('native:c1')).toBeNull();          // a Claude Code session is not a native chat
    expect(a.sessionIdForChat('nonsense')).toBeNull();
    expect(a.chatIdForSession('n1')).toBe('native:n1');
    expect(a.chatIdForSession('c1')).toBe('claude-code:claude-conv-1');
    expect(a.chatIdForSession('gone')).toBeNull();
  });
  it('a peer call to a channel that is not peer-allowed is refused by the table; an unknown channel throws', async () => {
    const a = app({});
    expect(await a.call({ door: 'remote', peer: true, deviceId: 'd', name: 'B', audienceId: -1_000_000_001 }, 'settings:set', {})).toMatchObject({ peerRefused: true });
    await expect(a.call({ door: 'remote', peer: true, deviceId: 'd', name: 'B', audienceId: -1 }, 'no:such', {})).rejects.toThrow('no-such-channel');
  });
});
