// @vitest-environment jsdom
// This repo defaults vitest to the 'node' environment per-file — jsdom is
// opt-in via this docblock (must be line 1), or `document`/`window` don't exist.
//
// WHY no title/close assertions live here: the pane used to draw its own
// title/close header (the "two X's" bug — SessionDrawer already draws a top
// bar with a close button, and the pane drew a second one directly beneath
// it). It no longer takes `onClose` props or renders a close control — the
// drawer's top bar owns both now, same slot a file's name/close use. Those
// assertions live at the drawer level: tests/chat-list-drawer.test.tsx.
// This suite covers what's still the pane's own job: loading/paging/error
// states and the read-only/lane caption line.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import SessionPreviewPane from '../src/renderer/components/SessionPreviewPane';
import { COPY, previewSessionKey } from '../src/shared/chatsearch-refs';
import type { TranscriptEvent } from '../src/shared/types';
import { ev } from './helpers/transcript-events';
import { FOLD_IDLE_MS } from '../src/renderer/hooks/use-entry-folding';

// jsdom has no IntersectionObserver; this stand-in records what each instance observes, so a test can fire
// only the history sentinel's and not the fold hook's (whose callback throws on a target-less entry).
let observers: { cb: IntersectionObserverCallback; disconnected: boolean; observed: Element[] }[] = [];
class FakeIO {
  private rec: { cb: IntersectionObserverCallback; disconnected: boolean; observed: Element[] };
  constructor(cb: IntersectionObserverCallback) { this.rec = { cb, disconnected: false, observed: [] }; observers.push(this.rec); }
  observe(el: Element) { this.rec.observed.push(el); }
  unobserve(el: Element) { this.rec.observed = this.rec.observed.filter((o) => o !== el); }
  disconnect() { this.rec.disconnected = true; }
  takeRecords() { return []; }
}
function sentinelObservers() {
  const sentinel = document.querySelector('[data-history-sentinel]');
  if (!sentinel) return [];
  return observers.filter((o) => !o.disconnected && o.observed.includes(sentinel));
}
async function reachTop() {
  // Wait for the pane to start watching the sentinel (an effect after the
  // render the caller already saw), rather than assuming it has.
  await waitFor(() => expect(sentinelObservers().length).toBeGreaterThan(0));
  const live = sentinelObservers();
  act(() => { for (const o of live) o.cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); });
}

// One user turn per `n`: the user's words and the assistant's reply. Real
// transcript events, as chatsearch:read now returns them.
function turn(id: string, n: number): TranscriptEvent[] {
  const sessionId = previewSessionKey(id);
  return [
    ev('user-message', { text: `ask${n}` }, { sessionId, uuid: `u${n}`, timestamp: n }),
    ev('assistant-text', { text: `reply${n}` }, { sessionId, uuid: `a${n}`, timestamp: n }),
    ev('turn-complete', {}, { sessionId, uuid: `c${n}`, timestamp: n }),
  ];
}
const page = (id: string, ns: number[], before: number | null) => ({
  ok: true, events: ns.flatMap((n) => turn(id, n)),
  cursor: before === null ? null : { path: '/x.jsonl', offset: before, sizeAtRead: 1 },
  hasMore: before !== null,
});

// A title most tests don't care about — the pane takes it as a required prop.
const TITLE = 'A conversation';
beforeEach(() => {
  observers = [];
  (globalThis as any).IntersectionObserver = FakeIO;
  (window as any).claude = { chatsearch: { read: vi.fn() } };
});
afterEach(() => {
  cleanup();
  delete (globalThis as any).IntersectionObserver;
  // WHY: the folding tests below flip to fake timers to drive the fold-idle
  // debounce; restore real ones unconditionally so later tests in this file
  // (and later files, since vitest's timer mock is global) never inherit them.
  vi.useRealTimers();
});

describe('SessionPreviewPane', () => {
  it('draws the newest page with the chat\'s own bubbles, and loads the older page when the reader reaches the top', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [58, 59], 500));
    const { container } = render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText('ask59')).toBeTruthy();
    expect(screen.getByText('reply59')).toBeTruthy();
    // The chat's own components, not a lookalike: theme packs style these hooks.
    expect(container.querySelectorAll('.user-bubble')).toHaveLength(2);
    expect(container.querySelector('.assistant-bubble')).toBeTruthy();
    expect((window as any).claude.chatsearch.read).toHaveBeenCalledWith({ provider: 'claude', id: 'abc' });

    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [56, 57], null));
    await reachTop();
    await waitFor(() => expect(screen.getByText('ask56')).toBeTruthy());
    expect((window as any).claude.chatsearch.read).toHaveBeenLastCalledWith({ provider: 'claude', id: 'abc', before: 500 });
    // Older above newer, as in the chat.
    const asks = [...container.querySelectorAll('.user-bubble')].map((b) => b.textContent);
    expect(asks.map((t) => t?.match(/ask\d\d/)?.[0])).toEqual(['ask56', 'ask57', 'ask58', 'ask59']);
    // The beginning of the conversation: nothing left to page.
    expect(container.querySelector('[data-history-sentinel]')).toBeNull();
  });

  // Case (a) — docs/error-message-standards.md: the backend gave a real
  // reason, so it's shown verbatim, paired with Retry, and nothing is
  // invented on top of it.
  it('surfaces the real error verbatim with a Retry', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce({ ok: false, error: 'EACCES: permission denied, open /x.jsonl' });
    render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText(/EACCES: permission denied/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Report bug' })).toBeNull();
  });

  // Case (b): chatsearch:read answered { ok: false } with no `error`. The
  // honest answer is the general two-action card, never an invented cause
  // (the ast-grep rule no-hardcoded-error-fallback guards the same line).
  it('a failure with no error string shows the general card, not a fabricated cause', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce({ ok: false });
    render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText(COPY.errReadUnknownTitle)).toBeTruthy();
    expect(screen.getByText(COPY.errReadUnknownExplainer)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Diagnose with the assistant' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  // The drawer reuses the pane for a second conversation before the first
  // one's read resolves; a late answer for the FIRST must never land.
  it('a late response for a superseded conversation never overwrites the one now on screen', async () => {
    let resolveFirst!: (v: any) => void;
    (window as any).claude.chatsearch.read.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res; }));
    const { rerender } = render(<SessionPreviewPane provider="claude" id="first" title="First" />);
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('second', [10], null));
    rerender(<SessionPreviewPane provider="claude" id="second" title="Second" />);
    expect(await screen.findByText('ask10')).toBeTruthy();
    await act(async () => { resolveFirst(page('first', [99], null)); });
    expect(screen.queryByText('ask99')).toBeNull();
    expect(screen.getByText('ask10')).toBeTruthy();
  });

  it('a first-load failure shows the full-pane error and no messages', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce({ ok: false, error: 'ENOENT: no such file, open /y.jsonl' });
    const { container } = render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText(/ENOENT: no such file/)).toBeTruthy();
    expect(container.querySelector('.user-bubble')).toBeNull();
  });

  // A failed older page is non-destructive: what is on screen stays, the error
  // shows at the top, and Retry asks for the SAME older page.
  it('a failed older page keeps the loaded messages and Retry asks for that same page', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [58, 59], 500));
    render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText('ask59')).toBeTruthy();

    (window as any).claude.chatsearch.read.mockResolvedValueOnce({ ok: false, error: 'ETIMEDOUT reading older page' });
    await reachTop();
    expect(await screen.findByText(/ETIMEDOUT reading older page/)).toBeTruthy();
    expect(screen.getByText('ask58')).toBeTruthy();
    // No paging while the error shows — the top is still in view, and
    // re-arming would retry in a loop. (The fold hook's own, unrelated
    // observer stays live regardless — this checks the SENTINEL specifically.)
    expect(sentinelObservers()).toHaveLength(0);

    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [56, 57], null));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('ask56')).toBeTruthy());
    expect((window as any).claude.chatsearch.read).toHaveBeenLastCalledWith({ provider: 'claude', id: 'abc', before: 500 });
    expect(screen.getByText('ask59')).toBeTruthy();
  });

  it('a failed older page with no error string shows the general card', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [58, 59], 500));
    render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText('ask59')).toBeTruthy();
    (window as any).claude.chatsearch.read.mockResolvedValueOnce({ ok: false });
    await reachTop();
    expect(await screen.findByText(COPY.errReadUnknownTitle)).toBeTruthy();
    expect(screen.getByText('ask58')).toBeTruthy();
  });

  // A3: the right-click "Ask about this" scaffold (build-menu.ts) reads the
  // conversation's id and title off the transcript container.
  it('stamps the title prop and id onto the transcript, for the right-click scaffold to read', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [1], null));
    const { container } = render(<SessionPreviewPane provider="claude" id="abc" title="Debugging sync" />);
    await screen.findByText('ask1');
    expect(container.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-id')).toBe('abc');
    expect(container.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-title')).toBe('Debugging sync');
  });

  it('stamps an empty title as-is for an untitled conversation', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [1], null));
    const { container } = render(<SessionPreviewPane provider="claude" id="abc" title="" />);
    await screen.findByText('ask1');
    expect(container.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-title')).toBe('');
  });
});

// `hasMore: false` means the sentinel observes nothing, so the only observer is the fold hook's. 30 turns
// make 60 timeline entries.
const bigPage = (id: string, turns: number) =>
  page(id, Array.from({ length: turns }, (_, i) => i + 1), null);

// An IntersectionObserver stub exposing callback and elements, to fire a REAL fold.
class FoldIO {
  static instances: FoldIO[] = [];
  cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  observed: Element[] = [];
  constructor(cb: FoldIO['cb']) { this.cb = cb; FoldIO.instances.push(this); }
  observe(el: Element) { this.observed.push(el); }
  unobserve(el: Element) { this.observed = this.observed.filter((o) => o !== el); }
  disconnect() { this.observed = []; }
  takeRecords() { return []; }
}

describe('PreviewTimeline folding', () => {
  beforeEach(() => { FoldIO.instances = []; });

  // (a) alone is a lookalike — it passes with the attribute wired up and
  // nothing ever folded. Kept anyway because it pins the registration key
  // every entry must carry for folding to be able to find it at all.
  it('gives every timeline entry a data-entry-key, the fold hook\'s registration key', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(bigPage('fold-a', 30));
    const { container } = render(<SessionPreviewPane provider="claude" id="fold-a" title={TITLE} />);
    await screen.findByText('ask30');

    const entries = container.querySelectorAll('.timeline-entry');
    expect(entries.length).toBe(60);
    for (const el of entries) {
      expect(el.getAttribute('data-entry-key')).toBeTruthy();
    }
  });

  it('folds an entry the observer reports out of view into a same-height, contentless spacer, while an intersecting entry keeps its content', async () => {
    (globalThis as any).IntersectionObserver = FoldIO;
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(bigPage('fold-b', 30));
    const { container } = render(<SessionPreviewPane provider="claude" id="fold-b" title={TITLE} />);
    await screen.findByText('ask30');

    // hasMore is false for this page, so the fold hook's observer is the only
    // one built — see the comment on bigPage above.
    expect(FoldIO.instances).toHaveLength(1);
    const io = FoldIO.instances[0];

    const entryEls = [...container.querySelectorAll<HTMLElement>('.timeline-entry[data-entry-key]')];
    const target = entryEls[0];
    const kept = entryEls[1];
    const targetText = target.textContent;
    // The hook refuses to fold a 0-height entry and jsdom measures 0, so offsetHeight is stubbed.
    Object.defineProperty(target, 'offsetHeight', { get: () => 240, configurable: true });

    vi.useFakeTimers();
    // Reports `target` out of view; `kept` is never reported, so it stays
    // intersecting (the hook's default) and must never fold.
    act(() => { io.cb([{ target, isIntersecting: false }]); });
    // Folding waits for scrolling to go IDLE before it commits (FOLD_IDLE_MS) —
    // advance past exactly that settle delay.
    await act(async () => { await vi.advanceTimersByTimeAsync(FOLD_IDLE_MS); });

    expect(target.style.height).toBe('240px');
    expect(target.children.length).toBe(0);
    expect(target.textContent).toBe('');
    expect(targetText).not.toBe('');

    expect(kept.style.height).toBe('');
    expect(kept.children.length).toBeGreaterThan(0);
  });
});

// Room reserved under a card floating over the pane. jsdom lays nothing out, so height and scroll are
// driven by hand, padding counting toward scroll height and scrollTop clamped as a browser does.
describe('SessionPreviewPane room under a floating card', () => {
  const layout = { natural: 300, client: 600 };
  const CARD = 64;
  const proto = HTMLElement.prototype as any;
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const reads = { scrollHeight: 0, clientHeight: 0 };
  const tops = new WeakMap<HTMLElement, number>();
  const isScroller = (el: HTMLElement) => el.classList.contains('overflow-y-auto');
  const height = (el: HTMLElement) => Math.max(layout.client, layout.natural + (el.style.paddingTop ? CARD : 0));
  let resizeObservers: { cb: ResizeObserverCallback; disconnected: boolean }[] = [];
  let savedRO: typeof ResizeObserver;
  beforeEach(() => {
    layout.natural = 300; layout.client = 600; reads.scrollHeight = 0; reads.clientHeight = 0;
    for (const k of ['clientHeight', 'scrollHeight', 'scrollTop']) saved[k] = Object.getOwnPropertyDescriptor(proto, k) ?? Object.getOwnPropertyDescriptor(Element.prototype, k);
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get(this: HTMLElement) { if (!isScroller(this)) return 0; reads.clientHeight++; return layout.client; } });
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get(this: HTMLElement) { if (!isScroller(this)) return 0; reads.scrollHeight++; return height(this); } });
    Object.defineProperty(proto, 'scrollTop', { configurable: true,
      get(this: HTMLElement) { return Math.min(tops.get(this) ?? 0, Math.max(0, height(this) - layout.client)); },
      set(this: HTMLElement, v: number) { tops.set(this, Math.max(0, v)); } });
    resizeObservers = [];
    savedRO = window.ResizeObserver;
    window.ResizeObserver = class {
      private rec: { cb: ResizeObserverCallback; disconnected: boolean };
      constructor(cb: ResizeObserverCallback) { this.rec = { cb, disconnected: false }; resizeObservers.push(this.rec); }
      observe() {} unobserve() {} disconnect() { this.rec.disconnected = true; }
    } as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    cleanup();
    for (const [k, d] of Object.entries(saved)) { delete proto[k]; if (d && Object.getOwnPropertyDescriptor(Element.prototype, k) !== d) Object.defineProperty(proto, k, d); }
    window.ResizeObserver = savedRO;
  });
  const resized = () => act(() => { for (const o of resizeObservers) if (!o.disconnected) o.cb([], {} as ResizeObserver); });
  const scroller = (c: HTMLElement) => c.querySelector('.overflow-y-auto') as HTMLElement;

  it('with nothing floating over it, reads no layout beyond the one jump to the newest message', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [1], null));
    render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} />);
    expect(await screen.findByText('ask1')).toBeTruthy();
    expect(reads.clientHeight).toBe(0);
    expect(reads.scrollHeight).toBe(1);   // the jump to the newest message, as before the room existed
  });

  it('a hidden pane builds no resize observer and measures nothing, then fits once when it is shown', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [1], null));
    const { container, rerender } = render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} topInset={CARD} active={false} />);
    expect(await screen.findByText('ask1')).toBeTruthy();
    expect(resizeObservers).toHaveLength(0);
    expect(reads.clientHeight).toBe(0);
    expect(scroller(container).hasAttribute('data-top-reserved')).toBe(false);
    rerender(<SessionPreviewPane provider="claude" id="abc" title={TITLE} topInset={CARD} active />);
    expect(scroller(container).hasAttribute('data-top-reserved')).toBe(true);
    expect(resizeObservers.filter((o) => !o.disconnected)).toHaveLength(1);
    // Hidden again: the observer goes.
    rerender(<SessionPreviewPane provider="claude" id="abc" title={TITLE} topInset={CARD} active={false} />);
    expect(resizeObservers.filter((o) => !o.disconnected)).toHaveLength(0);
  });

  it('a short conversation that stopped fitting and fits again ends at the top, its caption below the card', async () => {
    (window as any).claude.chatsearch.read.mockResolvedValueOnce(page('abc', [1], null));
    const { container } = render(<SessionPreviewPane provider="claude" id="abc" title={TITLE} topInset={CARD} />);
    expect(await screen.findByText('ask1')).toBeTruthy();
    const el = scroller(container);
    expect(el.hasAttribute('data-top-reserved')).toBe(true);
    layout.client = 250;                       // the window shrinks: it no longer fits, the room goes
    resized();
    expect(el.hasAttribute('data-top-reserved')).toBe(false);
    expect(el.scrollTop).toBe(50);             // held at the newest message
    // Grows back to just past the content: the room returns without scrolling to the bottom.
    layout.client = 310;
    resized();
    expect(el.hasAttribute('data-top-reserved')).toBe(true);
    expect(el.scrollTop).toBe(0);
  });
});

describe('a chat whose messages are still being copied here', () => {
  afterEach(() => { vi.useRealTimers(); });
  const read = () => (window as any).claude.chatsearch.read as ReturnType<typeof vi.fn>;
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('fills in by itself once they arrive, and stops asking', async () => {
    vi.useFakeTimers();
    read().mockResolvedValue({ ok: false, error: COPY.meshArriving });
    render(<SessionPreviewPane provider="claude" id="c1" title={TITLE} />);
    await tick(0);
    expect(screen.getByText(new RegExp(COPY.meshArriving))).toBeTruthy();
    await tick(2000);
    expect(screen.queryByText(COPY.loading)).toBeNull();
    read().mockResolvedValue(page('c1', [1], null));
    await tick(2000);
    expect(screen.getByText('reply1')).toBeTruthy();
    const asked = read().mock.calls.length;
    await tick(6000);
    expect(read().mock.calls.length).toBe(asked);
  });

  it('asks nothing while the pane is hidden, and nothing after any other failure', async () => {
    vi.useFakeTimers();
    read().mockResolvedValue({ ok: false, error: COPY.meshArriving });
    const view = render(<SessionPreviewPane provider="claude" id="c1" title={TITLE} active={false} />);
    await tick(6000);
    expect(read().mock.calls.length).toBe(1);
    view.unmount();
    read().mockClear();
    read().mockResolvedValue({ ok: false, error: 'disk is full' });
    render(<SessionPreviewPane provider="claude" id="c2" title={TITLE} />);
    await tick(6000);
    expect(read().mock.calls.length).toBe(1);
  });
});
