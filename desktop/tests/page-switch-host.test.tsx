// @vitest-environment jsdom
// PageHost keeps one instance across pages: a question, or a message waiting for the chat, belongs to the page that raised it.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { readComposerDraft, writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({ usePages: () => snapshot.current, refreshPages: vi.fn().mockResolvedValue(undefined), setPagePinned: vi.fn() }));
vi.mock('../src/renderer/components/pages/PageChatPane', () => ({ PageChatPane: () => null }));
vi.mock('../src/renderer/components/pages/use-page-assistant', () => ({
  usePageAssistant: () => ({ sessionId: 'chat-1', status: 'ready', error: null, chats: [], refreshChats: vi.fn(), open: vi.fn(), startNew: vi.fn(), openChat: vi.fn(), forget: vi.fn() }),
}));

const doc = (id: string) => ({ id, name: id, description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [], html: '<p>x</p>', data: null });
const host = (id: string) => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: id }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
  </ArtifactProvider>
);

beforeEach(() => {
  // Node 26's own `localStorage` shadows jsdom's with nothing, so a draft vanished once the 250 ms save ran.
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  snapshot.current.pages = ['p:one', 'p:two'].map((id) => ({ ...doc(id), html: undefined }));
  (window as any).claude = {
    capabilities: { openExternal: true },
    pages: { get: vi.fn(async (id: string) => ({ ok: true, page: doc(id) })), list: vi.fn(async () => []) },
    pageShare: { updates: async () => [{ pageId: 'p:one', contentId: 'sha256:n', changed: true }], onUpdateChanged: () => () => {}, updateApply: async () => ({ ok: true, chatMessage: 'Bring over what is new.' }), keepChanges: async () => ({ ok: true }), state: async () => ({ ok: true, mode: 'none' }), notes: async () => ({ ok: false }) },
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

async function mount(id: string) {
  const view = render(host(id));
  await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
  await act(async () => {});
  return view;
}

describe('one page view, several pages', () => {
  it('drops a page’s "Open this website?" question when another page is shown', async () => {
    const view = await mount('p:two');
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: { type: 'youcoded:open', url: 'https://example.org/x' }, source: frame.contentWindow })); });
    await screen.findAllByText(/example\.org/);
    await act(async () => { view.rerender(host('p:one')); });
    await waitFor(() => expect(screen.queryAllByText(/example\.org/)).toHaveLength(0));
  });

  it('adds the keep-my-changes message to what was already typed, never over it', async () => {
    writeComposerDraft('composer:chat-1', { text: 'My own unsent words', attachments: ['/w/a.png'] });
    await mount('p:one');
    fireEvent.click(await screen.findByRole('button', { name: 'Review update' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update and keep my changes' }));
    await waitFor(() => expect(readComposerDraft('composer:chat-1')?.text).toContain('Bring over what is new.'));
    flushRecoveryDrafts(); // the delayed save, so what follows reads storage however fast the machine was
    expect(readComposerDraft('composer:chat-1')?.text).toContain('My own unsent words');
    expect(readComposerDraft('composer:chat-1')?.attachments).toEqual(['/w/a.png']);
  });
});
