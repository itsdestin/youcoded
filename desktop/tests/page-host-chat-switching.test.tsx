// @vitest-environment jsdom
// A page's chat belongs to that page: looking at another page must not start a chat for it, and a chat
// closed while another page was on screen must not come back as a dead one.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
  publishPages: vi.fn(),
}));
vi.mock('../src/renderer/components/pages/PageChatPane', () => ({
  PageChatPane: (p: any) => <div data-chat={`${p.page.id}:${p.sessionId ?? 'none'}`} />,
}));

const doc = (id: string) => ({ id, name: id, description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [], html: '<p>x</p>', data: null });
let create: ReturnType<typeof vi.fn>;
let made = 0;

beforeEach(() => {
  made = 0;
  snapshot.current = { pages: ['a', 'b'].map((id) => ({ ...doc(id), html: undefined })), loaded: true, failed: false };
  create = vi.fn(async (args: any) => ({ id: `chat-${args.pageId}-${++made}` }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  (window as any).claude = {
    capabilities: {},
    session: { create, browse: async () => [] },
    pages: { get: vi.fn(async (id: string) => ({ ok: true, page: doc(id) })), list: vi.fn(async () => []), assistantChats: vi.fn(async () => []) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; });

const host = (pageId: string, sessions: { id: string; name: string }[]) => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: pageId }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} sessions={sessions} />
  </ArtifactProvider>
);
const settle = async () => { await act(async () => {}); await act(async () => {}); };
const openChat = async (view: ReturnType<typeof render>, name: string) => {
  fireEvent.click(await waitFor(() => view.getByRole('button', { name: `Chat about ${name}` })));
  await settle();
};
const chatOnScreen = () => document.querySelector('[data-chat]')?.getAttribute('data-chat') ?? null;

describe('the chat beside a page, when the page on screen changes', () => {
  it('starts nothing for a page whose chat button was not pressed', async () => {
    const view = render(host('a', []));
    await openChat(view, 'a');
    expect(create).toHaveBeenCalledTimes(1);
    view.rerender(host('b', []));
    await waitFor(() => view.getByRole('button', { name: 'Chat about b' }));
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    expect(chatOnScreen()).toBeNull();
    // Back on the first page its chat is still open.
    view.rerender(host('a', []));
    await waitFor(() => expect(chatOnScreen()).toBe('a:chat-a-1'));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not show a chat that was closed while another page was on screen', async () => {
    const view = render(host('a', []));
    await openChat(view, 'a');
    const a = { id: 'chat-a-1', name: 'A' };
    view.rerender(host('a', [a]));
    await settle();
    view.rerender(host('b', [a]));
    await openChat(view, 'b');
    const b = { id: 'chat-b-2', name: 'B' };
    view.rerender(host('b', [a, b]));
    await settle();
    // The first page's chat is closed from its tab.
    view.rerender(host('b', [b]));
    view.rerender(host('a', [b]));
    await settle();
    expect(chatOnScreen()).not.toBe('a:chat-a-1');
  });
});
