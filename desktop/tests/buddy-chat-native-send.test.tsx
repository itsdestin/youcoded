// @vitest-environment jsdom
// The buddy's message box must send to and stop the chat it shows by that chat's own route: a non-Claude chat has
// no terminal and no Claude queue.
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../src/renderer/components/ChatView', () => ({ default: () => <div data-testid="chatview" /> }));
vi.mock('../src/renderer/components/SessionStrip', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/hooks/useBlockedSend', () => ({ useBlockedSend: () => ({ showBlockedSend: () => {} }) }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';

// The feed is mocked away, so the chat the buddy shows is created here.
function Init() {
  const dispatch = useChatDispatch();
  React.useEffect(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); }, [dispatch]);
  return null;
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(cleanup);

describe("the buddy's message box", () => {
  it.each(['native', 'antigravity'])('sends to a %s chat and stops it by that chat\'s own route', async (provider) => {
    const send = vi.fn().mockResolvedValue({ status: 'sent' });
    const interrupt = vi.fn().mockResolvedValue(true);
    const sendInput = vi.fn();
    (window as any).claude = {
      detach: {
        getDirectory: vi.fn(async () => ({ windows: [{ sessions: [{ id: 's1', name: 'One', provider }] }] })),
        onDirectoryUpdated: () => () => {},
      },
      buddy: { getViewedSession: vi.fn(async () => 's1'), setSession: vi.fn() },
      native: { supported: true, send, interrupt },
      session: { sendInput },
      skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
    };
    render(<ChatProvider><SkillProvider><Init /><BuddyChat /></SkillProvider></ChatProvider>);
    const box = await screen.findByPlaceholderText('Message your assistant...');
    await screen.findByTestId('chatview');
    fireEvent.change(box, { target: { value: 'hello' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(send).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Stop generating' })); });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(sendInput).not.toHaveBeenCalled();
  });
});
