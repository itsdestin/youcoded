// @vitest-environment node
// A conversation the Resume browser lists (from a disk scan) but the search index has not reached must
// still preview (refs-service.ts fallback): on a fresh install there is no index at all.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = path.join(os.tmpdir(), `chatsearch-unindexed-${process.pid}`);

vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `chatsearch-unindexed-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
// Both reach for app state this test has no business touching.
vi.mock('../src/main/sync-spaces/service', () => ({ getManagedRoots: () => null }));
vi.mock('../src/main/conversations/service', () => ({ buildLocalProjectResolver: () => () => '/home/alice/project' }));
const mesh = vi.hoisted(() => ({ ui: null as unknown }));
vi.mock('../src/main/mesh/active', () => ({ activeMeshUi: () => mesh.ui }));

const ID = 'a3f2aaaa-1111-4111-8111-111111111111';
const SLUG = '-home-alice-project';

beforeAll(() => {
  fs.mkdirSync(path.join(HOME, '.claude', 'projects', SLUG), { recursive: true });
  fs.writeFileSync(
    path.join(HOME, '.claude', 'projects', SLUG, `${ID}.jsonl`),
    // Same shape as tests/fixtures/chatsearch/claude-session.jsonl: the reader
    // keys lines by `uuid`, and a user line needs a `promptId` to count as
    // something a person typed rather than a tool result wearing the user role.
    [
      JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-09-01T00:00:00Z', message: { role: 'user', content: 'why is the build slow' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-09-01T00:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Two of the three test files re-parse the same fixture.' }] } }),
    ].join('\n') + '\n',
  );
});

describe('previewing a conversation the index has not reached', () => {
  it('reads it off disk instead of refusing', async () => {
    const { readConversation } = await import('../src/main/chatsearch-index/refs-service');
    const res = await readConversation({ provider: 'claude', id: ID });
    if (!res.ok) throw new Error(res.error);
    expect(res.events.filter((e) => e.type === 'user-message' || e.type === 'assistant-text').map((e) => e.data.text))
      .toEqual(['why is the build slow', 'Two of the three test files re-parse the same fixture.']);
  });

  it('still refuses an id with no transcript anywhere', async () => {
    const { readConversation } = await import('../src/main/chatsearch-index/refs-service');
    const res = await readConversation({ provider: 'claude', id: '9c14bbbb-2222-4222-8222-222222222222' });
    expect(res.ok).toBe(false);
  });
});

describe('a search card for a chat with no file here', () => {
  const HELD = 'b7c1cccc-3333-4333-8333-333333333333';
  it('says “not synced” only when the Mesh does not have it here either', async () => {
    const dir = path.join(HOME, '.youcoded', 'chatsearch');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'claude-meta.json'), JSON.stringify({ v: 1, provider: 'claude', conversations: { [HELD]: { id: HELD, title: 'held', originalPath: '/home/alice/project' } } }));
    const { resolveConversations } = await import('../src/main/chatsearch-index/refs-service');
    const card = async (contents: string) => {
      mesh.ui = { chatKeyFor: (k: string, id: string) => `${k}:${id}`, chatFacts: async (c: string) => [{ chatId: c, isThisDevice: true, contents }] };
      const r = await resolveConversations([HELD]);
      return r.ok && r.results[0].status === 'ok' && r.results[0].notSyncedYet;
    };
    expect(await card('here')).toBe(false);
    expect(await card('arriving')).toBe(true);
    mesh.ui = null;
    const off = await resolveConversations([HELD]);
    expect(off.ok && off.results[0].status === 'ok' && off.results[0].notSyncedYet).toBe(true);
  });
});
