// A page's chat reopened by another door (Welcome back, the Resume list) is still that page's running chat.
// The page used to think it was closed, asked to open it again, and was thrown back to the main chat.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageChatsStore } from '../src/main/pages/page-chats-store';
import type { SessionInfo } from '../src/shared/types';

const svc = vi.hoisted(() => ({ current: null as any }));
vi.mock('../src/main/pages/pages-service', () => ({ getPagesService: () => svc.current }));
vi.mock('../src/main/pages/page-assistant-note', () => ({ buildPageAssistantNote: async () => 'ABOUT THIS PAGE' }));
import { preparePageChat, pageChatStarted } from '../src/main/pages/page-assistant-session';

let dir: string;
let file: string;
const service = () => ({
  assistantChats: new PageChatsStore(() => file),
  store: { pageDir: async () => '/p/Pages/chores', list: async () => [{ id: 'personal:chores', name: 'Chores' }] },
});

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'page-resume-'));
  file = path.join(dir, 'page-assistant-chats.json');
  // The run before: a page chat with a saved conversation.
  const before = new PageChatsStore(() => file);
  await before.started('personal:chores', 's1', 'claude', '/p');
  await before.conversationKnown('s1', 'c1');
  await before.whenSaved();
  svc.current = service();
});
afterEach(async () => { await svc.current?.assistantChats.whenSaved(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('reopening a page chat without naming the page', () => {
  it('counts as the page’s running chat, keeps the page note, and still switches the window to it', async () => {
    const before = (await svc.current.assistantChats.list('personal:chores'))[0];
    const { opts, page } = await preparePageChat({ name: 'Resuming', cwd: '/p', resumeSessionId: 'c1' } as any);
    expect(opts.appendSystemPrompt).toBe('ABOUT THIS PAGE');
    const info = { id: 's9', provider: 'claude', cwd: '/p' } as unknown as SessionInfo;
    pageChatStarted(info, page!, 'c1', () => {}, () => {});
    await vi.waitFor(async () => expect(await svc.current.assistantChats.list('personal:chores'))
      .toMatchObject([{ conversationId: 'c1', sessionId: 's9', live: true }]));
    // WHY unset: a window that sees pageId does not switch to the chat, and the person asked for this one.
    expect(info.pageId).toBeUndefined();
    // Reopening is not using: a page with two chats keeps its "last used" order.
    expect((await svc.current.assistantChats.list('personal:chores'))[0].usedAt).toBe(before.usedAt);
  });

  it('knows the chat when it is resumed under a newer file than the page saved (moved away and back)', async () => {
    const { page } = await preparePageChat({ cwd: '/p', resumeSessionId: 'now-file' } as any, ['c1']);
    const info = { id: 's7', provider: 'claude', cwd: '/p' } as unknown as SessionInfo;
    pageChatStarted(info, page!, 'now-file', () => {}, () => {});
    await vi.waitFor(async () => expect(await svc.current.assistantChats.list('personal:chores'))
      .toMatchObject([{ conversationId: 'c1', sessionId: 's7', live: true }]));
  });

  it('leaves a conversation that is no page’s alone, and one whose page is gone', async () => {
    expect((await preparePageChat({ cwd: '/p', resumeSessionId: 'other' } as any)).page).toBeNull();
    svc.current.store.pageDir = async () => null;
    expect((await preparePageChat({ cwd: '/p', resumeSessionId: 'c1' } as any)).page).toBeNull();
  });
});

// Page chats opened and left unused filled the switcher with identical "New Session" rows.
describe('a new page chat’s name', () => {
  it('is its page’s name, marked as a stand-in so the chat can still be titled', async () => {
    const { opts, page } = await preparePageChat({ name: 'New Session', cwd: '', pageId: 'personal:chores' } as any);
    expect(opts.name).toBe('Chores');
    const mark = vi.fn();
    pageChatStarted({ id: 's2', provider: 'claude', cwd: '/p' } as unknown as SessionInfo, page!, undefined, () => {}, mark);
    expect(mark).toHaveBeenCalledWith('s2', 'Chores');
  });

  it('leaves a resumed chat’s name alone', async () => {
    const { opts, page } = await preparePageChat({ name: 'Resuming...', cwd: '/p', resumeSessionId: 'c1', pageId: 'personal:chores' } as any);
    expect(opts.name).toBe('Resuming...');
    expect(page!.standInName).toBeUndefined();
  });
});
