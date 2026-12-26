// @vitest-environment jsdom
// WHY: The first-run explanation belongs on the Pages landing screen, not behind Manage pages.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import { NARROW_VIEWPORT_QUERY } from '../src/renderer/hooks/use-narrow-viewport';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { PagesView } from '../src/renderer/components/pages/PagesView';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const onCreatePage = vi.fn();
const state = { ...initialArtifactState, pageViewOpen: true, pagesViewOpen: false };
function mount(pagesViewOpen = false) {
  return render(
    <ArtifactProvider value={{ state: { ...state, pagesViewOpen }, dispatch: vi.fn() }}>
      <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} />
      <PagesView onMakePage={onCreatePage} onEditPage={() => {}} />
    </ArtifactProvider>,
  );
}

function viewport(narrow: boolean) {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === NARROW_VIEWPORT_QUERY && narrow, media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
}
beforeEach(() => viewport(false));
afterEach(() => vi.unstubAllGlobals());

describe('PageHost navigation', () => {
  function navigation(narrow: boolean) {
    viewport(narrow);
    const pages = ['Home', 'Finance'].map((name) => ({ id: `personal:${name}`, name, description: '', icon: 'page', home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], html: '<p>Demo page</p>', data: null }));
    snapshot.current = { pages, loaded: true, failed: false };
    vi.stubGlobal('claude', { pages: { get: vi.fn(async (id) => ({ ok: true, page: pages.find((p) => p.id === id) })) } });
    const store = createArtifactStore(state);
    render(<ArtifactProvider store={store}><PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} /></ArtifactProvider>);
    const pick = (name: string) => fireEvent.click(document.querySelector(`[data-rail-page="personal:${name}"]`)!);
    return { store, pick };
  }

  // On a phone, list and page are two sliding full-width screens; the hidden list stays mounted but inert,
  // which is what stops it taking taps and focus.
  it('moves between the list and the page on a phone and keeps Back to chat', async () => {
    const { store, pick } = navigation(true);
    const list = () => document.querySelector('.screen-pane--panel') as HTMLElement;
    expect(list().hasAttribute('inert')).toBe(false);
    pick('Home');
    expect(store.getState()).toMatchObject({ pageViewOpen: true, pageFocus: false, openPageId: 'personal:Home' });
    expect(list().hasAttribute('inert')).toBe(true);
    await waitFor(() => expect(document.querySelector('iframe')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Show the page list' }));
    expect(list().hasAttribute('inert')).toBe(false);
    pick('Finance');
    expect(list().hasAttribute('inert')).toBe(true);
    await waitFor(() => expect(document.querySelector('iframe')?.title).toBe('Finance'));
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(store.getState()).toMatchObject({ pageViewOpen: false, pageFocus: false, openPageId: null });
  });

  it('opens a requested public-demo page at full phone width', async () => {
    window.history.replaceState({}, '', '/?mode=workbench&openPage=personal%3AHome');
    try {
      const { store } = navigation(true);
      await waitFor(() => expect(store.getState()).toMatchObject({ pageFocus: true, openPageId: 'personal:Home' }));
      expect(document.querySelector('.screen-pane--panel')).not.toBeInTheDocument();
    } finally { window.history.replaceState({}, '', '/'); }
  });

  // A phone's top bar is one heading: anything in it that is a block of its own starts a new line,
  // which stacked a connected page's name, age, Share and settings into three rows.
  it('keeps the page name, its age, Share and settings in one row on a phone', async () => {
    const { pick } = navigation(true);
    snapshot.current.pages[0].refresh = { at: new Date().toISOString(), failed: false };
    pick('Home');
    await waitFor(() => expect(document.querySelector('[data-page-freshness]')).toBeInTheDocument());
    const heading = document.querySelector('.dialog-header h2') as HTMLElement;
    expect(heading.children).toHaveLength(1);
    // styling-hook: jsdom does no layout, so the flex row class is the only handle on "one row"
    expect(heading.firstElementChild).toHaveClass('flex', 'items-center');
    expect(heading.firstElementChild).toContainElement(screen.getByRole('button', { name: 'Settings for Home' }));
  });

  it('keeps the desktop sidebar beside a selected page', async () => {
    const { store, pick } = navigation(false);
    pick('Home');
    expect(store.getState()).toMatchObject({ pageViewOpen: true, pageFocus: false, openPageId: 'personal:Home' });
    await waitFor(() => expect(document.querySelector('iframe')).toBeInTheDocument());
    expect(document.querySelector('.screen-pane--panel')).toBeInTheDocument();
    pick('Finance');
    expect(store.getState()).toMatchObject({ pageFocus: false, openPageId: 'personal:Finance' });
    expect(document.querySelector('.screen-pane--panel')).toBeInTheDocument();
  });
});

describe('Pages first-run placement', () => {
  it('explains pages on the landing screen and creates from its card', async () => {
    snapshot.current.pages = [];
    onCreatePage.mockClear();
    mount();
    expect(await screen.findByRole('heading', { name: /little apps/i })).toBeInTheDocument();
    expect(screen.queryByText(/no page selected/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no pages yet/i)).not.toBeInTheDocument();
    // The card's one button is "Add a page": it opens the choices, the first of which makes a page.
    expect(screen.queryByRole('button', { name: 'Make a page' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    expect(onCreatePage).not.toHaveBeenCalled();
    expect(screen.getByText('Create a page')).toBeInTheDocument();
    expect(screen.getByText(/marketplace/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Create a page/ }));
    expect(onCreatePage).toHaveBeenCalledOnce();
  });

  it('hides the empty sidebar and offers only Add a page', async () => {
    snapshot.current.pages = [];
    mount();
    await screen.findByRole('heading', { name: /little apps/i });
    expect(document.querySelector('.screen-pane--panel')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add a page' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Manage pages' })).not.toBeInTheDocument();
  });

  it('keeps the selected-page prompt when pages exist', async () => {
    snapshot.current.pages = [{ id: 'personal:test', name: 'Test', description: '', icon: 'sparkles', home: { kind: 'personal' }, updatedAt: new Date().toISOString(), pinned: false }];
    mount();
    expect(await screen.findByText(/no page selected/i)).toBeInTheDocument();
    expect(document.querySelector('.screen-pane--panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage pages' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /little apps/i })).not.toBeInTheDocument();
  });

  it('does not put a second first-run card behind Manage pages', async () => {
    snapshot.current.pages = [];
    mount(true);
    const manager = screen.getByRole('heading', { name: 'Manage pages' }).closest('.fixed')!;
    expect(manager).not.toHaveTextContent(/little apps/i);
    expect(manager).toHaveTextContent('Add a page');
  });
});

describe('a page deleted while it is open', () => {
  it('falls back to "No page selected" once the list no longer has it', async () => {
    // Deleted through chat: the host's list drops it, but the view still held
    // its id and kept the old page in the frame until another was picked.
    snapshot.current.pages = [{ id: 'personal:other', name: 'Other', description: '', icon: 'sparkles', home: { kind: 'personal' }, updatedAt: new Date().toISOString(), pinned: false }];
    const dispatch = vi.fn();
    (window as any).claude = { pages: { get: vi.fn(() => new Promise(() => {})) } };
    render(
      <ArtifactProvider value={{ state: { ...state, openPageId: 'personal:gone', pageFocus: true }, dispatch }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} />
      </ArtifactProvider>,
    );
    expect(dispatch).toHaveBeenCalledWith({ type: 'PAGE_CLOSED' });
    delete (window as any).claude;
  });

  it('leaves an open page alone while the list still has it', () => {
    snapshot.current.pages = [{ id: 'personal:here', name: 'Here', description: '', icon: 'sparkles', home: { kind: 'personal' }, updatedAt: new Date().toISOString(), pinned: false }];
    const dispatch = vi.fn();
    (window as any).claude = { pages: { get: vi.fn(() => new Promise(() => {})) } };
    render(
      <ArtifactProvider value={{ state: { ...state, openPageId: 'personal:here' }, dispatch }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} />
      </ArtifactProvider>,
    );
    expect(dispatch).not.toHaveBeenCalledWith({ type: 'PAGE_CLOSED' });
    delete (window as any).claude;
  });

  it('does not close the page on a list that has not loaded, or failed to', () => {
    snapshot.current = { pages: [], loaded: false, failed: false };
    const dispatch = vi.fn();
    (window as any).claude = { pages: { get: vi.fn(() => new Promise(() => {})) } };
    render(
      <ArtifactProvider value={{ state: { ...state, openPageId: 'personal:here' }, dispatch }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} />
      </ArtifactProvider>,
    );
    expect(dispatch).not.toHaveBeenCalledWith({ type: 'PAGE_CLOSED' });
    snapshot.current = { pages: [], loaded: true, failed: false };
    delete (window as any).claude;
  });
});

describe('an open page fades at the edges where it hides more', () => {
  // The page's kit reports its document's edges (page-kit.ts PAGE_EDGES_MESSAGE); the frame wears the
  // app's one scroll fade there (scroll-mask.css .scroll-mask-frame), as every other scroll area does.
  it('sets the frame\'s fade flags from the page, and ignores the same message from anywhere else', async () => {
    const page = { id: 'personal:long', name: 'Long', description: '', icon: 'page', home: { kind: 'personal' }, updatedAt: '', htmlStamp: 1, connections: [], html: '<p>x</p>', data: null, pinned: false };
    snapshot.current = { pages: [{ ...page, html: undefined }], loaded: true, failed: false };
    (window as any).claude = { pages: { get: vi.fn(async () => ({ ok: true, page })), setData: vi.fn(async () => ({ ok: true })), list: vi.fn(async () => []) } };
    const view = render(
      <ArtifactProvider value={{ state: { ...state, openPageId: 'personal:long' }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={onCreatePage} />
      </ArtifactProvider>,
    );
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    const post = (data: unknown, source: Window | null) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, source })); });
    // The host starts listening once the page's document is ready, so the first report may need a retry.
    await waitFor(() => {
      post({ type: 'youcoded:edges', top: false, bottom: true }, frame.contentWindow);
      expect(frame.dataset).toMatchObject({ fadeTop: 'false', fadeBottom: 'true' });
    });
    post({ type: 'youcoded:edges', top: true, bottom: false }, window);
    expect(frame.dataset).toMatchObject({ fadeTop: 'false', fadeBottom: 'true' });
    post({ type: 'youcoded:edges', top: true, bottom: false }, frame.contentWindow);
    expect(frame.dataset).toMatchObject({ fadeTop: 'true', fadeBottom: 'false' });
    view.unmount();
    delete (window as any).claude;
  });
});

