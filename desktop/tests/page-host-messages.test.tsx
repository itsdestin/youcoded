// @vitest-environment jsdom
// What PageHost does with the messages a page sends it (2026-11-10 review, finding 10: this handler had
// almost no checks of its own). Pinned here: only this page's own frame is heard; a page's saves are
// written once per pause; and a page opens a website by itself only for a site it is allowed AND only
// when the person just pressed something in it (finding 4) — otherwise the app asks.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, fireEvent } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { PAGE_COPY_KEY, prepareHostedDocument } from '../src/renderer/components/pages/page-theme';
import type { PageConnectionStatus } from '../src/shared/pages-types';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const FEED: PageConnectionStatus = { id: 'f', kind: 'public', address: 'hnrss.org', approved: true };
const doc = { id: 'p:news', name: 'News', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [FEED], openSites: [], html: '<p>news</p>', data: null };

let setData: ReturnType<typeof vi.fn>;
let openWebsite: ReturnType<typeof vi.fn>;

function Host() {
  return (
    <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:news' }, dispatch: vi.fn() }}>
      <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} />
    </ArtifactProvider>
  );
}

function pressed(yes: boolean) {
  Object.defineProperty(window.navigator, 'userActivation', { value: { isActive: yes }, configurable: true });
}

beforeEach(() => {
  snapshot.current.pages = [{ ...doc, html: undefined }];
  setData = vi.fn(async () => ({ ok: true }));
  openWebsite = vi.fn(async () => ({ ok: true, pages: snapshot.current.pages }));
  // This screen can open addresses on its own computer (a phone's browser cannot, and always asks).
  (window as any).claude = { capabilities: { openExternal: true }, pages: { get: vi.fn(async () => ({ ok: true, page: doc })), setData, openWebsite, list: vi.fn(async () => []) } };
});
afterEach(() => { delete (window as any).claude; delete (window.navigator as any).userActivation; });

async function mount() {
  const view = render(<Host />);
  await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
  await act(async () => {});
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  const say = (data: Record<string, unknown>, source: unknown = frame.contentWindow) => {
    act(() => { window.dispatchEvent(new MessageEvent('message', { data, source: source as Window })); });
  };
  return { view, frame, say };
}

describe('data that cannot be saved', () => {
  it('Discard draws the saved data again in the open page', async () => {
    setData.mockResolvedValue({ ok: false, message: 'Too big.', final: true });
    const { view, frame, say } = await mount();
    say({ type: 'youcoded:data:set', data: { discardMe: true } });
    const discard = await waitFor(() => view.getByRole('button', { name: 'Discard' }), { timeout: 2000 });
    act(() => { discard.click(); });
    await waitFor(() => {
      const now = document.querySelector('iframe');
      expect(now).toBeTruthy();
      expect(now).not.toBe(frame);
    });
    expect(view.queryByRole('button', { name: 'Discard' })).toBeNull();
    view.unmount();
  });
});

describe('what a page tells the app', () => {
  it('saves what this page\'s frame sends, once per pause, and nothing sent from anywhere else', async () => {
    const { view, say } = await mount();
    say({ type: 'youcoded:data:set', data: { from: 'elsewhere' } }, window);
    say({ type: 'youcoded:data:set', data: { n: 1 } });
    say({ type: 'youcoded:data:set', data: { n: 2 } });
    await waitFor(() => expect(setData).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(setData).toHaveBeenCalledWith('p:news', { n: 2 }, expect.anything());
    view.unmount();
  });

  it('opens an allowed site by itself when the person just pressed something in the page', async () => {
    pressed(true);
    const { view, frame, say } = await mount();
    frame.focus();
    say({ type: 'youcoded:open', url: 'https://hnrss.org/newest' });
    await waitFor(() => expect(openWebsite).toHaveBeenCalledWith('p:news', 'https://hnrss.org/newest', false, true));
    view.unmount();
  });

  it('asks instead when the page opens a site with no press (a timer in the page)', async () => {
    pressed(false);
    const { view, frame, say } = await mount();
    frame.focus();
    say({ type: 'youcoded:open', url: 'https://hnrss.org/newest' });
    await waitFor(() => expect(document.body.textContent).toMatch(/hnrss\.org/));
    expect(openWebsite).not.toHaveBeenCalled();
    view.unmount();
  });

  it('asks when the press was somewhere other than the page', async () => {
    pressed(true);
    const { view, say } = await mount();
    (document.activeElement as HTMLElement | null)?.blur?.();
    say({ type: 'youcoded:open', url: 'https://hnrss.org/newest' });
    await waitFor(() => expect(document.body.textContent).toMatch(/hnrss\.org/));
    expect(openWebsite).not.toHaveBeenCalled();
    view.unmount();
  });
});

// The sandbox drops pop-ups and downloads without a word, so the page reports them and the person is told.
describe('PageHost: a pop-up or download the frame cannot do', () => {
  // jsdom measures nothing: the notice is given a height when the test says so.
  let resize = () => {};
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: () => void) {}
      observe(el: HTMLElement) {
        if (!el.hasAttribute('data-page-blocked')) return;
        resize = () => { Object.defineProperty(el, 'offsetHeight', { value: 60, configurable: true }); this.cb(); };
      }
      unobserve() {}
      disconnect() {}
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('says what was dropped, only for this page’s own frame, and can be dismissed', async () => {
    const { view, say } = await mount();
    const said = () => document.querySelector('[data-page-blocked]')?.textContent ?? '';
    say({ type: 'youcoded:blocked', kind: 'confirm', text: 'Delete this song?' }, window);
    expect(said()).toBe('');
    say({ type: 'youcoded:blocked', kind: 'confirm', text: 'Delete this song?' });
    expect(said()).toContain('“Delete this song?”');
    expect(said()).toContain('“No”');
    say({ type: 'youcoded:blocked', kind: 'download', text: 'songs.csv' });
    expect(said()).toContain('nothing was saved');
    // The page starts below the notice, so its own top buttons stay reachable.
    act(() => resize());
    expect(document.querySelector('iframe')!.style.top).toBe('60px');
    fireEvent.click(document.querySelector('[data-page-blocked] button') as HTMLButtonElement);
    expect(said()).toBe('');
    expect(document.querySelector('iframe')!.style.top).toBe('');
    view.unmount();
  });
});

// Run the page-side script itself.
describe('the page’s own pop-ups and download links', () => {
  it('report themselves and answer as a browser with them switched off would', () => {
    const doc = prepareHostedDocument('<p>x</p>', '', '');
    const script = /<script>([\s\S]*?)<\/script>/.exec(doc)![1];
    const posted: any[] = [];
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const w = frame.contentWindow as any;
    Object.defineProperty(w, 'parent', { value: { postMessage: (m: unknown) => posted.push(m) }, configurable: true });
    w.eval(script);
    expect(w.confirm('Delete?')).toBe(false);
    expect(w.prompt('Song name')).toBeNull();
    w.alert('Saved');
    const loose = w.document.createElement('a');
    loose.href = 'data:text/csv,a'; loose.download = 'songs.csv';
    loose.click();
    w.document.body.innerHTML = '<a href="data:text/plain,a" download="notes.txt">get</a>';
    w.document.querySelector('a').click();
    expect(posted.filter((m) => m.type === 'youcoded:blocked').map((m) => [m.kind, m.text])).toEqual(
      [['confirm', 'Delete?'], ['prompt', 'Song name'], ['alert', 'Saved'], ['download', 'songs.csv'], ['download', 'notes.txt']]);
    frame.remove();
  });
});

describe('copy, script errors and Not now', () => {
  it('copies what the page asks only after a press in it', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    pressed(false);
    const { view, frame, say } = await mount();
    const answers: any[] = [];
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((m: any) => { if (m?.type === 'youcoded:copy:result') answers.push(m.result); });
    frame.focus();
    say({ type: 'youcoded:copy', id: 'w1', text: 'on its own', key: PAGE_COPY_KEY });
    pressed(true);
    frame.focus();
    // Page code posting on its own has no key, even right after the person pressed something in the app.
    say({ type: 'youcoded:copy', id: 'w2', text: 'on its own' });
    say({ type: 'youcoded:copy', id: 'w3', text: 'invoice', key: PAGE_COPY_KEY });
    await waitFor(() => expect(answers).toEqual([{ ok: false }, { ok: false }, { ok: true }]));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('invoice');
    view.unmount();
    delete (window.navigator as any).clipboard;
  });

  it('says a script error over the page and offers to fix it in chat', async () => {
    const { view, say } = await mount();
    say({ type: 'youcoded:blocked', kind: 'error', text: 'Uncaught ReferenceError: draw is not defined' });
    say({ type: 'youcoded:blocked', kind: 'alert', text: 'later' });
    expect(view.getByText(/stopped working: “Uncaught ReferenceError: draw is not defined”/)).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Fix in chat' })).toBeInTheDocument();
    view.unmount();
  });

  it('Not now keeps the page on screen, closed, with a way back', async () => {
    const waiting = { ...doc, connections: [{ ...FEED, approved: false }] };
    snapshot.current.pages = [{ ...waiting, html: undefined }];
    (window as any).claude.pages.get = vi.fn(async () => ({ ok: true, page: waiting }));
    const view = render(<Host />);
    fireEvent.click(await waitFor(() => view.getByRole('button', { name: 'Not now' })));
    expect(view.getByText('Not allowed yet')).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Review and allow' }));
    expect(view.getByRole('button', { name: 'Allow and open' })).toBeInTheDocument();
    view.unmount();
  });
});

describe('entries that cannot be read', () => {
  it('opens the page by itself once something repaired them', async () => {
    const get = vi.fn(async () => ({ ok: false, failure: { kind: 'damaged-data', message: 'could not be read' } }) as any);
    (window as any).claude.pages.get = get;
    const view = render(<Host />);
    await waitFor(() => expect(view.getByText('could not be read')).toBeInTheDocument());
    get.mockImplementation(async () => ({ ok: true, page: doc }));
    // The list changes (the chat rewrote the file); the screen is not asked to Try again.
    snapshot.current.pages = [...snapshot.current.pages];
    view.rerender(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    view.unmount();
  });
});
