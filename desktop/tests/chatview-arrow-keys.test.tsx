// @vitest-environment jsdom
// Up and Down scroll the chat, except when they belong to something else: a question card waiting in view, a popup or
// screen laid over the chat, or a list or menu they were aimed at.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ state: {} as any }));
const store = { getSession: () => mocks.state, getState: () => new Map([['s1', mocks.state]]), subscribeSession: () => () => {}, subscribeAll: () => () => {}, dispatch: () => {} };

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => vi.fn(),
  // The tool card reads the store for itself.
  useChatStore: () => store,
  useOptionalChatStore: () => store,
}));
vi.mock('../src/renderer/state/ArtifactContext', () => {
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  const select = (pick: (s: any) => unknown) => pick(state);
  return { useArtifactSelector: select, useArtifactSelectorOptional: select, useArtifactDispatch: () => vi.fn(), useArtifactDispatchOptional: () => vi.fn() };
});
if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
}

import ChatView from '../src/renderer/components/ChatView';
import { setGlobalShortcutsBlocked } from '../src/renderer/utils/shortcut-gate';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';

const quiet = () => ({
  timeline: [] as any[], queuedMessages: [], toolCalls: new Map(), toolGroups: new Map(), assistantTurns: new Map(),
  activeTurnToolIds: new Set(), isThinking: false, promptProcessing: null, attentionState: 'ok', errorMessage: null,
  stallWarning: null, lastActivityAt: 0, lastOutputAt: 0, modelState: 'idle', modelInfo: null, modelLoadedBytes: 0,
  modelEverResident: false,
});
const asking = () => ({
  ...quiet(),
  timeline: [{ kind: 'assistant-turn', turnId: 't' }],
  assistantTurns: new Map([['t', { id: 't', segments: [{ type: 'tool-group', groupId: 'g' }], timestamp: 1, stopReason: null, model: null, usage: null, anthropicRequestId: null }]]),
  toolGroups: new Map([['g', { id: 'g', toolIds: ['q'] }]]),
  toolCalls: new Map([['q', { toolUseId: 'q', toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId: 'r1',
    input: { questions: [{ question: 'Pick one?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] } }]]),
  activeTurnToolIds: new Set(['q']),
});

let scrollBy: ReturnType<typeof vi.fn>;
let cardTop = 100;
beforeEach(() => {
  mocks.state = quiet(); cardTop = 100;
  scrollBy = vi.fn();
  HTMLElement.prototype.scrollBy = scrollBy as any;
  // jsdom has no layout: the chat is 0-500 tall, a question card 100px wherever the test puts it.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const card = this.hasAttribute('data-ask-card');
    const top = card ? cardTop : 0;
    return { top, bottom: top + (card ? 100 : 500), left: 0, right: 0, width: 0, height: card ? 100 : 500, x: 0, y: top } as DOMRect;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (HTMLElement.prototype as any).scrollBy; });

const down = (target: Element = document.body) => act(async () => { fireEvent.keyDown(target, { key: 'ArrowDown' }); });
const chat = (extra?: React.ReactNode) => <EscCloseProvider><ChatView sessionId="s1" visible sessionActive />{extra}</EscCloseProvider>;
const focused = () => document.querySelector('[data-ask-option][data-current]')?.getAttribute('data-ask-option');

describe('arrow keys on the chat screen', () => {
  it('scroll an ordinary chat', async () => {
    render(chat());
    await down();
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('move a waiting question card\'s highlight while it is in view', async () => {
    mocks.state = asking();
    render(chat());
    expect(focused()).toBe('0');
    await down();
    expect(focused()).toBe('1');
    expect(scrollBy).not.toHaveBeenCalled();
    // Focus goes with it, so the Enter that follows chooses it rather than going to the message box.
    expect(document.activeElement?.getAttribute('data-ask-option')).toBe('1');
  });

  it('scroll again once the card has been scrolled out of view', async () => {
    mocks.state = asking();
    render(chat());
    cardTop = 900;
    await down();
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('leave the hidden chat alone while a popup is open over it', async () => {
    const Popup = () => { useEscClose(true, () => {}); return null; };
    render(chat(<Popup />));
    await down();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('still scroll beside a floating card or a side panel', async () => {
    const Beside = () => { useEscClose(true, () => {}, { floating: true }); useEscClose(true, () => {}, { layeredWhile: () => false }); return null; };
    render(chat(<Beside />));
    await down();
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('leave the hidden chat alone while a page or project screen covers it', async () => {
    render(<EscCloseProvider><div data-screen-open="true"><ChatView sessionId="s1" visible sessionActive /></div></EscCloseProvider>);
    await down();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  // The open page is on the Escape stack and marks the main column: its own chat pane is beside it, not under it.
  const Page = () => { useEscClose(true, () => {}, { screen: true }); return null; };
  const OverIt = () => { useEscClose(true, () => {}); return null; };
  const pane = (over?: boolean) => (
    <EscCloseProvider><Page /><div data-screen-open="true" /><div data-page-chat><ChatView sessionId="s1" visible sessionActive compact /></div>{over && <OverIt />}</EscCloseProvider>
  );

  it('scroll the chat pane beside an open page', async () => {
    render(pane());
    await down();
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('leave that pane alone while a popup is open over the page', async () => {
    const view = render(pane());
    view.rerender(pane(true));
    await down();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  // Ctrl+F follows the same cover rule as the arrows.
  const ctrlF = () => fireEvent.keyDown(window, { key: 'f', ctrlKey: true });

  it('Ctrl+F opens find in the chat pane beside an open page', () => {
    const view = render(pane());
    act(() => { ctrlF(); });
    expect(view.container.querySelector('.find-row')).not.toBeNull();
  });

  it('Ctrl+F stays out of that pane while a popup is open over the page', () => {
    const view = render(pane());
    view.rerender(pane(true));
    act(() => { ctrlF(); });
    expect(view.container.querySelector('.find-row')).toBeNull();
  });

  // A phone-width window draws the covered chat with no data-screen-open mark.
  it('Ctrl+F leaves the chat under an open page alone at phone width', () => {
    setGlobalShortcutsBlocked(true);
    const view = render(chat());
    act(() => { ctrlF(); });
    setGlobalShortcutsBlocked(false);
    expect(view.container.querySelector('.find-row')).toBeNull();
  });

  it('belong to the list or menu they were aimed at', async () => {
    const view = render(chat(<><div role="listbox"><div role="option" aria-selected="false" data-t="a">x</div></div><button data-t="b">y</button></>));
    await down(view.container.querySelector('[data-t="a"]')!);
    expect(scrollBy).not.toHaveBeenCalled();
    // A button clicked a moment ago keeps focus: arrows still scroll.
    await down(view.container.querySelector('[data-t="b"]')!);
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });
});
