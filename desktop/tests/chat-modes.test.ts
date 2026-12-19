// Fast mode and the effort level are remembered PER CHAT: the store, what a new or restarted chat starts with, the retyping of a chat's own values, and the chip's answer (modes:get / modes:set with a chat).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// the open chat's ids come from the session layer; each test names them
let keys: { conversationId: string; meshChat: string | null; watched: boolean } = { conversationId: 'c1', meshChat: null, watched: false };
let meshSettings: Record<string, string | boolean> | null = null;
vi.mock('../src/main/ipc/session', () => ({ chatKeysFor: async () => keys }));
vi.mock('../src/main/mesh/active', () => ({ activeMeshUi: () => (meshSettings ? { settingsOf: async () => meshSettings } : null) }));

import { modesChannels } from '../src/main/ipc/modes';
import { IPC } from '../src/shared/backend-contract';
import { chatModesOf, commandsAtStart, restoreChatModes, applyChatModes, adoptChatModes } from '../src/main/chat-modes';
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

describe('what a chat that starts again is given', () => {
  const last = { fast: false, effort: 'auto' };
  it('nothing when its values already match what Claude Code starts with', () => {
    expect(commandsAtStart({}, last)).toEqual([]);
    expect(commandsAtStart({ effort: 'auto', fast: false }, last)).toEqual([]);
  });
  it('its own effort when it differs, and always "max" and Fast ON (Claude Code starts a session without them)', () => {
    expect(commandsAtStart({ effort: 'high' }, last)).toEqual(['/effort high\r']);
    expect(commandsAtStart({ effort: 'max' }, { fast: false, effort: 'max' })).toEqual(['/effort max\r']);
    expect(commandsAtStart({ fast: true }, { fast: true, effort: 'auto' })).toEqual(['/fast on\r']);
    expect(commandsAtStart({ fast: false }, { fast: true, effort: 'auto' })).toEqual(['/fast off\r']);
  });
  it('is typed once the terminal is free, never over a question, and gives up (said, not guessed) if it stays busy', async () => {
    await applyChatModes('c1', { effort: 'low', fast: true });
    const sent: string[] = []; let busy = 3; const waited: number[] = [];
    const r = await restoreChatModes({ conversationId: 'c1', blocked: () => busy-- > 0, send: (t) => { sent.push(t); return true; }, wait: async (ms) => { waited.push(ms); } });
    expect(r).toBe('sent'); expect(sent).toEqual(['/effort low\r', '/fast on\r']); expect(waited.filter((w) => w === 1000).length).toBe(3);
    const none: string[] = [];
    expect(await restoreChatModes({ conversationId: 'c1', blocked: () => true, send: (t) => { none.push(t); return true; }, wait: async () => undefined }, 5)).toBe('gave-up');
    expect(none).toEqual([]);
    expect(await restoreChatModes({ conversationId: 'unknown', blocked: () => false, send: () => true, wait: async () => undefined })).toBe('nothing');
  });
  it('asks again before EACH command: a screen that appears after the first one holds the second', async () => {
    await applyChatModes('c1', { effort: 'low', fast: true });
    const sent: string[] = []; let screen = false;
    const r = await restoreChatModes({ conversationId: 'c1', blocked: () => screen, send: (t) => { sent.push(t); screen = true; return true; }, wait: async () => undefined }, 3);
    expect(sent).toEqual(['/effort low\r']);            // the second never went in over the screen the first one left
    expect(r).toBe('gave-up');
  });
});
