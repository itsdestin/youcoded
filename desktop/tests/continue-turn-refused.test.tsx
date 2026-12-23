// @vitest-environment jsdom
// Try again / Keep going: the computer refuses while the chat is starting or busy, and the press must say so.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ state: {} as any }));
const store = { getSession: () => mocks.state, getState: () => new Map([['s1', mocks.state]]), subscribeSession: () => () => {}, subscribeAll: () => () => {}, dispatch: () => {} };

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => vi.fn(),
  useChatStore: () => store,
  useOptionalChatStore: () => store,
}));
vi.mock('../src/renderer/state/ArtifactContext', () => {
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  const select = (pick: (s: any) => unknown) => pick(state);
  return { useArtifactSelector: select, useArtifactSelectorOptional: select, useArtifactDispatch: () => vi.fn(), useArtifactDispatchOptional: () => vi.fn(), useArtifactStoreOptional: () => null };
});
if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
}

import ChatView from '../src/renderer/components/ChatView';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';

const failed = () => ({
  timeline: [{ kind: 'user', message: { id: 'u1', content: 'hi', timestamp: 1 } }] as any[],
  queuedMessages: [], toolCalls: new Map(), toolGroups: new Map(), assistantTurns: new Map(), activeTurnToolIds: new Set(),
  streamingText: '', isThinking: false, attentionState: 'error', errorMessage: 'It broke.', errorCode: null, errorKind: null,
});

afterEach(() => { cleanup(); clearChatNotice('s1'); });

async function pressTryAgain(answer: () => Promise<unknown>) {
  mocks.state = failed();
  const continueTurn = vi.fn(answer);
  (window as any).claude = { capabilities: {}, session: { canSend: () => true }, native: { continueTurn } };
  render(<EscCloseProvider><ChatView sessionId="s1" visible sessionActive provider="native" /></EscCloseProvider>);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(continueTurn).toHaveBeenCalledWith('s1');
}

describe('a refused Try again', () => {
  it('says it did not go through', async () => {
    await pressTryAgain(async () => false);
    expect(getChatNotice('s1')?.text).toBe("That didn't go through. Try again in a moment.");
  });

  it('says nothing when the reply runs', async () => {
    await pressTryAgain(async () => true);
    expect(getChatNotice('s1')).toBeUndefined();
  });

  // A phone on an older computer gets no answer, and the reply may well be running.
  it('says nothing when there is no answer', async () => {
    await pressTryAgain(() => Promise.reject(Object.assign(new Error('no answer'), { outcomeUnknown: true })));
    expect(getChatNotice('s1')).toBeUndefined();
  });
});
