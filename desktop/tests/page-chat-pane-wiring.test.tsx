// @vitest-environment jsdom
// The chat beside a page is the same message box and messages as a full chat, so it must be told which engine
// it talks to and see the same waiting cards. Without that, every chat there was typed into as if it were Claude Code.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const seen = vi.hoisted(() => ({ input: null as any, chat: null as any, surfaces: [] as any[] }));
vi.mock('../src/renderer/components/InputBar', async () => {
  const React = await import('react');
  return { default: React.forwardRef((props: any, _ref: any) => { seen.input = props; return null; }) };
});
vi.mock('../src/renderer/components/ChatView', async () => {
  const { useCompactSurface } = await import('../src/renderer/state/compact-surface-context');
  return { default: function ChatViewStub(props: any) { seen.chat = props; seen.surfaces.push(useCompactSurface()); return null; } };
});

import { PageChatPane } from '../src/renderer/components/pages/PageChatPane';
import { ChatProvider } from '../src/renderer/state/chat-context';

const page = { id: 'p:board', name: 'Work board' } as any;
const noop = () => {};

function show(chat: any) {
  render(
    <ChatProvider>
      <PageChatPane page={page} sessionId="s1" chat={chat} sessionName="n" status="ready" error={null} chats={[]}
        onListChats={noop} onOpenChat={noop} onNewChat={noop} onRetry={noop} onHide={noop} />
    </ChatProvider>,
  );
}

beforeEach(() => {
  seen.input = seen.chat = null;
  seen.surfaces = [];
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
  (window as any).claude = {};
});
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('the chat beside a page', () => {
  it('tells the message box and the messages which engine the chat runs on', () => {
    show({ provider: 'native', cwd: '/home/me/Lab' });
    expect(seen.input).toMatchObject({ sessionId: 's1', provider: 'native', folder: '/home/me/Lab', sendBlocked: false });
    expect(seen.chat).toMatchObject({ provider: 'native', cwd: '/home/me/Lab' });
  });

  it('holds sending while nothing says which engine it is', () => {
    show(undefined);
    expect(seen.input.sendBlocked).toBe(true);
  });

  it('meets the same waiting-card check and queued-message buttons as a full chat', () => {
    show({ provider: 'claude', cwd: '/x' });
    expect(seen.input.getSessionState).toBeTypeOf('function');
    expect(seen.input.onSendBlocked).toBeTypeOf('function');
    expect(seen.input.onToast).toBeTypeOf('function');
    expect(seen.chat.onCancelQueued).toBeTypeOf('function');
    expect(seen.chat.onEditQueued).toBeTypeOf('function');
    expect(seen.chat.onSendQueuedNow).toBeTypeOf('function');
  });

  it('keeps the small chat\u2019s settings the same object while the page redraws, and calls the newest opener', () => {
    const first = vi.fn();
    const second = vi.fn();
    const pane = (onOpenFile: () => void) => (
      <ChatProvider>
        <PageChatPane page={page} sessionId="s1" chat={{ provider: 'native', cwd: '/x' } as any} sessionName="n" status="ready" error={null} chats={[]}
          onListChats={noop} onOpenChat={noop} onNewChat={noop} onRetry={noop} onHide={noop} onOpenFile={onOpenFile} />
      </ChatProvider>
    );
    const view = render(pane(() => first()));
    view.rerender(pane(() => second()));
    expect(new Set(seen.surfaces).size).toBe(1);
    seen.surfaces[0].onOpenFile();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
