// @vitest-environment jsdom
// Projects > Conversations lists what Resume lists: the other devices' chats of the project too, under the folder of the copy here, named for their device.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/main/session-browser', () => ({
  listPastSessions: vi.fn(async () => ([{ sessionId: 'mine', name: 'Mine', projectSlug: '-here-proj', projectPath: '/here/proj', lastModified: 1, size: 9 }])),
}));
const fact = (sessionId: string, cwd: string, more: object = {}) => ({ chatId: `claude:${sessionId}`, sessionId, title: sessionId, cwd, lastUsedMs: 5, lastMessageMs: 5, model: null, runtime: 'claude-code', device: 'd', deviceName: 'Laptop', isThisDevice: false, deviceOnline: true, contents: 'here', bytesHere: 1, bytesTotal: 1, heldOn: null, ...more });
const ui = {
  chatFacts: vi.fn(async () => [fact('theirs', '/there/proj'), fact('elsewhere', '/there/other')]),
  localFolder: vi.fn(async (d: string) => d.replace('/there/', '/here/')),
};
const active = vi.hoisted(() => ({ ui: null as unknown }));
vi.mock('../src/main/mesh/active', async (real) => ({ ...(await real<object>()), activeMeshUi: () => active.ui }));

import { listProjectConversations } from '../src/main/project-conversations';
import { ConversationsTab } from '../src/renderer/components/project-view/tabs/ConversationsTab';

afterEach(() => { cleanup(); active.ui = null; });

describe('Projects > Conversations with the Mesh', () => {
  it('Mesh off: this device\'s own chats only', async () => {
    expect((await listProjectConversations('/here/proj')).map((s) => s.sessionId)).toEqual(['mine']);
  });
  it('Mesh on: the other devices\' chats of this project join them, newest first, and wear their device\'s name', async () => {
    active.ui = ui;
    const rows = await listProjectConversations('/here/proj');
    expect(rows.map((s) => s.sessionId)).toEqual(['theirs', 'mine']);
    render(<ConversationsTab conversations={rows} onOpenPreview={() => {}} />);
    expect(screen.getAllByText('Laptop').length).toBeGreaterThan(0);
  });
});
