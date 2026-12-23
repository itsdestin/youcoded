// @vitest-environment jsdom
// A new chat that fails to start from the buddy's session menu: the menu has closed by then, so the reason floats over the chat.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('../src/renderer/components/InputBar', () => ({ default: () => <div data-testid="input" /> }));
// `queue` leaves a message waiting behind the running reply, as the real buddy store learns from a snapshot.
let chatDispatch: (action: any) => void;
vi.mock('../src/renderer/components/ChatView', async () => {
  const { useChatDispatch } = await import('../src/renderer/state/chat-context');
  return { default: function ChatViewStandIn({ sessionId }: { sessionId: string }) { chatDispatch = useChatDispatch(); return <div data-testid="chatview">{sessionId}</div>; } };
});
// The strip is the menu: its action is pressed through a plain button.
vi.mock('../src/renderer/components/SessionStrip', () => ({
  default: (p: any) => <><button onClick={() => { void p.onCreateSession('/w', false, 'sonnet'); }}>strip create</button><button onClick={() => p.onCloseSession('s1')}>strip close</button></>,
}));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/hooks/useBlockedSend', () => ({ useBlockedSend: () => ({ showBlockedSend: () => {} }) }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
vi.mock('../src/renderer/state/theme-context', async (orig) => ({ ...(await orig<any>()), ThemeProvider: ({ children }: any) => <>{children}</> }));
vi.mock('../src/renderer/components/AgyNoticeDialog', () => ({ AgyNoticeDialog: () => null }));
import { BuddyChatApp } from '../src/renderer/components/buddy/BuddyChatApp';

let claude: any;
beforeEach(() => {
  claude = {
    detach: {
      getDirectory: vi.fn(async () => ({ windows: [{ sessions: [{ id: 's1', name: 'One' }] }] })),
      onDirectoryUpdated: () => () => {},
    },
    buddy: { getViewedSession: vi.fn(async () => 's1'), setSession: vi.fn(), openMain: vi.fn(), onChatState: () => () => {} },
    session: { create: vi.fn(async () => { throw new Error('That folder is no longer there: /w'); }) },
  };
  // This suite's jsdom ships no localStorage.
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } });
  (window as any).claude = claude;
});
afterEach(cleanup);

const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

describe('buddy chat: a new chat that fails to start', () => {
  it('says why, with Try again', async () => {
    render(<BuddyChatApp />);
    await vi.waitFor(() => expect(screen.getByTestId('chatview')).toBeTruthy());
    await press('strip create');
    expect(screen.getByText('Couldn\'t start the session: That folder is no longer there: /w')).toBeTruthy();
    await press('Try again');
    expect(claude.session.create).toHaveBeenCalledTimes(2);
  });
});

describe('buddy chat: closing a chat with a waiting message', () => {
  it('asks and warns, even with "Don\'t show again" on', async () => {
    claude.session = { destroy: vi.fn(), getMeta: vi.fn(async () => ({ tags: [], note: '', supported: true, flags: {} })) };
    claude.tags = { list: vi.fn(async () => []) };
    claude.on = {};
    localStorage.setItem('youcoded-close-prompt-disabled', '1');
    render(<BuddyChatApp />);
    await vi.waitFor(() => expect(screen.getByTestId('chatview')).toBeTruthy());
    act(() => {
      chatDispatch({ type: 'SESSION_INIT', sessionId: 's1' });
      chatDispatch({ type: 'QUEUED_MESSAGE_ADDED', sessionId: 's1', queueId: 'q1', content: 'and then this', timestamp: 1 });
    });
    await press('strip close');
    expect(claude.session.destroy).not.toHaveBeenCalled();
    expect(screen.getByText('1 waiting message won’t be sent.')).toBeTruthy();
  });
});
