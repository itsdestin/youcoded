// Fast mode and the effort level are remembered PER CHAT: the store, what a new or restarted chat starts with, the retyping of a chat's own values, and the chip's answer (modes:get / modes:set with a chat).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// the open chat's ids come from the session layer; each test names them
let keys: { conversationId: string; meshChat: string | null; watched: boolean } = { conversationId: 'c1', meshChat: null, watched: false };
let meshSettings: Record<string, string | boolean> | null = null;
vi.mock('../src/main/ipc/session', () => ({ chatKeysFor: async () => keys, meshMoveHold: () => null }));
vi.mock('../src/main/mesh/active', () => ({ activeMeshUi: () => (meshSettings ? { settingsOf: async () => meshSettings } : null) }));

import { modesChannels } from '../src/main/ipc/modes';
import { IPC } from '../src/shared/backend-contract';
import { chatModesOf, launchModesOf, applyChatModes, adoptChatModes } from '../src/main/chat-modes';
import { onLocalRecordChange, type RecordChange } from '../src/main/conversations/record-changes';

const get = (p?: unknown) => (modesChannels.find((c) => c.name === IPC.MODES_GET) as any).handler(p, {});
const set = (p: unknown) => (modesChannels.find((c) => c.name === IPC.MODES_SET) as any).handler(p, {});

let home = '';
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-modes-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  keys = { conversationId: 'c1', meshChat: null, watched: false }; meshSettings = null;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });

describe('each chat keeps its own Fast mode and effort', () => {
  it('a change in one chat does not show in another, and a chat with no choice of its own shows the device\'s last choice', async () => {
    keys = { ...keys, conversationId: 'a' }; await set({ effort: 'high', fast: true, sessionId: 'tab-a' });
    keys = { ...keys, conversationId: 'b' }; await set({ effort: 'low', sessionId: 'tab-b' });
    keys = { ...keys, conversationId: 'a' }; expect(await get({ sessionId: 'tab-a' })).toEqual({ fast: true, effort: 'high' });
    keys = { ...keys, conversationId: 'b' }; expect(await get({ sessionId: 'tab-b' })).toEqual({ fast: true, effort: 'low' });   // b never chose Fast: it starts from the last choice (a's, on)
    keys = { ...keys, conversationId: 'new' }; expect(await get({ sessionId: 'tab-new' })).toEqual({ fast: true, effort: 'low' });   // a new chat: the device's most recent choice
    expect(await get()).toEqual({ fast: true, effort: 'low' });   // the device file is still the last choice
  });
  it('a change made with no chat only moves the device\'s last choice', async () => {
    await set({ effort: 'max' });
    expect(await chatModesOf('c1')).toEqual({});
    expect(await get()).toEqual({ fast: false, effort: 'max' });
  });
  it('a chat the Mesh knows announces the change, a watched one writes nothing here', async () => {
    const seen: RecordChange[] = []; const off = onLocalRecordChange((c) => seen.push(c));
    keys = { conversationId: 'c1', meshChat: 'claude-code:c1', watched: false }; await set({ effort: 'high', sessionId: 't' });
    keys = { conversationId: 't2', meshChat: 'claude-code:c2', watched: true }; await set({ effort: 'low', sessionId: 't2' });
    off();
    expect(seen).toEqual([{ kind: 'chat', chat: 'claude-code:c1', fields: { effort: 'high' } }]);
    expect(await chatModesOf('t2')).toEqual({});
  });
  it('a chat that runs on another device shows that chat\'s value from the Mesh, or nothing at all (never this device\'s own)', async () => {
    await set({ effort: 'max', fast: true });
    keys = { conversationId: 'x', meshChat: 'claude-code:x', watched: true };
    meshSettings = { effort: 'low', fast: false }; expect(await get({ sessionId: 'w' })).toEqual({ fast: false, effort: 'low' });
    meshSettings = {}; expect(await get({ sessionId: 'w' })).toBeNull();
  });
  it('a value that arrived from another device is kept without being announced, and only a known level', async () => {
    const seen: RecordChange[] = []; const off = onLocalRecordChange((c) => seen.push(c));
    expect(await applyChatModes('c1', { effort: 'high', fast: true })).toBe(true);
    expect(await applyChatModes('c1', { effort: 'high' })).toBe(false);
    expect(await applyChatModes('c1', { effort: 'extreme' as never })).toBe(false);
    off();
    expect(seen).toEqual([]); expect(await chatModesOf('c1')).toEqual({ effort: 'high', fast: true });
  });
  it('a value saved under the tab\'s id before the chat had its own id moves to it', async () => {
    await applyChatModes('tab-1', { effort: 'low' }); await adoptChatModes('tab-1', 'conv-1');
    expect(await chatModesOf('conv-1')).toEqual({ effort: 'low' });
  });
});

describe('what a chat that starts again is launched with', () => {
  it('nothing when it has no values of its own (it starts as it always did)', async () => { expect(await launchModesOf('nobody')).toEqual({}); });
  it('its own effort level and Fast mode, whatever the device last chose', async () => {
    await applyChatModes('c1', { effort: 'max', fast: true }); await applyChatModes('c2', { effort: 'low', fast: false });
    expect(await launchModesOf('c1')).toEqual({ effort: 'max', fast: true });
    expect(await launchModesOf('c2')).toEqual({ effort: 'low', fast: false });
  });
  it('"auto" is not a level the launch flag takes: the chat starts on the device\'s own', async () => {
    await applyChatModes('c3', { effort: 'auto', fast: false });
    expect(await launchModesOf('c3')).toEqual({ fast: false });
  });
});
