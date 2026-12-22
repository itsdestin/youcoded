// @vitest-environment jsdom
// ChatView — the chat pane, rendered against a quiescent session.
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, screen, waitFor } from '@testing-library/react';

// A quiescent session — every field ChatView reads, at its empty value.
const mocks = vi.hoisted(() => ({
  state: {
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
  },
  artifact: { drawerOpenBySession: {} as Record<string, boolean>, drawerExpanded: false },
}));

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => vi.fn(),
}));

// ChatView pulls several app-wide contexts it would normally get from App.
// These tests only care about the pane itself, so they are stubbed rather
// than provided for real.
// The drawer's contents are unrelated; keep its pane open without needing a
// project/artifact fixture just to test the model strip's containing block.
vi.mock('../src/renderer/components/SessionDrawer', () => ({ SessionDrawer: () => <div>Files</div> }));

vi.mock('../src/renderer/state/ArtifactContext', () => ({
  // ChatView reads the artifact store through narrow selectors (perf, 2026-09-23).
  useArtifactSelector: (select: (s: any) => unknown) => select(mocks.artifact),
  useArtifactDispatch: () => vi.fn(),
  useArtifactStoreOptional: () => null,
}));

// jsdom ships no IntersectionObserver; ChatView constructs one for its
// visible-bubble blur optimisation.
if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
}

import ChatView from '../src/renderer/components/ChatView';
import { resetNotifyStoresForTest, takeNewNotifies } from '../src/renderer/state/notify-seen';
import { ContentFindBar } from '../src/renderer/components/ContentFindBar';

// The chat's Ctrl+F find bar gets its own ROW above the messages, like a
// browser's, instead of a card floating over the first user message. The row
// is an in-flow sibling right before the scroll container inside .chat-pane;
// while it is open the scroll container drops its header-clearing padding
// (chat-scroll--below-find-row) because the content now starts under the row,
// not under the header. The artifact viewer keeps the floating card
// (ContentFindBar's default layout) — untouched.
const ctrlF = () => fireEvent.keyDown(window, { key: 'f', ctrlKey: true });

describe('chat session DOM identity', () => {
  it('labels the owning pane independently of strip overflow and keeps its scroller inside', () => {
    const { container } = render(<ChatView sessionId="session-overflow-id" visible sessionActive />);
    const root = container.querySelector('[data-chat-session-id="session-overflow-id"]');
    expect(root).toBeTruthy();
    expect(root?.getAttribute('aria-hidden')).toBeNull();
    expect(root?.querySelector('.chat-scroll')).toBeTruthy();
  });
});

describe('model status placement', () => {
  beforeEach(() => { cleanup(); mocks.artifact.drawerOpenBySession = {}; });

  it('keeps the local-model floater within the chat column even with a drawer', () => {
    mocks.artifact.drawerOpenBySession.s1 = true;
    // The demo strip shows only inside the workbench (?modelLoading=1).
    const before = location.href;
    window.history.replaceState(null, '', '/?mode=workbench&modelLoading=1');
    const { container } = render(<ChatView sessionId="s1" visible sessionActive modelLoadingDemo />);
    window.history.replaceState(null, '', before);
    expect(container.querySelector('.drawer-pane')).toBeTruthy();
    const model = container.querySelector('.model-status-strip') as HTMLElement;
    expect(model).toBeTruthy();
    expect(model.parentElement?.classList.contains('chat-pane')).toBe(true);
    expect(model.className).toContain('inset-x-3');
    expect(model.className).not.toContain('w-[min(');
    delete mocks.artifact.drawerOpenBySession.s1;
  });
});

describe('chat find bar row', () => {
  beforeEach(() => cleanup());

  it('Ctrl+F opens the bar as an in-flow row directly above the scroll container', () => {
    const { container } = render(<ChatView sessionId="s1" visible sessionActive />);
    expect(container.querySelector('.find-row')).toBeNull();
    ctrlF();
    const row = container.querySelector('.chat-pane > .find-row');
    expect(row).toBeTruthy();
    // Not the floating card: in flow, no absolute positioning.
    expect(row!.className).not.toMatch(/\babsolute\b/);
    // Sits immediately before the scroll container so the messages shift down
    // by exactly the row's height.
    const scroll = container.querySelector('.chat-scroll');
    expect(row!.nextElementSibling).toBe(scroll);
    expect(scroll!.className).toContain('chat-scroll--below-find-row');
    // The scroller takes the remaining height rather than 100% of the pane.
    expect(scroll!.className).toContain('flex-1');
    expect(scroll!.className).not.toMatch(/\bh-full\b/);
    // Focus lands in the field, ready to type.
    expect(document.activeElement).toBe(screen.getByLabelText('Find in chat'));
  });

  it('Escape closes the row and the scroll container gets its header padding back', () => {
    const { container } = render(<ChatView sessionId="s1" visible sessionActive />);
    ctrlF();
    const input = screen.getByLabelText('Find in chat');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(container.querySelector('.find-row')).toBeNull();
    expect(container.querySelector('.chat-scroll')!.className).not.toContain('chat-scroll--below-find-row');
  });

  it('Enter / Shift+Enter stay inside the field (navigation, not a close or submit)', () => {
    const onClose = vi.fn();
    const { container } = render(<ChatView sessionId="s1" visible sessionActive />);
    ctrlF();
    const input = screen.getByLabelText('Find in chat');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(container.querySelector('.find-row')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Previous (Shift+Enter)')).toBeTruthy();
    expect(screen.getByLabelText('Next (Enter)')).toBeTruthy();
    expect(screen.getByLabelText('Close (Esc)')).toBeTruthy();
  });

  it('ContentFindBar still floats by default (the artifact viewer is untouched)', () => {
    const ref = { current: document.createElement('div') };
    const { container } = render(
      <ContentFindBar containerRef={ref} onClose={() => {}} resetKey="a" />,
    );
    const bar = container.firstElementChild!;
    expect(bar.className).toMatch(/\babsolute\b/);
    expect(bar.className).not.toContain('find-row');
  });
});

// App renders a ChatView for EVERY open session and used to hide the inactive
// ones with visibility:hidden, which does NOT take an element out of layout.
// Every window-resize tick therefore re-wrapped every open conversation —
// measured at 117ms per resize step with 6 populated sessions (13 long tasks),
// which presents as the window content freezing and then snapping to its new
// size.
//
// The fix keys content-visibility on sessionActive. The two axes MUST stay
// separate: folding this back into `visible` would put the active session's
// chat pane into content-visibility:hidden whenever its terminal tab is
// showing, reintroducing the chat↔terminal reflow that the visibility+opacity
// approach was written to fix in the first place.
/** The absolutely-positioned pane root ChatView returns. */
function paneRoot(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('div[style*="position: absolute"]');
  if (!el) throw new Error('ChatView pane root not found');
  return el;
}

function renderPane(props: { visible: boolean; sessionActive: boolean }) {
  // Containment applies to a retained, previously visited pane; a never-active
  // chat is now deferred entirely and has its own mount-budget regression.
  const { container, rerender } = render(<ChatView sessionId="s1" visible sessionActive />);
  rerender(<ChatView sessionId="s1" visible={props.visible} sessionActive={props.sessionActive} />);
  return paneRoot(container).style;
}

describe('ChatView pane layout containment', () => {
  it('takes an INACTIVE session out of layout', () => {
    const style = renderPane({ visible: false, sessionActive: false });
    expect(style.contentVisibility).toBe('hidden');
  });

  it('keeps the ACTIVE session in layout', () => {
    const style = renderPane({ visible: true, sessionActive: true });
    expect(style.contentVisibility).toBe('visible');
    // Not 'visible': the active pane INHERITS visibility (no inline value), so
    // an ancestor can hide the whole chat column under a floating-chrome
    // screen (App's data-screen-open, 2026-09-17). Only 'hidden' is a bug here.
    expect(style.visibility).not.toBe('hidden');
  });

  it('keeps the active session IN layout while its terminal tab is showing', () => {
    // This is the case that must not regress: the chat↔terminal toggle stays
    // on the visibility path so the toggle causes no reflow and focus/IME
    // survive it. content-visibility must NOT follow `visible` here.
    const style = renderPane({ visible: false, sessionActive: true });
    expect(style.contentVisibility).toBe('visible');
    expect(style.visibility).toBe('hidden');
  });
});

// The expand flag is app-wide but the drawer is per-session. Expanding in one
// session used to hide the chat of every other session (Destin, 2026-09-19):
// only a session whose own drawer is open may take the expanded layout.
describe('ChatView expanded drawer', () => {
  function shellClass(open: Record<string, boolean>) {
    mocks.artifact.drawerOpenBySession = open;
    mocks.artifact.drawerExpanded = true;
    try {
      // visible=false: the drawer's CONTENTS only mount when visible, and
      // this test is about the shell's layout class, which is computed either way.
      const { container } = render(<ChatView sessionId="s1" visible={false} sessionActive />);
      return container.querySelector('.framed-shell')!.className;
    } finally {
      mocks.artifact.drawerOpenBySession = {};
      mocks.artifact.drawerExpanded = false;
    }
  }

  it('does not expand a session whose drawer is closed', () => {
    expect(shellClass({ other: true })).not.toContain('drawer-expanded');
  });

  it('expands the session whose drawer is open', () => {
    expect(shellClass({ s1: true })).toContain('drawer-expanded');
  });
});

// Every open session keeps its ChatView mounted; only the one on screen gets
// `visible`. Window-level listeners registered regardless of that ran once per
// open chat on every key — and ArrowUp called releaseStick() in EVERY chat, so
// a background conversation stopped following its newest message because the
// user scrolled a different one.
describe('ChatView window keys reach only the chat on screen', () => {
  // jsdom neither lays out nor scrolls. The Jump-to-bottom button only appears
  // once the chat has REALLY moved away from the bottom (an un-pin that moves
  // nothing must not flash it), so give the scroller a scrollable geometry and a
  // scrollBy that moves it and fires the scroll event, as a browser does.
  const proto = HTMLElement.prototype as any;
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  beforeEach(() => {
    for (const k of ['scrollBy', 'scrollHeight', 'clientHeight', 'scrollTop']) saved[k] = Object.getOwnPropertyDescriptor(proto, k);
    const tops = new WeakMap<HTMLElement, number>();
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get() { return 2000; } });
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get() { return 500; } });
    Object.defineProperty(proto, 'scrollTop', {
      configurable: true,
      get() { return tops.get(this) ?? 1500; },
      set(v: number) {
        const next = Math.max(0, Math.min(v, 1500));
        if (next === (tops.get(this) ?? 1500)) return;
        tops.set(this, next);
        this.dispatchEvent(new Event('scroll'));
      },
    });
    proto.scrollBy = function scrollBy(o: { top?: number }) { this.scrollTop += o.top ?? 0; };
  });
  afterEach(() => {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(proto, k, d); else delete proto[k];
    }
  });

  it('ArrowUp un-pins the chat on screen (shows Jump to bottom)', async () => {
    render(<ChatView sessionId="s1" visible sessionActive />);
    // Held key: 20 + 40 + 60 px. One 20px tap stays inside the re-arm distance.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(window, { key: 'ArrowUp' });
    await waitFor(() => expect(screen.queryByText('Jump to bottom')).not.toBeNull());
  });

  it('after a quote-chip jump, End back to the bottom follows new messages again', async () => {
    const view = render(<ChatView sessionId="s1" visible sessionActive />);
    const scroller = view.container.querySelector('.chat-scroll') as HTMLElement;
    // The chip's jump: holds the place (the button shows at once) and scrolls a little way up.
    fireEvent(window, new CustomEvent('youcoded:jump-to-ref', { detail: { ref: { kind: 'chat' } } }));
    scroller.scrollTop = 1490;
    await waitFor(() => expect(screen.queryByText('Jump to bottom')).not.toBeNull());
    // End scrolls natively (no wheel): ChatView must report it as a hand scroll.
    fireEvent.keyDown(window, { key: 'End' });
    scroller.scrollTop = 1500;
    await waitFor(() => expect(screen.queryByText('Jump to bottom')).toBeNull());
  });

  it('ArrowUp leaves a hidden chat pinned to its newest message', async () => {
    render(<ChatView sessionId="s1" visible={false} sessionActive={false} />);
    for (let i = 0; i < 3; i++) fireEvent.keyDown(window, { key: 'ArrowUp' });
    // settle: the visible-chat test above shows the button within a frame.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Jump to bottom')).toBeNull();
  });

  it('a hidden chat registers no window key or pointer listeners of its own', () => {
    const add = vi.spyOn(window, 'addEventListener');
    try {
      render(<ChatView sessionId="s1" visible={false} sessionActive={false} />);
      const windowInput = add.mock.calls
        .map(([type]) => type)
        .filter((type) => type === 'keydown' || type === 'keyup' || type === 'pointerdown');
      expect(windowInput).toEqual([]);
    } finally {
      add.mockRestore();
    }
  });

  it('the chat on screen does register them (so the test above can fail)', () => {
    const add = vi.spyOn(window, 'addEventListener');
    try {
      render(<ChatView sessionId="s1" visible sessionActive />);
      const types = add.mock.calls.map(([type]) => type);
      // WHY no 'pointerdown' (2026-09-29): its only window listener was the
      // homemade scroll glide's click-to-cancel, removed when wheel scrolling
      // went back to the browser (tests/wheel-scroll-stays-native.test.ts).
      expect(types).toContain('keydown');
      expect(types).toContain('keyup');
    } finally {
      add.mockRestore();
    }
  });
});

describe('a notification that arrives in the chat', () => {
  const message = { kind: 'user', message: { id: 'u1', role: 'user', content: 'go', timestamp: 1 } };
  const quiet = mocks.state;
  let focused = true;
  beforeEach(() => {
    cleanup();
    // WHY a storage of its own: "seen" is remembered there, and whether the test page has one at all depends on the Node version.
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
    resetNotifyStoresForTest(); takeNewNotifies({ s1: { newNotify: 'n1' } }); focused = true; vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  });
  afterEach(() => { mocks.state = quiet; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  // "Jump to notification" is offered only for one that is new to the person.
  const isNew = () => screen.queryByText('Jump to notification') !== null;
  const arrive = (visible: boolean, before: any[] = [message]) => {
    const at = (o: object) => { mocks.state = { ...quiet, isThinking: true, timeline: before, ...o } as any; };
    at({});
    const view = render(<ChatView sessionId="s1" visible={visible} sessionActive model="a" />);
    at({ timeline: [message], latestNotify: { toolUseId: 'n1', needsAnswer: false } });
    view.rerender(<ChatView sessionId="s1" visible={visible} sessionActive model="b" />);
    view.rerender(<ChatView sessionId="s1" visible sessionActive model="c" />);
  };
  it('is already seen when the chat is open and in front', () => { arrive(true); expect(isNew()).toBe(false); });
  it('is new when another chat is open', () => { arrive(false); expect(isNew()).toBe(true); });
  it('is new when another app is in front', () => { focused = false; arrive(true); expect(isNew()).toBe(true); });
  it('is new when the chat was only now opened and filled', () => { arrive(true, []); expect(isNew()).toBe(true); });
});
