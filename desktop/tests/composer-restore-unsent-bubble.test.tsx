// @vitest-environment jsdom
// Words the message box takes back take their "Can't tell if this sent" bubble with them: never two copies.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { ChatProvider, useChatStore } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  (window as any).claude = {
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('words taken back into the box', () => {
  it('removes the kept bubble of the same send', async () => {
    let store!: ReturnType<typeof useChatStore>;
    const Grab = () => { store = useChatStore(); return null; };
    render(<ChatProvider><SkillProvider><Grab /><InputBar sessionId="rb" provider="claude" /></SkillProvider></ChatProvider>);
    await act(async () => {
      store.dispatch({ type: 'SESSION_INIT', sessionId: 'rb' });
      store.dispatch({ type: 'UNSENT_RETAINED', sessionId: 'rb', content: 'come back', timestamp: 1, attachments: [], sendId: 'q-1', note: 'unsure', sendTransport: 'queue' });
    });
    await act(async () => { window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail: { sessionId: 'rb', text: 'come back', paths: [], sendId: 'q-1' } })); });
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('come back');
    expect(store.getSession('rb').timeline).toHaveLength(0);
  });
});
