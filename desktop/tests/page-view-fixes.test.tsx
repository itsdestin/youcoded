// @vitest-environment jsdom
// The open page's view: its chat, its notices and the ways out of them.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { PageFreshness } from '../src/renderer/components/pages/PageFreshness';
import { NoticeBand } from '../src/renderer/components/NoticeBand';
import { CompactSurfaceContext } from '../src/renderer/state/compact-surface-context';
import { useOpenFilepath } from '../src/renderer/hooks/useOpenFilepath';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
  publishPages: vi.fn(),
}));
vi.mock('../src/renderer/components/pages/PageChatPane', () => ({
  PageChatPane: (p: any) => (
    <div data-chat={p.sessionId ?? 'none'} data-focus={p.wantFocus ? 'yes' : 'no'}>
      <button onClick={() => p.onOpenFile?.()}>open a file</button>
    </div>
  ),
}));
vi.mock('../src/renderer/components/pages/PageSettings', () => ({
  PageSettingsDialog: (p: any) => (p.page ? <div data-settings={p.page.id}>{p.onOpenOnPhone && <button onClick={p.onOpenOnPhone}>phone</button>}</div> : null),
}));

const doc = (id: string, extra: object = {}) => ({ id, name: id, description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [] as any[], openSites: [], html: '<p>x</p>', data: null, ...extra });
let pagesApi: any;
const list = (...docs: any[]) => { snapshot.current = { pages: docs.map((d) => ({ ...d, html: undefined })), loaded: true, failed: false }; };

beforeEach(() => {
  list(doc('a'), doc('b'));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  pagesApi = { get: vi.fn(async (id: string) => ({ ok: true, page: doc(id) })), list: vi.fn(async () => []), assistantChats: vi.fn(async () => []), removeConnection: vi.fn(async () => []), setData: vi.fn() };
  (window as any).claude = { capabilities: {}, session: { create: vi.fn(async () => ({ id: 'chat-a' })), browse: async () => [] }, pages: pagesApi };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; });

const host = (pageId: string | null, props: any = {}) => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: pageId }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} sessions={[{ id: 'chat-a', name: 'A' }]} {...props} />
  </ArtifactProvider>
);
const settle = async () => { await act(async () => {}); await act(async () => {}); };
const frameSays = async (data: object) => {
  const frame = await waitFor(() => { const f = document.querySelector('iframe'); expect(f).not.toBeNull(); return f!; });
  await settle();
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow })); });
};

describe('page settings after a delete', () => {
  it('does not open by itself on the next page', async () => {
    const view = render(host('a'));
    await settle();
    fireEvent.click(view.getByRole('button', { name: 'Settings for a' }));
    expect(document.querySelector('[data-settings]')).not.toBeNull();
    list(doc('b'));
    view.rerender(host(null));
    view.rerender(host('b'));
    await settle();
    expect(document.querySelector('[data-settings]')).toBeNull();
  });
});

describe('Fix in chat on a broken script', () => {
  it('keeps the notice, and asks the chat to take the cursor', async () => {
    const view = render(host('a'));
    await frameSays({ type: 'youcoded:blocked', kind: 'error', text: 'x is not defined' });
    fireEvent.click(view.getByRole('button', { name: 'Fix in chat' }));
    await settle();
    expect(document.querySelector('[data-page-blocked]')).not.toBeNull();
    expect(document.querySelector('[data-chat]')?.getAttribute('data-focus')).toBe('yes');
  });
});

describe('a file opened in the chat beside a page', () => {
  it('goes to that chat', async () => {
    const onShowChat = vi.fn();
    const view = render(host('a', { onShowChat }));
    await settle();
    fireEvent.click(view.getByRole('button', { name: 'Chat about a' }));
    await waitFor(() => expect(document.querySelector('[data-chat="chat-a"]')).not.toBeNull());
    fireEvent.click(view.getByRole('button', { name: 'open a file' }));
    expect(onShowChat).toHaveBeenCalledWith('chat-a');
  });

  // Another window's chat is not in this window's list of chats, and after a page switch not in the page's own either.
  it('goes to that chat when another window holds it', async () => {
    const onShowChat = vi.fn();
    const view = render(host('a', { onShowChat, sessions: [] }));
    await settle();
    fireEvent.click(view.getByRole('button', { name: 'Chat about a' }));
    await waitFor(() => expect(document.querySelector('[data-chat="chat-a"]')).not.toBeNull());
    fireEvent.click(view.getByRole('button', { name: 'open a file' }));
    expect(onShowChat).toHaveBeenCalledWith('chat-a');
  });

  it('is reported by a tap, not by an automatic open', async () => {
    const onOpenFile = vi.fn();
    let open!: ReturnType<typeof useOpenFilepath>;
    const Probe = () => { open = useOpenFilepath('s1'); return null; };
    render(
      <ArtifactProvider value={{ state: initialArtifactState, dispatch: vi.fn() }}>
        <CompactSurfaceContext.Provider value={{ tools: 'slim', onOpenFile }}><Probe /></CompactSurfaceContext.Provider>
      </ArtifactProvider>,
    );
    await act(async () => { await open('/tmp/a.pdf', { drawerOpensImmediately: false }); });
    expect(onOpenFile).not.toHaveBeenCalled();
    await act(async () => { await open('/tmp/a.pdf'); });
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });
});

describe('damaged saved entries', () => {
  it('says Start empty keeps a copy', async () => {
    pagesApi.get = vi.fn(async () => ({ ok: false, failure: { kind: 'damaged-data', message: 'Cannot read the entries.' } }));
    const view = render(host('a'));
    await waitFor(() => expect(view.getByText(/Start empty keeps a/)).toBeInTheDocument());
  });
});

describe('a saved key that was refused', () => {
  const keyed = () => doc('a', { connections: [{ id: 'hub', kind: 'key', service: 'Home hub', approved: true, savedKey: true, keyRefused: true, address: 'https://hub.example' }] });
  it('says so on the open page and offers a new one', async () => {
    list(keyed());
    pagesApi.get = vi.fn(async () => ({ ok: true, page: keyed() }));
    const view = render(host('a'));
    await waitFor(() => expect(view.getByText(/Home hub refused your/)).toBeInTheDocument());
    fireEvent.click(view.getByRole('button', { name: 'Paste a new key' }));
    await settle();
    expect(pagesApi.removeConnection).toHaveBeenCalledWith('a', 'hub');
  });

  it('keeps the address the person typed for a home device', async () => {
    const device = (address: string, approved: boolean) => doc('a', { connections: [{ id: 'hub', kind: 'device', service: 'Home hub', access: 'lookup', needsKey: true, approved, savedKey: approved, ...(approved ? { keyRefused: true } : {}), address }] });
    // Allowed at the typed address; once removed the page is back to its own suggestion.
    let now = device('192.168.1.77:8123', true);
    list(now);
    pagesApi.get = vi.fn(async () => ({ ok: true, page: now }));
    pagesApi.removeConnection = vi.fn(async () => { now = device('192.168.1.50:8123', false); list(now); return []; });
    const view = render(host('a'));
    await waitFor(() => expect(view.getByRole('button', { name: 'Paste a new key' })).toBeInTheDocument());
    fireEvent.click(view.getByRole('button', { name: 'Paste a new key' }));
    await settle();
    view.rerender(host('a'));
    await waitFor(() => expect(view.getByLabelText(/your Home hub is/)).toHaveValue('192.168.1.77:8123'));
    // Allowed again somewhere else, then taken back in settings: the older address is not offered again.
    now = device('192.168.1.90:8123', true);
    delete (now.connections![0] as { keyRefused?: true }).keyRefused;
    list(now);
    view.rerender(host('a'));
    await settle();
    now = device('192.168.1.50:8123', false);
    list(now);
    view.rerender(host('a'));
    await waitFor(() => expect(view.getByLabelText(/your Home hub is/)).toHaveValue('192.168.1.50:8123'));
  });
});

describe('a phone that lost its computer', () => {
  it('says so on the open page', async () => {
    const view = render(host('a', { connection: { conversationStatus: 'reconnecting' } }));
    await settle();
    expect(view.getByText('Reconnecting to your computer…')).toBeInTheDocument();
  });
});

describe('getting a page onto a phone', () => {
  it('is offered from Page settings', async () => {
    const onOpen = vi.fn();
    window.addEventListener('youcoded:open-remote-access', onOpen);
    const view = render(host('a'));
    await settle();
    fireEvent.click(view.getByRole('button', { name: 'Settings for a' }));
    fireEvent.click(view.getByRole('button', { name: 'phone' }));
    expect(onOpen).toHaveBeenCalled();
    window.removeEventListener('youcoded:open-remote-access', onOpen);
  });
});

describe('a page that shows a folder', () => {
  it('has a refresh button', () => {
    const onRefresh = vi.fn();
    const page = doc('a', { connections: [{ id: 'f', kind: 'files', level: 'folder', approved: true }] });
    const view = render(<PageFreshness page={page as any} onRefresh={onRefresh} />);
    fireEvent.click(view.getByRole('button', { name: 'Update a now' }));
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe('a notice in a narrow pane', () => {
  it('puts its buttons under the words by its own width', async () => {
    let fire!: (width: number) => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: any) { fire = (width) => cb([{ contentRect: { width } }]); }
      observe() {} disconnect() {}
    });
    const view = render(<NoticeBand tone="warn" text="Claude Code is waiting on something" onDismiss={() => {}} />);
    act(() => fire(300));
    // styling-hook: jsdom has no layout; the only handle on the button moving to its own row
    expect(view.getByRole('button', { name: 'Dismiss' }).className).toContain('flex-1');
    act(() => fire(900));
    // styling-hook: jsdom has no layout; the only handle on the button moving to its own row
    expect(view.getByRole('button', { name: 'Dismiss' }).className).not.toContain('flex-1');
  });
});
