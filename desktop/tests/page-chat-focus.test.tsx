// @vitest-environment jsdom
// Opened by Edit in chat or Fix in chat, the chat beside a page takes the cursor.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import React, { useImperativeHandle } from 'react';
import { render, waitFor, cleanup } from '@testing-library/react';
import { PageChatPane } from '../src/renderer/components/pages/PageChatPane';
import { mayTakeFocus } from '../src/renderer/hooks/use-focus-composer-after-switch';

const focus = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/components/ChatView', () => ({ default: () => null }));
vi.mock('../src/renderer/components/InputBar', () => ({
  default: React.forwardRef((_p: any, ref: any) => { useImperativeHandle(ref, () => ({ focusAfterSwitch: focus })); return null; }),
}));
vi.mock('../src/renderer/hooks/use-side-chat', () => {
  const inputBarRef = { current: null };
  return { useSideChat: () => ({ inputBarRef, getSessionState: () => undefined, onSendBlocked: () => {}, queueActions: {} }) };
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('page chat cursor', () => {
  it('is put in the message box once the chat is ready', async () => {
    const onFocused = vi.fn();
    const pane = (status: 'starting' | 'ready') => (
      <PageChatPane page={{ id: 'a', name: 'A' } as any} sessionId={status === 'ready' ? 's' : null} sessionName="A" status={status} error={null} chats={[]}
        onListChats={() => {}} onOpenChat={() => {}} onNewChat={() => {}} onRetry={() => {}} onHide={() => {}} wantFocus onFocused={onFocused} />
    );
    const view = render(pane('starting'));
    expect(focus).not.toHaveBeenCalled();
    view.rerender(pane('ready'));
    await waitFor(() => expect(focus).toHaveBeenCalledWith(true));
    expect(onFocused).toHaveBeenCalled();
  });
});

describe('what an asked-for chat may take the cursor from', () => {
  it('a button or nothing, never a field or the page being typed in', () => {
    expect(mayTakeFocus(document.body, true)).toBe(true);
    expect(mayTakeFocus(document.createElement('button'), true)).toBe(true);
    expect(mayTakeFocus(document.createElement('button'))).toBe(false);
    for (const tag of ['input', 'textarea', 'iframe']) expect(mayTakeFocus(document.createElement(tag), true)).toBe(false);
  });
});
