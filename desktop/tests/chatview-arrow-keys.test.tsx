// @vitest-environment jsdom
// Up and Down scroll the chat, except when they belong to something else: a popup or screen laid over the chat, or a
// list or menu they were aimed at.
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
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';

const quiet = () => ({
  timeline: [] as any[], queuedMessages: [], toolCalls: new Map(), toolGroups: new Map(), assistantTurns: new Map(),
  activeTurnToolIds: new Set(), isThinking: false, promptProcessing: null, attentionState: 'ok', errorMessage: null,
  stallWarning: null, lastActivityAt: 0, lastOutputAt: 0, modelState: 'idle', modelInfo: null, modelLoadedBytes: 0,
  modelEverResident: false,
});
let scrollBy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  mocks.state = quiet();
  scrollBy = vi.fn();
  HTMLElement.prototype.scrollBy = scrollBy as any;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (HTMLElement.prototype as any).scrollBy; });

const down = (target: Element = document.body) => act(async () => { fireEvent.keyDown(target, { key: 'ArrowDown' }); });
const chat = (extra?: React.ReactNode) => <EscCloseProvider><ChatView sessionId="s1" visible sessionActive />{extra}</EscCloseProvider>;

describe('arrow keys on the chat screen', () => {
  it('scroll an ordinary chat', async () => {
    render(chat());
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
    render(chat(<div data-screen-open="true" />));
    await down();
    expect(scrollBy).not.toHaveBeenCalled();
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
