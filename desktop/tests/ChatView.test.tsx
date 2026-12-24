// @vitest-environment jsdom
// ChatView — the chat pane, rendered against a quiescent session.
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

// App-wide contexts are stubbed. The drawer's contents are irrelevant; its pane stays open so the model
// strip's containing block needs no project fixture.
vi.mock('../src/renderer/components/SessionDrawer', () => ({ SessionDrawer: () => <div>Files</div> }));

vi.mock('../src/renderer/state/ArtifactContext', () => ({
  // ChatView reads the artifact store through narrow selectors.
  useArtifactSelector: (select: (s: any) => unknown) => select(mocks.artifact),
  useArtifactDispatch: () => vi.fn(),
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
import { ContentFindBar } from '../src/renderer/components/ContentFindBar';

// Ctrl+F's find bar is an in-flow row before the scroll container, which drops its header padding while
// open (chat-scroll--below-find-row). The artifact viewer keeps the floating card.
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

  it('Ctrl+F leaves a chat that Projects covers alone', () => {
    const cover = document.body.appendChild(document.createElement('div'));
    cover.setAttribute('data-screen-open', 'true');
    const { container } = render(<ChatView sessionId="s1" visible sessionActive />);
    ctrlF();
    expect(container.querySelector('.find-row')).toBeNull();
    cover.remove();
  });

  // The files drawer only owns Ctrl+F while it has a file to search.
  it.each([['only its file list', false, true], ['an open file', true, false]])(
    'Ctrl+F typed in a drawer showing %s', (_name, hasFile, chatOpens) => {
      const shell = document.body.appendChild(document.createElement('div'));
      shell.className = 'framed-shell';
      const pane = shell.appendChild(document.createElement('div'));
      pane.className = 'drawer-pane';
      const aside = pane.appendChild(document.createElement('aside'));
      if (hasFile) aside.setAttribute('data-find-owner', '');
      const input = aside.appendChild(document.createElement('input'));
      const { container } = render(<ChatView sessionId="s1" visible sessionActive />);
      input.focus();
      ctrlF();
      expect(container.querySelector('.find-row') !== null).toBe(chatOpens);
      shell.remove();
    });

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

// App keeps a ChatView per open session. visibility:hidden leaves them in layout (resize re-wraps every
// chat), so content-visibility is keyed on sessionActive. Keep it separate from `visible`, or the active
// pane goes content-visibility:hidden on its terminal tab and chat↔terminal reflows.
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
    // The active pane INHERITS visibility (no inline value) so an ancestor can hide the column; only 'hidden'
    // is a bug.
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

// The expand flag is app-wide but drawers are per-session: only a session with its own drawer open takes
// the expanded layout.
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

// Every open session stays mounted, so window key listeners must act only in the visible chat (ArrowUp
// would call releaseStick() in all of them, and background chats would stop following).
describe('ChatView window keys reach only the chat on screen', () => {
  // jsdom does not lay out or scroll. Jump-to-bottom shows only once the chat really moved, so fake a
  // scrollable geometry and a scrollBy that moves it and fires scroll.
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
      // No 'pointerdown': wheel scrolling is native (tests/wheel-scroll-stays-native.test.ts).
      expect(types).toContain('keydown');
      expect(types).toContain('keyup');
    } finally {
      add.mockRestore();
    }
  });
});
