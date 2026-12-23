// Destin: Antigravity chats stay on one device. With the Mesh on they are not listed, sent or moved, and look and work as with it off.
// (The start of such a chat asking the Mesh nothing is tested on the real wiring in ../agy-ipc-wiring.test.ts.)
import { describe, it, expect, vi } from 'vitest';
import { makeMeshHostApp, type MeshHostAppDeps } from '../../src/main/mesh-host-app';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import { sharesWithDevices, resolveResumeMode } from '../../src/main/carried-start';
import { chatIdOf } from '../../src/renderer/components/mesh/session-chat';
import type { PastSession } from '../../src/shared/types';
import type { MeshChatFact } from '../../src/shared/mesh-devices-types';

const host = () => makeMeshHostApp({
  runtime: () => null, isLive: () => true,
  providerOf: (id: string) => (id === 'tab-agy' ? 'antigravity' : 'claude'),
  claudeIdOf: (id: string) => `conv-${id}`,
  claudePairs: () => [['tab-agy', 'conv-tab-agy'], ['tab-cc', 'conv-tab-cc']],
  broadcast: () => {},
} as unknown as MeshHostAppDeps);

describe('Antigravity chats and the Mesh', () => {
  it('have no Mesh id, so nothing about them is watched, sent or moved', () => {
    const app = host();
    expect(app.chatIdForSession('tab-agy')).toBeNull();
    expect(app.sessionIdForChat('claude-code:conv-tab-agy')).toBeNull();
    // the Claude Code chat beside it is unchanged
    expect(app.chatIdForSession('tab-cc')).toBe('claude-code:conv-tab-cc');
    expect(app.sessionIdForChat('claude-code:conv-tab-cc')).toBe('tab-cc');
  });

  it('keep their Resume row exactly as with the Mesh off', () => {
    const row = { sessionId: 'a1', name: 'An Antigravity chat', projectSlug: 'p', projectPath: '/p', lastModified: 5, size: 9, provider: 'antigravity' } as PastSession;
    // even a stray fact under the same id changes nothing
    const fact = { chatId: 'claude-code:a1', sessionId: 'a1', title: 'Other', isThisDevice: false, deviceName: 'Laptop', runtime: 'claude-code', bytesHere: 1, bytesTotal: 2 } as unknown as MeshChatFact;
    expect(mergeMeshRows([row], [])).toEqual([row]);
    expect(mergeMeshRows([row], [fact])).toEqual([row]);
  });

  it('are offered no device chip or project copy (no chat id on the screen side)', () => {
    expect(chatIdOf({ provider: 'antigravity', resumeSessionId: 'a1' })).toBeNull();
    expect(chatIdOf({ provider: 'claude', resumeSessionId: 'a1' })).toBe('claude-code:a1');
  });

  it('reopen without the remembered-mode step the Mesh carries between devices', async () => {
    expect([sharesWithDevices('antigravity'), sharesWithDevices('shell'), sharesWithDevices('native'), sharesWithDevices(undefined)]).toEqual([false, false, true, true]);
    const read = vi.fn(async () => null);
    const opts = { provider: 'antigravity', resumeSessionId: 'a1', cwd: '/p' };
    const out = await resolveResumeMode(opts, { log: read, own: read, transcript: read } as never, {} as never);
    expect(out).toBe(opts);
    expect(read).not.toHaveBeenCalled();
  });
});
