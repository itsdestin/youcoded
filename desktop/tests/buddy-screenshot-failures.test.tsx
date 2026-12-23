// @vitest-environment jsdom
/** The buddy's Screenshot button: a failed capture is said, and a picture taken with no chat open is not thrown away. */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

vi.mock('../src/renderer/components/ChatView', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/components/SessionStrip', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/components/buddy/BuddyWelcome', () => ({ BuddyWelcome: () => <div /> }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let attach: (filePath: string | null) => void;
let sessions: unknown[];
let directoryChanged: () => void;

beforeEach(() => {
  sessions = [];
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (window as any).claude = {
    detach: { getDirectory: async () => ({ windows: [{ sessions }] }), onDirectoryUpdated: (cb: () => void) => { directoryChanged = cb; return () => {}; } },
    buddy: { getViewedSession: async () => null, setSession: vi.fn(), onAttachFile: (cb: typeof attach) => { attach = cb; return () => {}; } },
    native: { supported: true },
    session: {},
    skills: { list: async () => [], getFavorites: async () => [], getChips: async () => [], getCuratedDefaults: async () => [] },
  };
});
afterEach(cleanup);

const mount = async () => { render(<ChatProvider><SkillProvider><BuddyChat /></SkillProvider></ChatProvider>); await act(async () => {}); };

describe('the buddy screenshot button', () => {
  it('says so when the screen could not be captured', async () => {
    const notices: string[] = [];
    const onNotice = (e: Event) => notices.push((e as CustomEvent).detail.message);
    window.addEventListener(APP_NOTICE_EVENT, onNotice);
    await mount();
    act(() => { attach(null); });
    window.removeEventListener(APP_NOTICE_EVENT, onNotice);
    expect(notices).toEqual(["Couldn't take the screenshot."]);
  });

  it('keeps a picture taken with no chat open for the next message box', async () => {
    await mount();
    await act(async () => { attach('/tmp/youcoded-buddy-capture-2.png'); });
    sessions = [{ id: 's1', name: 'One', provider: 'native' }];
    await act(async () => { directoryChanged(); });
    expect(await screen.findByRole('button', { name: 'Remove youcoded-buddy-capture-2.png' })).toBeTruthy();
  });
});
