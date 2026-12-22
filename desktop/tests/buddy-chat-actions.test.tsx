// @vitest-environment jsdom
// The buddy chat's session menu: Resume, closing a chat and a failed new chat behave as they do in the main window.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('../src/renderer/components/InputBar', () => ({ default: () => <div data-testid="input" /> }));
vi.mock('../src/renderer/components/ChatView', () => ({ default: ({ sessionId }: { sessionId: string }) => <div data-testid="chatview">{sessionId}</div> }));
// The strip is the menu: its three actions are pressed through plain buttons.
vi.mock('../src/renderer/components/SessionStrip', () => ({
  default: (p: any) => (
    <div>
      <button onClick={() => p.onOpenResumeBrowser()}>strip resume</button>
      <button onClick={() => p.onCloseSession('s1', 'One')}>strip close</button>
      <button onClick={() => { void p.onCreateSession('/w', false, 'sonnet'); }}>strip create</button>
    </div>
  ),
}));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/hooks/useBlockedSend', () => ({ useBlockedSend: () => ({ showBlockedSend: () => {} }) }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
vi.mock('../src/renderer/state/theme-context', async (orig) => ({ ...(await orig<any>()), ThemeProvider: ({ children }: any) => <>{children}</> }));
vi.mock('../src/renderer/components/AgyNoticeDialog', () => ({ AgyNoticeDialog: () => null }));
vi.mock('../src/renderer/components/CloseChatPrompt', () => ({
  CloseChatPrompt: ({ chatId, name, onDismiss, onClose }: any) => (chatId ? (
    <div>close {name}?<button onClick={() => { onClose(chatId); onDismiss(); }}>yes close</button><button onClick={onDismiss}>keep</button></div>
  ) : null),
}));
vi.mock('../src/renderer/components/buddy/BuddyResumeList', () => ({
  BuddyResumeList: ({ onResumed, onCancel }: { onResumed: (id: string) => void; onCancel: () => void }) => (
    <div>past chats<button onClick={() => onResumed('s2')}>pick past</button><button onClick={onCancel}>back</button></div>
  ),
}));
import { BuddyChatApp } from '../src/renderer/components/buddy/BuddyChatApp';
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

let claude: any;
beforeEach(() => {
  claude = {
    detach: {
      getDirectory: vi.fn(async () => ({ windows: [{ sessions: [{ id: 's1', name: 'One' }, { id: 's2', name: 'Two' }] }] })),
      onDirectoryUpdated: () => () => {},
    },
    buddy: { getViewedSession: vi.fn(async () => 's1'), setSession: vi.fn(), openMain: vi.fn() },
    session: { destroy: vi.fn(async () => true) },
  };
  // This suite's jsdom ships no localStorage.
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } });
  (window as any).claude = claude;
});
afterEach(cleanup);

async function mount() {
  render(<EscCloseProvider><ChatProvider><BuddyChat /></ChatProvider></EscCloseProvider>);
  await vi.waitFor(() => expect(screen.getByTestId('chatview').textContent).toBe('s1'));
}
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

describe('buddy chat: Resume', () => {
  it('lists past chats in the buddy window and shows the one picked, without raising the main window', async () => {
    await mount();
    await press('strip resume');
    expect(screen.getByText('past chats')).toBeTruthy();
    expect(claude.buddy.openMain).not.toHaveBeenCalled();
    await press('pick past');
    expect(screen.queryByText('past chats')).toBeNull();
    expect(screen.getByTestId('chatview').textContent).toBe('s2');
  });
});

describe('buddy chat: closing a chat', () => {
  it('asks first, like the main window, and Don\'t show again closes at once', async () => {
    await mount();
    await press('strip close');
    expect(claude.session.destroy).not.toHaveBeenCalled();
    await press('keep');
    expect(claude.session.destroy).not.toHaveBeenCalled();
    await press('strip close');
    await press('yes close');
    expect(claude.session.destroy).toHaveBeenCalledWith('s1');
    localStorage.setItem('youcoded-close-prompt-disabled', '1');
    await press('strip close');
    expect(claude.session.destroy).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('close One?')).toBeNull();
  });
});

describe('buddy chat: a new chat that fails to start', () => {
  it('says why, with Try again', async () => {
    claude.session.create = vi.fn(async () => { throw new Error('That folder is no longer there: /w'); });
    claude.buddy.onChatState = () => () => {};
    render(<BuddyChatApp />);
    await vi.waitFor(() => expect(screen.getByTestId('chatview')).toBeTruthy());
    await press('strip create');
    expect(screen.getByText('Couldn\'t start the session: That folder is no longer there: /w')).toBeTruthy();
    await press('Try again');
    expect(claude.session.create).toHaveBeenCalledTimes(2);
  });
});
