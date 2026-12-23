// @vitest-environment jsdom
// The Browser's ask card in the chat: one card for both session kinds, with the
// buttons each kind of ask offers and the answer each sends back.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BrowserAskCard, { browserCardCopy } from '../src/renderer/components/browser/BrowserAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { isBrowserPaneOpen, setBrowserState } from '../src/renderer/state/browser-store';
import { browserState, installBrowserBridge } from './helpers/browser-bridge';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

afterEach(() => cleanup());

function show(prompt: Parameters<typeof browserCardCopy>[0], over = {}) {
  const b = installBrowserBridge();
  setBrowserState(browserState({ prompt, ...over }));
  // ChatProvider: the permission asks are drawn by ToolCard, which reads the chat store like it does in the chat.
  render(<ChatProvider><BrowserAskCard sessionId="s1" /></ChatProvider>);
  return b;
}

// A press the computer never got must not just un-grey the button: the assistant is still waiting.
describe('Browser ask card when the press does not get through', () => {
  const said: string[] = [];
  const hear = (e: Event) => said.push((e as CustomEvent).detail.message);
  beforeEach(() => { said.length = 0; window.addEventListener(APP_NOTICE_EVENT, hear); });
  afterEach(() => window.removeEventListener(APP_NOTICE_EVENT, hear));
  const down = () => Promise.reject(new Error('timed out'));

  it('says so for the hand-off buttons', async () => {
    const b = show({ kind: 'handoff', id: 'p2', message: 'Sign in' } as never, { windowShown: false });
    b.bridge.answer.mockImplementation(down);
    b.bridge.openWindowForHandoff.mockImplementation(down);
    for (const name of ["I'm done", "I can't do this", 'Show window']) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    }
    expect(said).toEqual(["Couldn't send your answer.", "Couldn't send your answer.", "Couldn't show the window."]);
  });

  it('says so when the download cannot be cancelled', async () => {
    const b = show(null as never, { downloadPercent: 40 });
    b.bridge.cancelDownload.mockImplementation(down);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(said).toEqual(["Couldn't cancel the download."]);
  });

  it('leaves a permission ask to the card\'s own line, said once', async () => {
    const b = show({ kind: 'site', id: 'p1', host: 'x.example', allowAlways: false, message: 'Question?' });
    b.bridge.answer.mockImplementation(down);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes' })); });
    expect(screen.getByRole('alert').textContent).toContain("couldn't confirm your answer");
    expect(said).toEqual([]);
  });
});

describe('Browser ask card', () => {
  it('draws nothing when the browser is not asking', () => {
    installBrowserBridge();
    setBrowserState(browserState());
    const { container } = render(<ChatProvider><BrowserAskCard sessionId="s1" /></ChatProvider>);
    expect(container).toBeEmptyDOMElement();
  });

  it('site permission is the standard card: Yes (this chat), Always allow, No', async () => {
    const site = { kind: 'site', id: 'p1', host: 'github.com', allowAlways: true, message: 'Let the assistant click and type on github.com?' } as const;
    show(site);
    expect(screen.getByText('Let the assistant click and type on github.com?')).toBeInTheDocument();
    expect(screen.getByText('Using a website')).toBeInTheDocument();
    expect(screen.getByText(/still asks before/).textContent).toContain('sending, buying or deleting');
    cleanup();
    // The card keeps its buttons off after an answer until the ask goes away, so each answer gets a fresh card.
    for (const [name, answer] of [['Always allow', 'allow_always'], ['Yes', 'allow_chat'], ['No', 'no']] as const) {
      const b = show(site);
      fireEvent.click(screen.getByRole('button', { name }));
      await waitFor(() => expect(b.bridge.answer).toHaveBeenLastCalledWith('s1', 'p1', answer));
      cleanup();
    }
  });

  it('My Chrome never offers Always', () => {
    show({ kind: 'site', id: 'p1', host: 'mail.example', allowAlways: false, message: 'Let the assistant click and type on mail.example in your Chrome, where you\'re signed in?' });
    expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull();
    expect(screen.getByText(/your own Chrome/)).toBeInTheDocument();
  });

  it('every permission ask is drawn BY ToolCard inside the chat\'s frosted ask bubble (reuse, not a look-alike)', () => {
    // The ask reuses the existing look: ChatView's tool-ask bubble and ToolCard's own card.
    for (const kind of ['site', 'form', 'final', 'local'] as const) {
      show({ kind, id: 'p9', host: 'x.example', allowAlways: true, message: 'Question?' });
      const card = document.querySelector('[data-tool-use-id="browser-ask-p9"]');
      expect(card, kind).not.toBeNull();
      // glass rule is `.in-view .bg-inset`: the bubble must be a DESCENDANT of .in-view, not the same element
      const bubble = card!.closest('.assistant-bubble');
      // styling-hook: the glass rule is the stylesheet selector `.in-view .bg-inset`; this is its structural contract, not a colour
      expect(bubble, kind).toHaveClass('bg-inset');
      expect(bubble!.parentElement, kind).toHaveClass('in-view');
      expect(bubble, kind).not.toHaveClass('in-view');
      cleanup();
    }
  });

  it('form submit: Yes (once), Always allow, No; My Chrome never offers Always; Enter answers Yes like every ask', async () => {
    const form = { kind: 'form', id: 'p7', host: 'shop.example', allowAlways: true, message: 'Let the assistant submit a form on shop.example?' } as const;
    for (const [name, answer] of [['Always allow', 'allow_always'], ['Yes', 'once'], ['No', 'no']] as const) {
      const b = show(form);
      fireEvent.click(screen.getByRole('button', { name }));
      await waitFor(() => expect(b.bridge.answer).toHaveBeenLastCalledWith('s1', 'p7', answer));
      cleanup();
    }
    show(form);
    expect(screen.getByText('Let the assistant submit a form on shop.example?')).toBeInTheDocument();
    expect(screen.getByText('Sending a form')).toBeInTheDocument();
    // WHY no colour check: Yes green / No red is how it LOOKS, judged on screenshots; both choices must be there.
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'No' })).toBeInTheDocument();
    expect(screen.getByText(/remembers shop.example/)).toBeInTheDocument();
    cleanup();
    // The standard keyboard walk: Enter takes the focused (first) button, Yes.
    const k = show({ kind: 'form', id: 'p10', host: 'shop.example', allowAlways: true, message: 'Send?' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => expect(k.bridge.answer).toHaveBeenCalledWith('s1', 'p10', 'once'));
    cleanup();
    show({ kind: 'form', id: 'p8', host: 'mail.example', allowAlways: false, message: 'Let the assistant submit a form on mail.example in your Chrome, where you\'re signed in?' });
    expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull();
  });

  it('final step: Yes / No only, click-only (a stray Enter never buys)', () => {
    const b = show({ kind: 'final', id: 'p2', host: 'shop.example', message: 'The assistant wants to click "Place order" on shop.example.' });
    expect(screen.queryByRole('button', { name: /Always/ })).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(b.bridge.answer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p2', 'once');
  });

  it('needs you: I\'m done, Can\'t do this, open a window to sign in, show the browser', async () => {
    const b = show({ kind: 'handoff', id: 'p3', message: 'Please sign in to your library account.' });
    // WHY: the title is app wording; assert the handoff message the code passes through plus the two handoff buttons.
    expect(screen.getByText('Please sign in to your library account.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show window' }));
    expect(b.bridge.openWindowForHandoff).toHaveBeenCalledWith('s1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show the browser' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Show the browser' }));
    expect(isBrowserPaneOpen('s1')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'I can\'t do this' }));
    expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p3', 'cant');
    await waitFor(() => expect(screen.getByRole('button', { name: 'I\'m done' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'I\'m done' }));
    expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p3', 'done');
  });

  it('needs you, with the window already shown: no "Open window" button', () => {
    show({ kind: 'handoff', id: 'p3', message: 'Sign in please.' }, { windowShown: true });
    expect(screen.queryByRole('button', { name: 'Show window' })).toBeNull();
  });

  it('no browser: Download, then progress with Cancel', () => {
    const b = show({ kind: 'no-browser', id: 'p4', message: 'The assistant needs a browser for this.' });
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p4', 'download');
    act(() => setBrowserState(browserState({ prompt: null, downloadPercent: 42 })));
    expect(screen.getByText('Downloading a browser for the assistant… 42%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(b.bridge.cancelDownload).toHaveBeenCalled();
  });

  it('home-network address: explains why it asks; Yes covers the chat', () => {
    const b = show({ kind: 'local', id: 'p5', host: '192.168.1.1:80', message: 'The assistant wants to open 192.168.1.1:80, an address on this computer or your home network.' });
    expect(screen.getByText(/control your router/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Always/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(b.bridge.answer).toHaveBeenCalledWith('s1', 'p5', 'allow_chat');
  });

  it('a download that fails says so where its progress was, with Try again', () => {
    const b = installBrowserBridge();
    setBrowserState(browserState({ downloadPercent: 12 }));
    render(<ChatProvider><BrowserAskCard sessionId="s1" /></ChatProvider>);
    act(() => setBrowserState(browserState({ downloadPercent: null, installError: 'ECONNRESET' })));
    expect(screen.getByText('The download didn\'t finish.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(b.bridge.download).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByText('The download didn\'t finish.')).toBeNull();
    // A chat that never showed this download stays quiet about it.
    cleanup();
    render(<ChatProvider><BrowserAskCard sessionId="s1" /></ChatProvider>);
    expect(screen.queryByText('The download didn\'t finish.')).toBeNull();
  });
});
