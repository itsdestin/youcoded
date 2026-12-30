// A chat that went there -> here -> there -> other off -> here: it is listed under a placed file's name ('P'), while everything the Mesh says names it by its own id ('O').
import { describe, it, expect } from 'vitest';
import { rowForChat, tabRunsChat } from '../src/shared/chat-identity';
import { mergeMeshRows } from '../src/main/mesh/browse-rows';
import { chatIdOf } from '../src/renderer/components/mesh/session-chat';
import { showChatHere, SHOW_CHAT_EVENT } from '../src/renderer/components/mesh/project-copy-actions';
import type { PastSession } from '../src/shared/types';
import type { MeshChatFact } from '../src/shared/mesh-devices-types';

const fact: MeshChatFact = {
  chatId: 'claude-code:O', sessionId: 'O', placedAs: 'P', leftovers: ['L'], title: 'back again', cwd: '/w', lastUsedMs: 1, model: null, runtime: 'claude-code', device: 'bb', deviceName: 'Desktop',
  isThisDevice: true, deviceOnline: true, contents: 'here', bytesHere: 1, bytesTotal: 1, heldOn: null,
};
const file = (id: string): PastSession => ({ sessionId: id, name: 'back again', projectSlug: 'w', projectPath: '/w', lastModified: 1, size: 1, provider: 'claude' } as PastSession);

describe('a chat listed under its placed file', () => {
  const rows = [{ ...file('P'), mesh: fact }, { ...file('other'), mesh: { ...fact, chatId: 'claude-code:other', sessionId: 'other', placedAs: undefined, leftovers: undefined } }];
  it('is found by every name it has', () => {
    for (const name of ['P', 'O', 'L', 'claude-code:O']) expect(rowForChat(rows, name)?.sessionId, name).toBe('P');
    expect(rowForChat(rows, 'nobody')).toBeUndefined();
  });
  it('its tab is the chat’s tab under the chat’s id and the file’s', () => {
    const tab = { resumeSessionId: 'P', chatId: 'claude-code:O' };
    for (const name of ['P', 'O', 'claude-code:O']) expect(tabRunsChat(tab, name), name).toBe(true);
    expect(tabRunsChat({ chatId: 'claude-code:O' }, 'O'), 'a view of another device runs nothing here').toBe(false);
    expect(chatIdOf({ provider: 'claude', ...tab })).toBe('claude-code:O');
  });
  it('“show the chat” finds that tab by the chat’s id', async () => {
    const info = { id: 'tab-1', provider: 'claude', ...{ resumeSessionId: 'P', chatId: 'claude-code:O' } };
    (globalThis as any).window = Object.assign(new EventTarget(), { claude: { session: { list: async () => [info] } } });
    const shown: unknown[] = [];
    (globalThis as any).window.addEventListener(SHOW_CHAT_EVENT, (e: CustomEvent) => shown.push(e.detail.info));
    expect(await showChatHere('claude-code:O', async () => {})).toBe(true);
    expect(shown).toEqual([info]);
    delete (globalThis as any).window;
  });
});

describe('the Resume list while the chat is open here', () => {
  it('shows no second row for it on the earlier file', () => {
    // (the open file is left out of the rows; its older files must not stand in for it)
    expect(mergeMeshRows([file('O'), file('L')], [fact], new Set(['P']))).toEqual([]);
  });
});
