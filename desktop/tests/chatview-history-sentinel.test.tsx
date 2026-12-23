// @vitest-environment jsdom
// Paged history: ChatView fetches the next OLDER page when the top of the list scrolls into view.
// Scaffolding mirrors chatview-empty-response-gate.test.tsx.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

function emptySessionState() {
  return {
    timeline: [] as any[],
    queuedMessages: [] as any[],
    toolCalls: new Map(),
    toolGroups: new Map(),
    assistantTurns: new Map(),
    activeTurnToolIds: new Set(),
    isThinking: false,
    promptProcessing: null,
    attentionState: 'ok',
    errorMessage: null,
    stallWarning: null,
    lastActivityAt: 0,
    lastOutputAt: 0,
    modelState: 'idle',
    modelInfo: null,
    modelLoadedBytes: 0,
    modelEverResident: false,
    history: { cursor: null, hasMore: false, loading: false },
  };
}

const mocks = vi.hoisted(() => ({ state: {} as any, dispatch: null as any }));

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => mocks.dispatch,
}));

vi.mock('../src/renderer/state/ArtifactContext', () => {
  // ChatView reads the artifact store through narrow selectors.
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  return {
    useArtifactSelector: (select: (s: any) => unknown) => select(state),
    // UserMessage's reference chips open their file on click (useOpenFilepath).
    useArtifactStoreOptional: () => null,
    useArtifactDispatch: () => vi.fn(),
  };
});

// Fires the moment anything is observed — the sentinel is "in view" on mount.
const observed: Element[] = [];
(globalThis as any).IntersectionObserver = class {
  cb: (entries: any[]) => void;
  constructor(cb: (entries: any[]) => void) { this.cb = cb; }
  observe(el: Element) { observed.push(el); this.cb([{ isIntersecting: true, target: el }]); }
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
};

import ChatView from '../src/renderer/components/ChatView';

function renderWith(history: { cursor: any; hasMore: boolean; loading: boolean }) {
  mocks.state = { ...emptySessionState(), timeline: [{ kind: 'user', message: { id: 'm1', role: 'user', content: 'hi', timestamp: 1 } }], history };
  return render(<ChatView sessionId="s1" visible={true} sessionActive={true} />);
}

let requestPage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  observed.length = 0;
  mocks.dispatch = vi.fn();
  requestPage = vi.fn().mockResolvedValue({ events: [], cursor: null, hasMore: false });
  (window as any).claude = { detach: { requestTranscriptPage: requestPage } };
});
afterEach(() => cleanup());

describe('ChatView history sentinel', () => {
  it('fetches the next older page when the top sentinel comes into view', async () => {
    renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
    await vi.waitFor(() => expect(requestPage).toHaveBeenCalledTimes(1));
    expect(requestPage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      beforeCursor: { path: 'p', offset: 100, sizeAtRead: 900 },
    }));
    // It announces the request first, so a second sentinel hit can't double-fetch.
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'HISTORY_PAGE_REQUESTED', sessionId: 's1' });
    await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'HISTORY_PAGE_LOADED', sessionId: 's1' }),
    ));
  });

  it('forwards an older page’s interruption boundary to the reducer', async () => {
    requestPage.mockResolvedValue({ events: [], cursor: null, hasMore: false,
      reconcileInterrupted: true, reconcileInterruptedToolIds: ['pre-resume-tool'] });
    renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
    await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'HISTORY_PAGE_LOADED', sessionId: 's1', reconcileInterrupted: true,
      reconcileInterruptedToolIds: ['pre-resume-tool'],
    })));
  });

  it('renders no sentinel once the beginning of the conversation is on screen', () => {
    const { container } = renderWith({ cursor: null, hasMore: false, loading: false });
    expect(container.querySelector('[data-history-sentinel]')).toBeNull();
    expect(requestPage).not.toHaveBeenCalled();
  });

  it('does not fetch while a page is already in flight', () => {
    renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: true });
    expect(requestPage).not.toHaveBeenCalled();
  });

  it('a failed fetch clears loading so the next scroll can retry', async () => {
    requestPage.mockRejectedValue(new Error('nope'));
    renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
    await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'HISTORY_PAGE_FAILED', sessionId: 's1' }));
  });

  // A page that is merely not resolvable yet (a just-resumed session before its hook lands, an exited
  // process) must not be taken for the start of the conversation and drop the sentinel for good.
  describe('an unresolved page', () => {
    beforeEach(() => {
      requestPage.mockResolvedValue({ events: [], cursor: null, hasMore: false, unresolved: true });
    });

    it('is not recorded as the beginning of the conversation', async () => {
      renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
      await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'HISTORY_PAGE_FAILED', sessionId: 's1' }));
      expect(mocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'HISTORY_PAGE_LOADED' }),
      );
    });

    it('retries itself, so a conversation recovers with no gesture from the user', async () => {
      vi.useFakeTimers();
      try {
        renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(requestPage).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1000);
        expect(requestPage.mock.calls.length).toBeGreaterThan(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('backs off and gives up rather than polling forever', async () => {
      vi.useFakeTimers();
      try {
        renderWith({ cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false });
        await vi.advanceTimersByTimeAsync(120_000);
        // Bounded: a transcript that never resolves must not become a permanent
        // background poll for as long as the conversation is open.
        expect(requestPage.mock.calls.length).toBeLessThanOrEqual(10);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('the retired "See previous messages" button is gone', () => {
    const { container } = renderWith({ cursor: null, hasMore: false, loading: false });
    expect(container.textContent).not.toContain('See previous messages');
  });
});

// An older page that cannot be read says so instead of scrolling just stopping.
describe('an older page that could not be read', () => {
  const live = { cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false };
  it('says so with Try again, hides the top marker (no request loop), and Try again asks once more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    requestPage.mockRejectedValueOnce(new Error('nope')).mockResolvedValue({ events: [], cursor: null, hasMore: false });
    const { container, findByText, getByRole } = renderWith(live);
    expect(await findByText("Couldn't load earlier messages.")).toBeTruthy();
    expect(container.querySelector('[data-history-sentinel]')).toBeNull();
    expect(requestPage).toHaveBeenCalledTimes(1);
    getByRole('button', { name: 'Try again' }).click();
    await vi.waitFor(() => expect(requestPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(container.textContent).not.toContain("Couldn't load earlier messages."));
  });
  it('shows no notice when the page loads fine', async () => {
    const { container } = renderWith(live);
    await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'HISTORY_PAGE_LOADED' })));
    expect(container.textContent).not.toContain("Couldn't load earlier messages.");
  });
  it('clears the failure and restores the top marker when something else refills the history (a reconnect sets a new cursor)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    requestPage.mockRejectedValue(new Error('nope'));
    const { container, findByText, rerender } = renderWith(live);
    expect(await findByText("Couldn't load earlier messages.")).toBeTruthy();
    requestPage.mockResolvedValue({ events: [], cursor: null, hasMore: false });
    mocks.state = { ...mocks.state, history: { cursor: { path: 'p', offset: 50, sizeAtRead: 900 }, hasMore: true, loading: false } };
    rerender(<ChatView sessionId="s1" visible={true} sessionActive={true} cwd="/refilled" />); // a changed prop: ChatView is memoized
    await vi.waitFor(() => expect(container.textContent).not.toContain("Couldn't load earlier messages."));
    // the marker is back and, being in view, fetches the page from the NEW cursor
    await vi.waitFor(() => expect(requestPage).toHaveBeenLastCalledWith(expect.objectContaining({ beforeCursor: { path: 'p', offset: 50, sizeAtRead: 900 } })));
  });
});

describe('ChatView: a saved conversation that could not be loaded', () => {
  const show = (history: { failed?: boolean; retrying?: boolean }, onRetryHistory = vi.fn()) => {
    mocks.state = { ...emptySessionState(), history: { cursor: null, hasMore: false, loading: false, ...history } };
    return { onRetryHistory, ...render(<ChatView sessionId="s1" visible={true} sessionActive={true} onRetryHistory={onRetryHistory} />) };
  };

  it('says so with Try again instead of inviting a new conversation', () => {
    const r = show({ failed: true });
    expect(r.queryByText(/Start a conversation/)).toBeNull();
    expect(r.getByRole('alert').textContent).toContain("Couldn't load this conversation's messages.");
    fireEvent.click(r.getByText('Try again'));
    expect(r.onRetryHistory).toHaveBeenCalledWith('s1');
  });

  it('shows that it is loading while it tries again by itself', () => {
    const r = show({ retrying: true });
    expect(r.queryByText(/Start a conversation/)).toBeNull();
    expect(r.queryByRole('alert')).toBeNull();
    expect(r.getByText('Loading conversation…')).toBeTruthy();
  });

  it('an ordinary empty chat still invites one', () => {
    const r = show({});
    expect(r.queryByRole('alert')).toBeNull();
    expect(r.getByText(/Start a conversation/)).toBeTruthy();
  });
});
