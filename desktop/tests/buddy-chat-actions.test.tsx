// @vitest-environment jsdom
// A new chat that fails to start from the buddy's session menu: the menu has closed by then, so the reason floats over the chat.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('../src/renderer/components/InputBar', () => ({ default: () => <div data-testid="input" /> }));
vi.mock('../src/renderer/components/ChatView', () => ({ default: ({ sessionId }: { sessionId: string }) => <div data-testid="chatview">{sessionId}</div> }));
// The strip is the menu: its action is pressed through a plain button.
vi.mock('../src/renderer/components/SessionStrip', () => ({
  default: (p: any) => <button onClick={() => { void p.onCreateSession('/w', false, 'sonnet'); }}>strip create</button>,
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
