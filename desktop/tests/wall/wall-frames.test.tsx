// @vitest-environment jsdom
// Task 19: the two screens that frame untrusted documents, on a host WITH the wall. Pinned: the frame loads from the wall
// address (no srcdoc), the document handed to main is the very document the screen used to hand to srcdoc, the frame
// is still named and sandboxed as before, and a page's messages are still heard only from that frame.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../../src/renderer/state/artifact-tracker';
import { PageHost } from '../../src/renderer/components/pages/PageHost';
import { HtmlView } from '../../src/renderer/components/artifact-views/HtmlView';
import { HTML_PREVIEW_CSP } from '../../src/renderer/components/artifact-views/html-preview-csp';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current, refreshPages: vi.fn().mockResolvedValue(undefined), setPagePinned: vi.fn(),
}));

const page = { id: 'p:news', name: 'News', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [], html: '<p>news</p>', data: null };
let open: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>, setData: ReturnType<typeof vi.fn>;
let n = 0;
const install = (wall: boolean) => {
  n = 0;
  open = vi.fn(async () => ({ ok: true, token: `tok${++n}`, url: `ycwall://tok${n}/` }));
  close = vi.fn(async () => ({ ok: true }));
  setData = vi.fn(async () => ({ ok: true }));
  (window as any).claude = { capabilities: { wall }, wall: { open, close }, pages: { get: vi.fn(async () => ({ ok: true, page })), setData, list: vi.fn(async () => []) } };
};
afterEach(() => { delete (window as any).claude; });

function Host() {
  return (
    <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:news' }, dispatch: vi.fn() }}>
      <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} />
    </ArtifactProvider>
  );
}

describe('PageHost on a host with the wall', () => {
  beforeEach(() => { snapshot.current.pages = [{ ...page, html: undefined }]; install(true); });
  it('frames the page from its wall address, keeping its name and sandbox, and hands main the finished document', async () => {
    const view = render(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe('ycwall://tok1/');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.getAttribute('name')).toBe('youcoded-page');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(open).toHaveBeenCalledTimes(1);
    const [kind, doc] = open.mock.calls[0];
    expect(kind).toBe('page');
    expect(doc).toContain('<p>news</p>');
    expect(doc).toContain('Content-Security-Policy');          // the page's own policy still rides in the document
    view.unmount();
    expect(close).toHaveBeenCalledWith('tok1');
  });
  it('still hears only its own frame', async () => {
    const view = render(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    const say = (data: Record<string, unknown>, source: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, source: source as Window })); });
    say({ type: 'youcoded:data:set', data: { from: 'elsewhere' } }, window);
    say({ type: 'youcoded:data:set', data: { n: 1 } }, frame.contentWindow);
    await waitFor(() => expect(setData).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(setData).toHaveBeenCalledWith('p:news', { n: 1 }, expect.anything());
    view.unmount();
  });
  it('shows the failure with Try again when the wall cannot open, and draws no frame', async () => {
    open.mockResolvedValue({ ok: false, code: 'WALL_UNAVAILABLE', message: "This page can't be opened safely on this device right now." });
    const view = render(<Host />);
    await waitFor(() => expect(document.body.textContent).toMatch(/can't be opened safely/));
    expect(document.querySelector('iframe')).toBeNull();
    view.unmount();
  });
});

describe('PageHost on a host without the wall (a phone\'s browser, the Android app)', () => {
  it('frames the page in the page exactly as before: srcdoc, no call to main', async () => {
    snapshot.current.pages = [{ ...page, html: undefined }]; install(false);
    const view = render(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).toContain('<p>news</p>');
    expect(frame.hasAttribute('src')).toBe(false);
    expect(open).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('HtmlView', () => {
  const props = { content: '<h1>Hi</h1>', absolutePath: '/tmp/a.html' } as any;
  it('with the wall: from its address, sandbox kept, no in-page policy attribute, main gets the document with its policy meta', async () => {
    install(true);
    const view = render(<HtmlView {...props} />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe('ycwall://tok1/');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.hasAttribute('csp')).toBe(false);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-popups allow-forms');
    expect(frame.getAttribute('title')).toBe('HTML preview');
    expect(open.mock.calls[0][0]).toBe('html-preview');
    expect(open.mock.calls[0][1]).toContain('<h1>Hi</h1>');
    expect(open.mock.calls[0][1]).toContain('Content-Security-Policy');
    view.unmount();
    expect(close).toHaveBeenCalledWith('tok1');
  });
  it('without the wall: srcdoc and the policy attribute, as before', async () => {
    install(false);
    const view = render(<HtmlView {...props} />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).toContain('<h1>Hi</h1>');
    expect(frame.getAttribute('csp')).toBe(HTML_PREVIEW_CSP);
    expect(open).not.toHaveBeenCalled();
    view.unmount();
  });
  it('shows the failure, and no frame, when the wall cannot open', async () => {
    install(true);
    open.mockResolvedValue({ ok: false, code: 'TOO_BIG', message: 'This page is too large to open.' });
    const view = render(<HtmlView {...props} />);
    await waitFor(() => expect(document.body.textContent).toMatch(/too large/));
    expect(document.querySelector('iframe')).toBeNull();
    view.unmount();
  });
});

// Review 3, finding 4: the agreed fallback ("someone else's page never opens where there is no wall") had no test.
describe('PageHost on a host with NO wall', () => {
  const NOTICE = "This page can't be opened safely on this device right now.";
  beforeEach(() => install(false));
  for (const withProgram of [false, true]) {
    it(`a stranger's page ${withProgram ? 'with' : 'without'} a program line does not open and shows the standard notice`, async () => {
      snapshot.current.pages = [{ ...page, html: undefined, foreign: true, connections: withProgram ? [{ id: 'p1', kind: 'program', file: 'run.js', reason: 'x', approved: true }] : [] }];
      const view = render(<Host />);
      await waitFor(() => expect(document.body.textContent).toContain(NOTICE));
      expect(document.querySelector('iframe')).toBeNull();
      expect(open).not.toHaveBeenCalled();
      view.unmount();
    });
  }
  // The Android app can never serve the wall yet, so "Try again" would promise something that cannot happen: the design's
  // sentence for a phone that failed the wall (sharing design, section 8) says where the page does open.
  it('on the Android app a stranger\'s page says it only opens on the computer, with no Try again', async () => {
    (window as any).__PLATFORM__ = 'android';
    try {
      snapshot.current.pages = [{ ...page, html: undefined, foreign: true }];
      const view = render(<Host />);
      await waitFor(() => expect(document.body.textContent).toContain('This page came from someone else. For now it can only be opened on your computer.'));
      expect(document.body.textContent).not.toContain('Try again');
      expect(document.querySelector('iframe')).toBeNull();
      view.unmount();
    } finally { delete (window as any).__PLATFORM__; }
  });
  it('the person\'s own page opens the old way, in the in-page frame', async () => {
    snapshot.current.pages = [{ ...page, html: undefined }];
    const view = render(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.hasAttribute('srcdoc')).toBe(true);
    expect(document.body.textContent).not.toContain(NOTICE);
    view.unmount();
  });
});
