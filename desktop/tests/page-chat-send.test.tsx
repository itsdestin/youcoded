// @vitest-environment jsdom
// A page's chat on the app's own engine or Antigravity has no terminal: its message box must send the way the
// main window's does, or the words only spin.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { PageChatPane } from '../src/renderer/components/pages/PageChatPane';

vi.mock('../src/renderer/components/ChatView', () => ({ default: () => null }));
let send: ReturnType<typeof vi.fn>;
let sendInput: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  send = vi.fn(async () => ({ ok: true }));
  sendInput = vi.fn();
  (window as any).claude = { native: { supported: true, send }, session: { sendInput }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(cleanup);

const pane = (provider: 'native' | 'antigravity') => render(
  <ChatProvider><SkillProvider>
    <PageChatPane page={{ id: 'p', name: 'Money' } as any} sessionId="s1" sessionName="Money" session={{ provider, cwd: '/p' }} status="ready" error={null}
      chats={[]} onListChats={() => {}} onOpenChat={() => {}} onNewChat={() => {}} onRetry={() => {}} onHide={() => {}} />
  </SkillProvider></ChatProvider>,
);

describe.each(['native', 'antigravity'] as const)('a page chat on %s', (provider) => {
  it('sends through the assistant, not a terminal', async () => {
    pane(provider);
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'add a column' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(sendInput).not.toHaveBeenCalled();
  });
});
