// @vitest-environment jsdom
/**
 * Line breaks survive a send to the built-in assistant and Antigravity: what is sent and what the bubble
 * holds are the typed lines. Only Claude Code's terminal send flattens them.
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { sendWaitingOffScreen } from '../src/renderer/state/waiting-send';
import { claimFirstMessage, holdFirstMessage } from '../src/renderer/state/past-chat-reader';
import { buildOutgoingMessage } from '../src/renderer/components/outgoing-message';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }

const TYPED = 'Dear Sam,\r\nThe roof leaks again.\n\n\tThanks\n';
const KEPT = 'Dear Sam,\nThe roof leaks again.\n\n\tThanks';

describe('line breaks in a sent message', () => {
  let send: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    send = vi.fn().mockResolvedValue({ status: 'sent' });
    (window as any).claude = {
      native: { supported: true, send },
      session: { sendInput: vi.fn() },
      skills: {
        list: vi.fn().mockResolvedValue([]),
        getFavorites: vi.fn().mockResolvedValue([]),
        getChips: vi.fn().mockResolvedValue([]),
        getCuratedDefaults: vi.fn().mockResolvedValue([]),
      },
    };
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  it.each(['native', 'antigravity'] as const)('the message box sends the typed lines (%s)', async (provider) => {
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-lines" provider={provider} />
        </SkillProvider>
      </ChatProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText('Message your assistant...'), { target: { value: TYPED } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0][1]).toBe(KEPT);
  });

  it('a waiting message sent off screen keeps them, bubble and sent text equal', async () => {
    const dispatch = vi.fn();
    holdFirstMessage('conv-lines', { words: TYPED, paths: [], sendId: 'send-1' });
    claimFirstMessage('conv-lines', 'tab-lines');
    sendWaitingOffScreen({ tabId: 'tab-lines', provider: 'native', session: undefined, dispatch, toast: vi.fn(), giveBack: vi.fn() });
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'USER_PROMPT', content: KEPT })));
    expect(send.mock.calls[0][1]).toBe(KEPT);
  });

  it('Claude Code (and an unknown kind of chat) still gets one line', () => {
    for (const provider of ['claude', undefined] as const) {
      const out = buildOutgoingMessage('a\nb\tc', [], provider)!;
      expect(out.ptyText).toBe('a b c');
      expect(out.content).toBe('a b c');
    }
  });
});
