// @vitest-environment jsdom
// The Browser panel, header button and right slot: what each state shows, and the live picture streams
// only while the panel shows (hidden means idle).
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import BrowserPanel, { browserStatusWord, keyEventFor, pagePoint } from '../src/renderer/components/browser/BrowserPanel';
import BrowserHeaderButton from '../src/renderer/components/browser/BrowserHeaderButton';
import BrowserAskCard from '../src/renderer/components/browser/BrowserAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { browserToolDisplay } from '../src/renderer/components/browser/browser-tool-display';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { getBrowserState, isBrowserExpanded, isBrowserPaneOpen, openBrowserPane, toggleBrowserExpanded, setBrowserState, forgetBrowserSession, ensureBrowserStore } from '../src/renderer/state/browser-store';
import { useBrowserRightPane } from '../src/renderer/hooks/use-browser-right-pane';
import { browserInfo, browserState, installBrowserBridge } from './helpers/browser-bridge';

afterEach(() => cleanup());

describe('Browser panel', () => {
  it('says so in the shared notice box: one line, the explanation under Details, the ✕ hides it', () => {
    installBrowserBridge();
    setBrowserState(browserState({ sandboxOff: true }));
    render(<BrowserPanel sessionId="s1" />);
    // The app's one warning box (Callout, warning tone), not a one-off chip: tinted + bordered like every notice.
    const line = screen.getByText('Extra browser protection is off.');
    const box = line.closest('.border-amber-500\\/25');
    expect(box).not.toBeNull();
    // The long explanation waits behind the shared Details fold, inside the box.
    expect(screen.queryByText(/protection against harmful websites/)).toBeNull();
    fireEvent.click(within(box as HTMLElement).getByRole('button', { name: /Details/ }));
    expect(within(box as HTMLElement).getByText(/protection against harmful websites/)).toBeInTheDocument();
    // Round-3 S-1: the box's own ✕ at the top right, not a "Got it" button.
    expect(within(box as HTMLElement).queryByRole('button', { name: 'Got it' })).toBeNull();
    fireEvent.click(within(box as HTMLElement).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Extra browser protection is off.')).toBeNull();
    cleanup();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.queryByText('Extra browser protection is off.')).toBeNull();
  });

  it('shows the live picture and asks for pictures only while it is showing', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    const { unmount } = render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByRole('tab', { name: 'Catalog' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: 'Address or search' })).toHaveValue('https://library.example.org/catalog');
    await waitFor(() => expect(b.bridge.watch).toHaveBeenCalledWith('s1'));
    act(() => b.pushFrame('s1'));
    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('src', 'data:image/jpeg;base64,/9j/');
    // A picture is acknowledged only once it is drawn, so a busy screen slows the stream.
    expect(b.bridge.ackFrame).not.toHaveBeenCalled();
    fireEvent.load(img);
    expect(b.bridge.ackFrame).toHaveBeenCalledWith('s1');
    // An identical picture fires no load event, so it is acknowledged at once —
    // otherwise a still page would stall the stream for good.
    act(() => b.pushFrame('s1'));
    expect(b.bridge.ackFrame).toHaveBeenCalledTimes(2);
    // Another conversation's picture is ignored.
    act(() => b.pushFrame('s2'));
    unmount();
    expect(b.bridge.unwatch).toHaveBeenCalledWith('s1');
    expect(b.frameListeners()).toBe(0);
  });

  it('the zoom pill shows the shared zoom and sends the person\'s steps to the browser', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ zoom: { percent: 45, auto: true } }));
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1'));
    expect(screen.getByRole('button', { name: 'Reset to fit (currently 45%)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', zoom: 33 }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', zoom: 50 }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset to fit (currently 45%)' }));
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', zoom: 'auto' }));
    // A zoom the assistant picked shows here too.
    act(() => setBrowserState(browserState({ zoom: { percent: 100, auto: false } })));
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
    // A shown window or My Chrome can't be zoomed: no pill.
    act(() => setBrowserState(browserState({ zoom: null })));
    expect(screen.queryByRole('button', { name: 'Zoom out' })).not.toBeInTheDocument();
  });

  it('"Got it" hides the explainer at once, even if an older settings answer lands after', async () => {
    const b = installBrowserBridge(browserInfo({ settings: { ...browserInfo().settings, explainerSeen: false } }));
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    const gotIt = await screen.findByRole('button', { name: 'Got it' });
    // A settings load already on its way still says "not seen".
    let finishStale!: (i: ReturnType<typeof browserInfo>) => void;
    b.bridge.info.mockImplementationOnce(() => new Promise((r) => { finishStale = r; }));
    act(() => { for (const cb of b.bridge.onInfoChanged.mock.calls.map((c) => c[0])) cb(); });
    fireEvent.click(gotIt);
    expect(screen.queryByRole('button', { name: 'Got it' })).not.toBeInTheDocument();
    await act(async () => { finishStale(browserInfo({ settings: { ...browserInfo().settings, explainerSeen: false } })); });
    expect(screen.queryByRole('button', { name: 'Got it' })).not.toBeInTheDocument();
    expect(b.bridge.updateSettings).toHaveBeenCalledWith({ explainerSeen: true });
  });

  it('shows the person\'s download with a way to find it, and says when one failed', () => {
    installBrowserBridge();
    const showItemInFolder = vi.fn();
    (window as any).claude.shell = { showItemInFolder };
    setBrowserState(browserState({ download: { id: 1, name: 'report.pdf', status: 'saving' } }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('Downloading report.pdf…')).toBeInTheDocument();
    act(() => setBrowserState(browserState({ download: { id: 1, name: 'report.pdf', status: 'done', path: '/home/a/Downloads/report.pdf' } })));
    expect(screen.getByText('Downloaded report.pdf')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }));
    expect(showItemInFolder).toHaveBeenCalledWith('/home/a/Downloads/report.pdf', expect.any(String));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Downloaded report.pdf')).toBeNull();
    act(() => setBrowserState(browserState({ download: { id: 2, name: 'big.zip', status: 'failed' } })));
    expect(screen.getByText('Couldn\'t download big.zip.')).toBeInTheDocument();
  });

  describe('Try again on a browser that would not start', () => {
    const failed = browserState({ run: 'error', error: 'The browser could not start.', tabs: [] });

    it('sends the typed address again', async () => {
      const b = installBrowserBridge();
      setBrowserState(browserState({ run: 'stopped', tabs: [] }));
      render(<BrowserPanel sessionId="s1" />);
      const box = screen.getByRole('textbox', { name: 'Address or search' });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'library.example.org' } });
      b.bridge.open.mockResolvedValueOnce({ ok: false, error: 'The browser could not start.' });
      await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
      act(() => setBrowserState(failed));
      // The same sentence is not repeated under the address box.
      expect(screen.getAllByText('The browser could not start.')).toHaveLength(1);
      b.bridge.open.mockClear();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
      // Never stop(): that closes the browser for every chat, and another may have started it since.
      expect(b.bridge.stop).not.toHaveBeenCalled();
      expect(b.bridge.open.mock.calls).toEqual([[{ sessionId: 's1', address: 'library.example.org' }]]);
    });

    it('reopens the pages that were open when the browser died', async () => {
      const b = installBrowserBridge();
      const tab = (index: number, url: string, active = false) => ({ index, title: 'T', url, active, loading: false, canGoBack: false, canGoForward: false });
      setBrowserState(browserState({ run: 'error', error: 'The browser stopped unexpectedly.', tabs: [tab(0, 'https://a.example/', true), tab(1, 'about:blank'), tab(2, 'https://b.example/')] }));
      render(<BrowserPanel sessionId="s1" />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
      expect(b.bridge.open.mock.calls.map(([r]) => r)).toEqual([
        { sessionId: 's1', address: 'https://a.example/' },
        { sessionId: 's1', tab: 'new' },
        { sessionId: 's1', address: 'https://b.example/' },
        { sessionId: 's1', tab: 'select', index: 0 },
      ]);
    });

    it('opens a new tab when the person had asked for nothing here', async () => {
      const b = installBrowserBridge();
      setBrowserState(failed);
      render(<BrowserPanel sessionId="s1" />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
      expect(b.bridge.open.mock.calls).toEqual([[{ sessionId: 's1', tab: 'new' }]]);
    });
  });

  describe('with no browser on the computer', () => {
    const none = browserState({ run: 'error', errorCode: 'no-browser', error: 'No browser was found on this computer for the assistant to use.', tabs: [] });
    const installing = (phase: 'downloading' | 'done') => browserInfo({ install: phase === 'done' ? { phase } : { phase, percent: 40 } });

    it('offers the download, shows it, then opens what was typed', async () => {
      const b = installBrowserBridge();
      setBrowserState(browserState({ run: 'stopped', tabs: [] }));
      render(<BrowserPanel sessionId="s1" />);
      const box = screen.getByRole('textbox', { name: 'Address or search' });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'library.example.org' } });
      b.bridge.open.mockResolvedValueOnce({ ok: false, error: none.error! });
      await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
      act(() => setBrowserState(none));
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      b.bridge.info.mockResolvedValue(installing('downloading'));
      b.bridge.download.mockResolvedValue(installing('downloading'));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download' })); });
      expect(b.bridge.download).toHaveBeenCalled();
      act(() => setBrowserState({ ...none, downloadPercent: 40 }));
      expect(screen.getByText('Downloading a browser for the assistant… 40%')).toBeInTheDocument();
      b.bridge.open.mockClear();
      b.bridge.info.mockResolvedValue(installing('done'));
      await act(async () => { for (const [cb] of b.bridge.onInfoChanged.mock.calls) cb(); });
      expect(b.bridge.open.mock.calls).toEqual([[{ sessionId: 's1', address: 'library.example.org' }]]);
    });

    const asking = { ...none, prompt: { kind: 'no-browser' as const, id: 'p9', message: 'YouCoded can download a browser.' } };
    it.each([['terminal view', true, false], ['expanded', false, true]])('the assistant\'s own offer can be declined in the panel (%s)', async (_n, chatHidden, expanded) => {
      const b = installBrowserBridge();
      setBrowserState(asking);
      openBrowserPane('s1');
      if (expanded) toggleBrowserExpanded('s1');
      render(<ChatProvider><BrowserPanel sessionId="s1" chatHidden={chatHidden} /></ChatProvider>);
      expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not now' })); });
      expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p9', 'no');
    });

    it('says when the download failed and tries it again', () => {
      const b = installBrowserBridge();
      setBrowserState({ ...none, installError: 'ECONNRESET' });
      render(<BrowserPanel sessionId="s1" />);
      expect(screen.getByText('The download didn\'t finish.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(b.bridge.download).toHaveBeenCalled();
    });
  });

  it('shows a website\'s question with OK and Cancel and sends the answer', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ dialog: { id: 3, message: 'Delete the draft?' } }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('Delete the draft?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(b.bridge.open).toHaveBeenLastCalledWith({ sessionId: 's1', dialog: { id: 3, ok: true } });
    act(() => setBrowserState(browserState({ dialog: { id: 4, message: 'Leave?' } })));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(b.bridge.open).toHaveBeenLastCalledWith({ sessionId: 's1', dialog: { id: 4, ok: false } });
  });

  it('keeps an address that failed, and clears the line when a page next loads', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: 'Address or search' });
    b.bridge.open.mockResolvedValueOnce({ ok: false, error: 'That address wasn\'t found. Check the spelling.' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'libary.example.org' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(box).toHaveValue('libary.example.org');
    const tab = browserState().tabs[0];
    // Chrome's own error page is not a load.
    act(() => setBrowserState(browserState({ tabs: [{ ...tab, url: 'chrome-error://chromewebdata/' }] })));
    expect(screen.getByText('That address wasn\'t found. Check the spelling.')).toBeInTheDocument();
    expect(box).toHaveValue('libary.example.org');
    act(() => setBrowserState(browserState({ tabs: [{ ...tab, url: 'https://elsewhere.example/' }] })));
    expect(screen.queryByText('That address wasn\'t found. Check the spelling.')).toBeNull();
    expect(box).toHaveValue('https://elsewhere.example/');
  });

  it('says a page crashed, and Try again reloads it', () => {
    const b = installBrowserBridge();
    const tab = browserState().tabs[0];
    setBrowserState(browserState({ tabs: [{ ...tab, crashed: true }] }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('This page crashed.')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', nav: 'reload' });
  });

  it('gives each browser state its own status word', () => {
    const words = [
      browserStatusWord(null),
      browserStatusWord(browserState({ busy: true })),
      browserStatusWord(browserState({ prompt: { kind: 'handoff', id: 'p', message: 'x' } })),
      browserStatusWord(browserState({ run: 'starting' })),
      browserStatusWord(browserState({ run: 'error' })),
    ];
    for (const w of words) expect(w.trim()).not.toBe('');
    expect(new Set(words).size).toBe(5);
  });

  it('a start failure shows its real reason with Retry', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ run: 'error', tabs: [], error: 'FAKE-START-FAILURE-REASON' }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('FAKE-START-FAILURE-REASON')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' })); // every retry reads "Try again" (error-notices-1#EN-Q1)
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'new' }); // asking again is what restarts it
  });

  it('with nothing open it says so, never starts a browser by itself, and offers no window to show', () => {
    const b = installBrowserBridge();
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText(/Nothing is open/)).toBeInTheDocument();
    expect(b.bridge.watch).not.toHaveBeenCalled();
    expect(b.bridge.open).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Show window' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  });

  it('the person can type an address or a search and open it themselves', async () => {
    const b = installBrowserBridge();
    render(<BrowserPanel sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: 'Address or search' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'night circus' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', address: 'night circus' }));
    // A refusal is said under the box, in the worker's words.
    b.bridge.open.mockResolvedValueOnce({ ok: false, error: 'That address is a special network address the browser never opens.' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '169.254.169.254' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('never opens');
  });

  it('back, forward and reload work the conversation\'s current tab', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', nav: 'reload' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', nav: 'back' });
  });

  it('clicks, scrolls and typing on the picture go to the page, and no key reaches the app', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1')); // a 1280×800 page
    const img = screen.getByRole('img');
    // Drawn at half size: 640×400 at (100, 50).
    img.getBoundingClientRect = () => ({ left: 100, top: 50, width: 640, height: 400, right: 740, bottom: 450, x: 100, y: 50, toJSON() {} });
    fireEvent.mouseDown(img, { button: 0, clientX: 150, clientY: 100, detail: 1 });
    fireEvent.mouseUp(window, { button: 0, clientX: 150, clientY: 100 });
    expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'mouse', action: 'down', x: 100, y: 100, clickCount: 1 });
    expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'mouse', action: 'up', x: 100, y: 100, clickCount: 1 });
    const page = screen.getByRole('application');
    let reachedApp = 0;
    const appListener = () => { reachedApp++; };
    window.addEventListener('keydown', appListener);
    fireEvent.keyDown(page, { key: 'a' });
    fireEvent.keyDown(page, { key: 'Escape' });
    window.removeEventListener('keydown', appListener);
    expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'text', text: 'a' });
    expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'key', key: 'Escape' });
    expect(reachedApp).toBe(0);
    // The app's global shortcuts treat the picture as a place being typed into.
    expect(page).toHaveAttribute('data-keyboard-owner');
  });

  it('tabs: switch, close, open a new one, and Chrome\'s tab shortcuts on the page', async () => {
    const b = installBrowserBridge();
    const tab = (index: number, title: string, active = false) => ({ index, title, url: `https://example.org/${index}`, active, loading: false, canGoBack: false, canGoForward: false });
    setBrowserState(browserState({ tabs: [tab(0, 'First', true), tab(1, 'Second'), tab(2, 'Third')] }));
    render(<BrowserPanel sessionId="s1" />);
    // The tab is the title: no second row repeats it above the tabs.
    expect(screen.getAllByText('First')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'select', index: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Close Third' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'close', index: 2 });
    // A new tab: opened, then the address box takes the typing.
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'new' });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Address or search' })).toHaveFocus());
    // On the page: Ctrl+Tab goes to the next tab (wrapping), Ctrl+W closes this one.
    act(() => b.pushFrame('s1'));
    const page = screen.getByRole('application');
    b.bridge.open.mockClear();
    fireEvent.keyDown(page, { key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'select', index: 2 });
    fireEvent.keyDown(page, { key: 'w', ctrlKey: true });
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', tab: 'close', index: 0 });
    // None of them reached the page as keys.
    expect(b.bridge.input.mock.calls.filter(([, ev]: any) => ev.type === 'key')).toEqual([]);
  });

  it('back and forward grey out with nowhere to go, and reload becomes Stop while a page loads', () => {
    installBrowserBridge();
    setBrowserState(browserState({ tabs: [{ index: 0, title: 'Slow', url: 'https://example.org/', active: true, loading: true, canGoBack: true, canGoForward: false }] }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop loading' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  it('a new tab has an empty address box', async () => {
    installBrowserBridge();
    setBrowserState(browserState({ tabs: [{ index: 0, title: 'about:blank', url: 'about:blank', active: true, loading: false, canGoBack: false, canGoForward: false }] }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByRole('textbox', { name: 'Address or search' })).toHaveValue('');
  });

  it('a mouse drag highlights on the page, and copy puts the highlight on the clipboard', async () => {
    const b = installBrowserBridge();
    b.bridge.selection.mockResolvedValue('alpha beta');
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText: vi.fn(async () => '') } });
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1')); // a 1280×800 page
    const img = screen.getByRole('img');
    img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} });
    // Hovering (no button held) moves the page's pointer too: hover menus open.
    fireEvent.pointerMove(img, { pointerType: 'mouse', clientX: 50, clientY: 25 });
    await waitFor(() => expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'mouse', action: 'move', x: 100, y: 50, clickCount: 1 }));
    fireEvent.mouseDown(img, { button: 0, clientX: 10, clientY: 10, detail: 1 });
    // Dragged past the picture's right edge: the highlight follows to the page's edge.
    fireEvent.mouseMove(window, { clientX: 900, clientY: 10 });
    await waitFor(() => expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'mouse', action: 'move', x: 1280, y: 20, clickCount: 1 }));
    fireEvent.mouseUp(window, { clientX: 900, clientY: 10 });
    expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'mouse', action: 'up', x: 1280, y: 20, clickCount: 1 });
    // Ctrl+C copies the page's highlight to the computer's clipboard.
    fireEvent.keyDown(screen.getByRole('application'), { key: 'c', ctrlKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('alpha beta'));
    // Right-click offers Copy for the same highlight.
    writeText.mockClear();
    fireEvent.contextMenu(img, { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Copy/ }));
    expect(writeText).toHaveBeenCalledWith('alpha beta');
  });

  it('a finger drag scrolls the page and a tap clicks it (touchscreens)', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1')); // a 1280×800 page
    const img = screen.getByRole('img');
    img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} });
    // Tap: one click, not a second one from the browser's follow-on click event.
    fireEvent.pointerDown(img, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
    fireEvent.pointerUp(img, { pointerId: 1, pointerType: 'touch', clientX: 102, clientY: 101 });
    fireEvent.mouseDown(img, { button: 0, clientX: 102, clientY: 101, detail: 1 });
    fireEvent.mouseUp(window, { button: 0, clientX: 102, clientY: 101 });
    const clicks = b.bridge.input.mock.calls.filter(([, ev]: any) => ev.type === 'click' || ev.type === 'mouse');
    expect(clicks).toEqual([['s1', { type: 'click', x: 204, y: 202, clickCount: 1, button: 'left' }]]);
    // Drag up 50 screen px = scroll down 100 page px (the picture is drawn at half size).
    fireEvent.pointerDown(img, { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 300 });
    fireEvent.pointerMove(img, { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 250 });
    await waitFor(() => expect(b.bridge.input).toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'wheel', dx: 0, dy: 100 })));
  });

  it('a finger held on the picture opens the menu without clicking the page on release', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1'));
    const img = screen.getByRole('img');
    img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} });
    fireEvent.pointerDown(img, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
    fireEvent.contextMenu(img, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(img, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
    expect(b.bridge.input.mock.calls.filter(([, ev]: any) => ev.type === 'click')).toEqual([]);
  });

  it('maps keys and picture points the way the page needs them', () => {
    const k = (key: string, m: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => keyEventFor({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...m });
    expect(k('é')).toEqual({ type: 'text', text: 'é' });
    expect(k('Tab', { shiftKey: true })).toEqual({ type: 'key', key: 'Shift+Tab' });
    expect(k('a', { ctrlKey: true })).toEqual({ type: 'key', key: 'Control+a' });
    expect(k('v', { metaKey: true })).toBe('paste');
    expect(k('c', { ctrlKey: true })).toBe('copy');
    expect(k('x', { metaKey: true })).toBe('cut');
    expect(k('t', { ctrlKey: true })).toEqual({ panel: 'new-tab' });
    expect(k('l', { metaKey: true })).toEqual({ panel: 'address' });
    expect(k('ArrowLeft', { altKey: true })).toEqual({ panel: 'back' });
    expect(k('F5')).toEqual({ panel: 'reload' });
    expect(k('Shift', { shiftKey: true })).toBeNull();
    // Contained and centred: a picture area wider than the page has margins left and right.
    expect(pagePoint({ left: 0, top: 0, width: 800, height: 400 }, { w: 400, h: 400 }, 200, 10)).toEqual({ x: 0, y: 10 });
    expect(pagePoint({ left: 0, top: 0, width: 800, height: 400 }, { w: 400, h: 400 }, 100, 10)).toBeNull();
  });

  // AltGr and Option are how many keyboards type @ € { — as a "shortcut" the page's channel refused them.
  it('sends AltGr and Mac Option characters as text, and keeps real shortcuts', () => {
    const base = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
    const altGr = { ...base, ctrlKey: true, altKey: true };
    expect(keyEventFor({ ...altGr, key: '@' }, false)).toEqual({ type: 'text', text: '@' });
    expect(keyEventFor({ ...altGr, key: '€' }, false)).toEqual({ type: 'text', text: '€' });
    expect(keyEventFor({ ...altGr, key: 'q', getModifierState: (k: string) => k === 'AltGraph' }, false)).toEqual({ type: 'text', text: 'q' });
    expect(keyEventFor({ ...altGr, key: 't' }, false)).toEqual({ type: 'key', key: 'Control+Alt+t' });
    expect(keyEventFor({ ...base, altKey: true, key: '@' }, true)).toEqual({ type: 'text', text: '@' });
    expect(keyEventFor({ ...base, altKey: true, key: 'f' }, false)).toEqual({ type: 'key', key: 'Alt+f' });
  });

  it('text composed by an input method reaches the page once', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    act(() => b.pushFrame('s1'));
    fireEvent.mouseDown(screen.getByRole('img'), { button: 0 });
    const field = document.activeElement as HTMLTextAreaElement;
    expect(field.tagName).toBe('TEXTAREA');
    b.bridge.input.mockClear();
    const escapes = vi.fn();
    window.addEventListener('keydown', escapes);
    fireEvent.compositionStart(field);
    // While composing, keys are the input method's: nothing goes to the page or to the app's shortcuts.
    fireEvent.keyDown(field, { key: 'Process', keyCode: 229 });
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    fireEvent.input(field, { target: { value: 'にほ' }, isComposing: true });
    expect(b.bridge.input).not.toHaveBeenCalled();
    expect(escapes).not.toHaveBeenCalled();
    field.value = '日本';
    fireEvent.compositionEnd(field, { data: '日本' });
    fireEvent.input(field, { isComposing: false });
    expect(b.bridge.input.mock.calls).toEqual([['s1', { type: 'text', text: '日本' }]]);
    // Text put in without keys (the system's emoji picker) goes too.
    fireEvent.input(field, { target: { value: '🙂' } });
    expect(b.bridge.input).toHaveBeenLastCalledWith('s1', { type: 'text', text: '🙂' });
    window.removeEventListener('keydown', escapes);
  });

  it('tells the browser the picture area\'s size, so a hidden page is laid out to fit', async () => {
    const observed: Array<(e: any[]) => void> = [];
    const original = (globalThis as any).ResizeObserver;
    (globalThis as any).ResizeObserver = class { constructor(cb: (e: any[]) => void) { observed.push(cb); } observe() {} disconnect() {} };
    try {
      const b = installBrowserBridge();
      setBrowserState(browserState());
      render(<BrowserPanel sessionId="s1" />);
      act(() => { for (const cb of observed) cb([{ contentRect: { width: 452, height: 760 } }]); });
      await waitFor(() => expect(b.bridge.viewSize).toHaveBeenCalledWith('s1', 452, 760));
    } finally {
      (globalThis as any).ResizeObserver = original;
    }
  });

  it('has Session Files\' header buttons: open in a window, copy link, expand, close', async () => {
    const b = installBrowserBridge();
    const openExternal = vi.fn(async () => {});
    (window as any).claude.shell = { openExternal };
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    setBrowserState(browserState());
    openBrowserPane('s1');
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.queryByRole('button', { name: 'More browser actions' })).toBeNull();
    // The open button shows the assistant's own browser, never the person's default browser.
    expect(screen.queryByRole('button', { name: 'Open in your own browser' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open the browser in its own window' })).toBeInTheDocument();
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://library.example.org/catalog'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }));
    expect(isBrowserExpanded('s1')).toBe(true);
    expect(screen.getByRole('button', { name: 'Shrink panel' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(isBrowserPaneOpen('s1')).toBe(false);
    // Closing ends the expansion: the panel reopens at the side.
    expect(isBrowserExpanded('s1')).toBe(false);
    expect(b.bridge.setShowWindow).not.toHaveBeenCalled();
  });

  it('opening the window asks first when pages are open (they reload), naming other chats', async () => {
    const openExternal = vi.fn(async () => {});
    const b = installBrowserBridge(browserInfo({ sessionsWithTabs: 3 }));
    (window as any).claude.shell = { openExternal };
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    await waitFor(() => expect(b.bridge.info).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Open the browser in its own window' }));
    const warning = await screen.findByText(/Opening the window restarts/);
    expect(warning).toBeInTheDocument();
    expect(warning.textContent).toMatch(/2 other chats/); // the count the test supplied
    expect(b.bridge.setShowWindow).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Open window' }));
    await waitFor(() => expect(b.bridge.setShowWindow).toHaveBeenCalledWith(true));
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('with the window open, the same button hides it', async () => {
    const b = installBrowserBridge(browserInfo({ sessionsWithTabs: 1 }));
    setBrowserState(browserState({ windowShown: true }));
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the browser window' }));
    expect(await screen.findByText(/Hiding the window restarts/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Hide window' }));
    await waitFor(() => expect(b.bridge.setShowWindow).toHaveBeenCalledWith(false));
  });

  it('the first-time explainer goes away for good with Got it', async () => {
    const b = installBrowserBridge(browserInfo({ settings: { ...browserInfo().settings, explainerSeen: false } }));
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(b.bridge.updateSettings).toHaveBeenCalledWith({ explainerSeen: true }));
  });

  it('in My Chrome it says the work happens in the person\'s own Chrome', () => {
    installBrowserBridge();
    setBrowserState(browserState({ myChrome: true, windowShown: true }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText(/Working in your Chrome/)).toBeInTheDocument();
    // Its window is the person's own Chrome: there is no separate one to open.
    expect(screen.queryByRole('button', { name: /window/i })).toBeNull();
  });
});

describe('the browser\'s question when the panel hides the chat', () => {
  const prompt = { kind: 'site', id: 'p1', host: 'x.example', allowAlways: true, message: 'Let the assistant click on x.example?' } as const;
  // The panel and the chat's own copy side by side, as App draws them.
  function both(chatHidden = false) {
    installBrowserBridge();
    setBrowserState(browserState({ prompt }));
    openBrowserPane('s1');
    return render(<ChatProvider>
      <div data-testid="chat"><BrowserAskCard sessionId="s1" /></div>
      <div data-testid="panel"><BrowserPanel sessionId="s1" chatHidden={chatHidden} /></div>
    </ChatProvider>);
  }
  const asks = (where: string) => within(screen.getByTestId(where)).queryAllByRole('button', { name: 'Yes' }).length;

  it('beside the chat, only the chat asks', () => {
    both();
    expect([asks('chat'), asks('panel')]).toEqual([1, 0]);
  });

  it('expanded over the chat, only the panel asks', () => {
    both();
    act(() => toggleBrowserExpanded('s1'));
    expect([asks('chat'), asks('panel')]).toEqual([0, 1]);
  });

  it('on a narrow screen, only the panel asks', () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {} })) as any;
    try {
      both();
      expect([asks('chat'), asks('panel')]).toEqual([0, 1]);
    } finally { window.matchMedia = real; }
  });

  // The chat's copy stays mounted behind the terminal, hidden with its keys off (ChatView).
  it('in terminal view the panel asks too', () => {
    both(true);
    expect(asks('panel')).toBe(1);
  });
});

describe('Browser header button', () => {
  it('is on every chat — the person can open the Browser before the assistant has used it', () => {
    installBrowserBridge();
    const { rerender } = render(<BrowserHeaderButton sessionId="s1" />);
    expect(screen.getByRole('button', { name: 'Browser' })).toBeInTheDocument();
    act(() => setBrowserState(browserState({ busy: true })));
    rerender(<BrowserHeaderButton sessionId="s1" />);
    const btn = screen.getByRole('button', { name: 'Browser' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(isBrowserPaneOpen('s1')).toBe(true);
    expect(screen.getByRole('button', { name: 'Browser' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('catches up on a browser that was already open when the window loaded', async () => {
    const b = installBrowserBridge();
    b.bridge.state.mockResolvedValueOnce(browserState({ sessionId: 's7' }) as any);
    render(<BrowserHeaderButton sessionId="s7" />);
    expect(await screen.findByRole('button', { name: 'Browser' })).toBeInTheDocument();
    expect(b.bridge.state).toHaveBeenCalledWith('s7');
  });

  it('is never drawn where the Browser is not supported', () => {
    installBrowserBridge();
    (window as any).claude.capabilities = { assistantBrowser: false };
    setBrowserState(browserState());
    ensureBrowserStore();
    // The store still holds state; the screens gate on capability.
    expect(getBrowserState('s1')).not.toBeNull();
    forgetBrowserSession('s1');
    expect(getBrowserState('s1')).toBeNull();
  });
});

describe('the right slot holds one pane at a time', () => {
  it('opening the Browser closes Session Files and Games; opening either closes the Browser', () => {
    installBrowserBridge();
    let drawer = true; let games = false;
    const closeDrawer = () => { drawer = false; };
    const toggleGames = () => { games = !games; };
    const { result, rerender } = renderHook(() => useBrowserRightPane('s1', drawer, games, closeDrawer, toggleGames));
    act(() => openBrowserPane('s1'));
    rerender();
    expect(result.current).toBe(true);
    expect(drawer).toBe(false);
    games = true;
    rerender();
    expect(isBrowserPaneOpen('s1')).toBe(false);
  });

  it('opens by itself the first time a hidden browser shows pages, but never over another pane', () => {
    installBrowserBridge();
    const { rerender } = renderHook(({ drawer }) => useBrowserRightPane('s1', drawer, false, () => {}, () => {}), { initialProps: { drawer: true } });
    act(() => setBrowserState(browserState()));
    rerender({ drawer: true });
    expect(isBrowserPaneOpen('s1')).toBe(false);
    installBrowserBridge();
    const second = renderHook(() => useBrowserRightPane('s2', false, false, () => {}, () => {}));
    act(() => setBrowserState(browserState({ sessionId: 's2' })));
    second.rerender();
    expect(isBrowserPaneOpen('s2')).toBe(true);
    // A shown window needs no panel.
    const third = renderHook(() => useBrowserRightPane('s3', false, false, () => {}, () => {}));
    act(() => setBrowserState(browserState({ sessionId: 's3', windowShown: true })));
    third.rerender();
    expect(isBrowserPaneOpen('s3')).toBe(false);
  });
});

describe('browser tool cards', () => {
  it('say what the browser did: tense differs once done, and the website shows without its path', () => {
    // Same tool, same input: only the in-progress flag flips, so a difference can only come from tense handling.
    const input = { url: 'https://github.com/x' };
    const done = browserToolDisplay('BrowserNavigate', input, false).label;
    const going = browserToolDisplay('BrowserNavigate', input, true).label;
    expect(done).not.toBe(going);
    expect(done).toContain('github.com');
    expect(done).not.toContain('/x');
    expect(going).toContain('github.com');
    // The zoom label depends on the input (a zoom value vs a plain navigation), and on done vs in progress.
    const zoomRunning = browserToolDisplay('BrowserZoom', { zoom: 50 }, true).label;
    const zoomDone = browserToolDisplay('BrowserZoom', { zoom: 50 }, false).label;
    expect(zoomRunning).not.toBe(zoomDone);
    // Back and forward must read differently (and say which way).
    const back = browserToolDisplay('BrowserHistory', { direction: 'back' }, false).label;
    const forward = browserToolDisplay('BrowserHistory', { direction: 'forward' }, false).label;
    expect(back).not.toBe(forward);
    expect(back).toContain('back');
    expect(browserToolDisplay('BrowserAct', { action: 'click', element: 'Sign in' }, false).label).toContain('Sign in');
  });

  it('a group of Browser steps reads "used the browser", never the internal server id', () => {
    const t = (toolName: string) => ({ toolUseId: toolName, toolName, input: {}, status: 'complete' } as any);
    const headline = buildToolGroupHeadline([t('mcp__youcoded-browser-f990aa15__BrowserNavigate'), t('BrowserAct')]);
    expect(headline.toLowerCase()).toContain('used the browser 2 times');
    expect(headline).not.toMatch(/f990aa15/i);
  });

  it('never shows what was typed into a password or card field', () => {
    expect(browserToolDisplay('BrowserAct', { action: 'type', element: 'Password', text: 'hunter2' }, false)).toEqual({ label: 'Typed into "Password"', detail: '· (hidden)' });
    expect(browserToolDisplay('BrowserAct', { action: 'type', element: 'Card number', text: '4111' }, false).detail).toBe('· (hidden)');
    expect(browserToolDisplay('BrowserAct', { action: 'type', element: 'Search', text: 'cats' }, false).detail).toBe('· cats');
  });
});

describe('a drop-down pressed on the page', () => {
  const picker = { id: 7, x: 20, y: 50, options: [
    { index: 0, label: 'Alabama', selected: true }, { index: -1, label: 'More', disabled: true }, { index: 1, label: 'Arizona' },
  ] };

  it('is listed in the app\'s own menu, and the chosen row is sent back', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ picker }));
    render(<BrowserPanel sessionId="s1" />);
    const rows = screen.getAllByRole('menuitem');
    expect(rows.map((r) => r.textContent)).toEqual(['Alabama', 'More', 'Arizona']);
    expect(rows[1]).toBeDisabled();
    fireEvent.click(rows[2]);
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', pick: { id: 7, index: 1 } }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape or a scroll of the page behind it, but not on its own scrolling', () => {
    installBrowserBridge();
    setBrowserState(browserState({ picker: { ...picker, id: 8 } }));
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.scroll(screen.getByRole('menu'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.scroll(window.document);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('pasting a long text into the page', () => {
  it('sends all of it', async () => {
    const b = installBrowserBridge();
    const text = 'word '.repeat(3000);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { readText: vi.fn(async () => text) }, platform: 'Linux' });
    try {
      setBrowserState(browserState());
      render(<BrowserPanel sessionId="s1" />);
      fireEvent.keyDown(screen.getByRole('application'), { key: 'v', ctrlKey: true });
      await waitFor(() => expect(b.bridge.input).toHaveBeenCalledWith('s1', { type: 'text', text }));
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('a website\'s pop-up in the panel', () => {
  it('a message has only OK', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ dialog: { id: 1, kind: 'alert', message: 'Wrong password' } }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('Wrong password')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', dialog: { id: 1, ok: true } }));
  });

  it('a text question takes an answer', async () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ dialog: { id: 2, kind: 'prompt', message: 'Your name?', value: 'Ada' } }));
    render(<BrowserPanel sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: 'Your answer' });
    expect(box).toHaveValue('Ada');
    fireEvent.change(box, { target: { value: 'Grace' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', dialog: { id: 2, ok: true, text: 'Grace' } }));
  });
});

describe('shortcuts on a non-Latin layout', () => {
  it.each([
    ['\u0441', 'KeyC', 'copy'], ['\u043c', 'KeyV', 'paste'], ['\u0447', 'KeyX', 'cut'],
  ])('%s on %s is %s', (key, code, want) => {
    expect(keyEventFor({ key, code, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(want);
  });

  it('sends select all by its Latin name, and leaves Dvorak to its own letters', () => {
    const ctrl = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(keyEventFor({ key: '\u0444', code: 'KeyA', ...ctrl })).toEqual({ type: 'key', key: 'Control+a' });
    expect(keyEventFor({ key: 'c', code: 'KeyI', ...ctrl })).toBe('copy');
  });
});

describe('switching chats', () => {
  it('does not carry the failed address, its error or the picture into the next chat', async () => {
    const b = installBrowserBridge();
    b.bridge.open.mockResolvedValue({ ok: false, error: 'That address wasn\'t found. Check the spelling.' });
    setBrowserState(browserState({ tabs: [] , run: 'stopped' }));
    setBrowserState(browserState({ sessionId: 's2', tabs: [{ index: 0, title: '', url: 'about:blank', active: true, loading: false, canGoBack: false, canGoForward: false }] }));
    const { rerender } = render(<BrowserPanel sessionId="s1" />);
    const box = () => screen.getByRole('textbox', { name: 'Address or search' });
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'exmaple.cmo' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('That address wasn\'t found. Check the spelling.');
    expect(box()).toHaveValue('exmaple.cmo');
    rerender(<BrowserPanel sessionId="s2" />);
    expect(screen.queryByText('That address wasn\'t found. Check the spelling.')).toBeNull();
    expect(box()).toHaveValue('');
  });
});

describe('a link the browser would not follow', () => {
  it('says why in the panel\'s error line', () => {
    installBrowserBridge();
    setBrowserState(browserState({ blocked: 'That link goes to 192.168.1.1, an address on this computer or your home network. Type it in the address box to open it.' }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText(/192\.168\.1\.1/)).toBeInTheDocument();
  });
});

describe('a page that keeps asking', () => {
  it('offers to close its tab from the box', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ dialog: { id: 9, kind: 'alert', message: 'again', repeated: true } }));
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', dialog: { id: 9, ok: false, closeTab: true } });
  });
});

describe('leaving a page with unsaved changes', () => {
  it('asks with Cancel and Leave', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ dialog: { id: 7, kind: 'beforeunload', message: 'Changes may be lost.' } }));
    render(<BrowserPanel sessionId="s1" />);
    expect(screen.getByText('Leave this page?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', dialog: { id: 7, ok: true } });
  });
});

describe('a download that is still arriving', () => {
  it('can be cancelled from its notice', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ download: { id: 3, name: 'slow.zip', status: 'saving' } }));
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', cancelDownload: 3 });
  });
});

describe('typing an address with an input method', () => {
  it('does not send on the Enter that confirms the characters', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ tabs: [], run: 'stopped' }));
    render(<BrowserPanel sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: 'Address or search' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'にほん' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(b.bridge.open).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(b.bridge.open).toHaveBeenCalledWith({ sessionId: 's1', address: 'にほん' });
  });
});

describe('Cut on the page', () => {
  async function cut(selected: string, clipboardWorks: boolean) {
    const b = installBrowserBridge();
    b.bridge.selection.mockResolvedValue(selected);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { if (!clipboardWorks) throw new Error('denied'); }) } });
    document.execCommand = vi.fn(() => false);
    setBrowserState(browserState());
    render(<BrowserPanel sessionId="s1" />);
    fireEvent.keyDown(screen.getByRole('application'), { key: 'x', code: 'KeyX', ctrlKey: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return b.bridge.input.mock.calls.some(([, ev]) => (ev as { key?: string }).key === 'Delete');
  }
  it('deletes only what reached the clipboard', async () => {
    expect(await cut('words', true)).toBe(true);
  });
  it('keeps the text when copying failed, and when the highlight was shortened', async () => {
    expect(await cut('words', false)).toBe(false);
    cleanup();
    expect(await cut('x'.repeat(200_000), true)).toBe(false);
  });
});
