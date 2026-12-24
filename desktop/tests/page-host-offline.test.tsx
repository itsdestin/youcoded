// @vitest-environment jsdom
// A phone whose computer cannot be reached: the Pages screen says so, and the "not saved" box stays out of the
// way of the page's own top controls.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { queuePageSave, discardPageSave } from '../src/renderer/components/pages/page-saves';
import { setConnectionMode } from '../src/renderer/platform';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const CANT = /Can't reach your computer\. It may be asleep or off\./;
const doc = { id: 'p:cards', name: 'Cards', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [], html: '<p>cards</p>', data: null };
let link: (s: { phase: string; slow?: boolean }) => void;
let get: ReturnType<typeof vi.fn>;

const host = () => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:cards' }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} />
  </ArtifactProvider>
);

beforeEach(() => {
  vi.useFakeTimers();
  setConnectionMode('remote');
  snapshot.current.pages = [{ ...doc, html: undefined }];
  get = vi.fn(async () => ({ ok: true, page: doc }));
  (window as any).claude = {
    capabilities: {},
    pages: { get, list: vi.fn(async () => []), setData: vi.fn(async () => { throw new Error('down'); }) },
    on: { remoteConversationStatus: (cb: typeof link) => { link = cb; return () => {}; } },
  };
});
afterEach(async () => {
  cleanup();
  await discardPageSave('p:cards');
  setConnectionMode('local');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).claude;
});
// Moves the fake clock; nothing here sleeps.
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('opening a page while the computer cannot be reached', () => {
  it('says so after a while, and opens the page by itself once it is back', async () => {
    // As the real link does: a request that cannot be sent gives up after 30 seconds.
    get.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error('no answer')), 30_000)));
    render(host());
    act(() => link({ phase: 'reconnecting' }));
    await advance(5_000);
    expect(screen.queryByText(CANT)).toBeNull();
    await advance(16_000);
    expect(screen.getByText(CANT)).toBeInTheDocument();
    expect(screen.queryByText(/Opening/)).toBeNull();
    await advance(10_000);
    expect(screen.getByText(CANT)).toBeInTheDocument();

    get.mockImplementation(async () => ({ ok: true, page: doc }));
    act(() => link({ phase: 'complete' }));
    await advance(0);
    expect(screen.queryByText(CANT)).toBeNull();
    expect(document.querySelector('iframe')).toBeTruthy();
  });
});

describe('Try again while the computer is still away', () => {
  it('shows the page opening for a moment, then the notice again', async () => {
    get.mockImplementation(() => new Promise(() => {}));
    render(host());
    act(() => link({ phase: 'reconnecting' }));
    await advance(21_000);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(0);
    expect(screen.queryByText(CANT)).toBeNull();
    expect(screen.getByText(/Opening Cards/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(2);
    await advance(2_000);
    expect(screen.getByText(CANT)).toBeInTheDocument();
  });

  it('does the same when the try fails at once', async () => {
    get.mockImplementation(() => Promise.reject(new Error('down')));
    render(host());
    act(() => link({ phase: 'reconnecting' }));
    await advance(21_000);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(100);
    expect(screen.getByText(/Opening Cards/)).toBeInTheDocument();
    await advance(2_000);
    expect(screen.getByText(CANT)).toBeInTheDocument();
  });
});

describe('the "not saved" box on an open page', () => {
  it('names the computer as the reason, and takes its room from the bottom so the page does not move down', async () => {
    let resize = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: () => void) {}
      observe(el: HTMLElement) {
        if (!el.hasAttribute('data-page-unsaved')) return;
        resize = () => { Object.defineProperty(el, 'offsetHeight', { value: 90, configurable: true }); this.cb(); };
      }
      unobserve() {}
      disconnect() {}
    });
    render(host());
    await advance(0);
    act(() => link({ phase: 'reconnecting' }));
    act(() => queuePageSave('p:cards', 'Cards', { n: 1 }, '{"n":1}'));
    await advance(15_000);
    // A short hiccup is not yet "the computer may be off".
    expect(screen.getByText(/not saved/).textContent).not.toMatch(CANT);
    await advance(60_000);
    expect(screen.getByText(/not saved/).textContent).toMatch(CANT);
    act(() => resize());
    const frame = document.querySelector('iframe')!;
    expect(frame.style.top).toBe('');
    expect(frame.style.height).toBe('calc(100% - 90px)');
    expect((document.querySelector('[data-page-unsaved]') as HTMLElement).style.bottom).toBe('0px');
  });
});
