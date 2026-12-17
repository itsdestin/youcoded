// @vitest-environment jsdom
// The waiting message of a chat that opened while another is on screen. Its plain path is covered in the real App (app-agy-sign-in-retry.test.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendWaitingOffScreen } from '../src/renderer/state/waiting-send';
import { claimFirstMessage, holdFirstMessage, peekFirstMessage, resetHeldMessages } from '../src/renderer/state/past-chat-reader';
import { createSessionChatState } from '../src/renderer/state/chat-types';

const nativeSend = vi.fn(async () => ({ status: 'sent' }));
let online = true;
beforeEach(() => {
  online = true; nativeSend.mockClear();
  (window as any).claude = { native: { send: nativeSend }, session: { sendInput: vi.fn(), canSend: () => online } };
});
afterEach(() => { resetHeldMessages(); delete (window as any).claude; });

const run = (words: string, provider: 'native' | 'antigravity' | 'claude') => {
  holdFirstMessage('c', { words, paths: ['/p/one.png'], sendId: 's-1' }); claimFirstMessage('c', 'tab');
  const giveBack = vi.fn(); const dispatch = vi.fn();
  sendWaitingOffScreen({ tabId: 'tab', provider, session: createSessionChatState(), dispatch, toast: vi.fn(), giveBack });
  return { giveBack, dispatch };
};

describe('a waiting message whose chat is not on screen', () => {
  it('goes out once, with its file', () => {
    run('hello', 'antigravity');
    expect(nativeSend).toHaveBeenCalledOnce();
    expect(JSON.stringify(nativeSend.mock.calls[0])).toContain('one.png');
    expect(peekFirstMessage('tab')).toBeUndefined();
  });
  it.each(['native', 'claude'] as const)('connection down (%s): back in that chat\'s box with its file, its bubble gone, nothing sent', (provider) => {
    online = false;
    const { giveBack, dispatch } = run('hello', provider);
    expect(giveBack).toHaveBeenCalledWith(expect.objectContaining({ words: 'hello', paths: ['/p/one.png'] }));
    expect(dispatch).toHaveBeenCalledWith({ type: 'SEND_DISCARD', sessionId: 'tab', sendId: 's-1' });
    expect(nativeSend).not.toHaveBeenCalled();
  });
  it('a slash command waits for its chat to be opened; one that is Antigravity\'s own is ordinary text', () => {
    run('/clear', 'native');
    expect(nativeSend).not.toHaveBeenCalled();
    expect(peekFirstMessage('tab')?.words).toBe('/clear');
    resetHeldMessages();
    run('/plan this', 'antigravity');
    expect(nativeSend).toHaveBeenCalledOnce();
  });
});
