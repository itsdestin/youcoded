// A rename is stored under the conversation's id and painted under the desktop id; a Claude runtime model is refused.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const setName = vi.hoisted(() => vi.fn(async (_p: string, _id: string, name: string) => ({ ok: true, name })));
vi.mock('../src/main/conversations/service', () => ({
  setManualSessionName: setName, resolveSessionName: vi.fn(), emitConversationMetaChanged: vi.fn(),
}));
vi.mock('../src/main/ipc/session', () => ({ sessionProviderFor: async () => 'claude' }));
import { createSessionNamingOps } from '../src/main/session-naming-ops';

describe('createSessionNamingOps', () => {
  const invalidate = vi.fn();
  const onRenamed = vi.fn();
  const topicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naming-ops-'));
  const ops = createSessionNamingOps({
    topicDir,
    runtime: { sessionNamer: { invalidate }, queueTitle: (_k: string, run: () => unknown) => run() } as any,
    storeIdOf: (id: string) => ({ desk: 'claude-id', lost: null, term: 'term', 'a/../b': 'a/../b' } as Record<string, string | null>)[id] ?? null,
    isShell: (id: string) => id === 'term',
    onRenamed,
  });

  it('stores under the conversation id and paints under the desktop id', async () => {
    expect(await ops.rename('desk', 'Biology')).toEqual({ ok: true, name: 'Biology' });
    expect(setName).toHaveBeenCalledWith('claude', 'claude-id', 'Biology');
    expect(onRenamed).toHaveBeenCalledWith('desk', 'Biology');
    expect(invalidate.mock.calls).toEqual([['desk'], ['claude-id']]);
  });

  // Claude Code's terminal status line reads this file, so a typed name has to reach it.
  it('writes the typed name to Claude Code’s topic file', async () => {
    await ops.rename('desk', 'Chemistry');
    expect(fs.readFileSync(path.join(topicDir, 'topic-claude-id'), 'utf8')).toBe('Chemistry\n');
  });

  it('writes no file for an id that is not a plain name', async () => {
    const before = fs.readdirSync(topicDir);
    await ops.rename('a/../b', 'Chemistry');
    expect(fs.readdirSync(topicDir)).toEqual(before);
  });

  it('saves nothing for a chat that ended before it was saved', async () => {
    setName.mockClear();
    expect(await ops.rename('lost', 'Biology')).toMatchObject({ ok: false });
    expect(setName).not.toHaveBeenCalled();
  });

  // A terminal has no conversation: a stored name would be a Resume row that can never be opened.
  it('renames a terminal on screen only, writing no record', async () => {
    setName.mockClear(); onRenamed.mockClear();
    expect(await ops.rename('term', '  Build  ')).toEqual({ ok: true, name: 'Build' });
    expect(onRenamed).toHaveBeenCalledWith('term', 'Build');
    expect(setName).not.toHaveBeenCalled();
    expect(await ops.rename('term', '   ')).toEqual({ ok: false, error: 'Enter a name.' });
  });

  it('refuses a model that could never run', async () => {
    expect(await ops.set({ model: { runtime: 'claude', providerId: 'p', modelId: 'm' } })).toMatchObject({ ok: false });
  });
});
