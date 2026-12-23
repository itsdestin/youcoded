// @vitest-environment jsdom
// The main chat screen as a person meets it: what the scrolling conversation draws, how it
// pages in older messages without yanking the reader, which notices and status cards show, and
// how little work a session switch causes. ONE mount helper renders the real ChatView; only its
// data sources (chat state, artifact store, scroll helper, browser observers) are stand-ins.
import { useCallback, useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act, screen, fireEvent, within } from '@testing-library/react';
import { Tooltip } from '../src/renderer/components/ui/Tooltip';
import { archivedTooltip } from '../src/renderer/state/archive-boundary';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

const m = vi.hoisted(() => ({
  state: {} as any,
  dispatch: vi.fn(),
  renders: {} as Record<string, number>,
  artifactActions: [] as any[],
  stick: vi.fn(),
  io: 'idle' as 'idle' | 'fire',          // 'fire' = every observed element is already in view
  resizers: new Set<{ cb: () => void }>(),
  layout: null as null | ((el: Element) => number | { top: number; height: number } | undefined),
}));

vi.mock('../src/renderer/state/chat-context', async (importOriginal) => {
  // Cards read the store directly; a real empty one answers "nothing running" as the app does.
  const real = await importOriginal<any>();
  const store = real.createChatStore();
  return {
    useChatState: (id: string) => { m.renders[id] = (m.renders[id] ?? 0) + 1; return m.state; },
    useChatDispatch: () => m.dispatch,
    useChatStore: () => store,
  };
});
vi.mock('../src/renderer/state/ArtifactContext', async (importOriginal) => {
  const real = await importOriginal<any>();
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  return {
    ...real,
    useArtifactSelector: (select: (s: any) => unknown) => select(state),
    useArtifactStoreOptional: () => null,
    useArtifactDispatch: () => (a: any) => { m.artifactActions.push(a); },
  };
});
vi.mock('../src/renderer/components/SessionDrawer', () => ({ SessionDrawer: () => <div /> }));
vi.mock('../src/renderer/components/MarkdownContent', () => ({ default: ({ content }: { content: string }) => <div>{content}</div> }));
// WHY a stand-in: the real helper scrolls by itself; the scroll tests want to see only what ChatView asks of it.
vi.mock('../src/renderer/hooks/use-stick-to-bottom', () => ({
  useStickToBottom: () => ({ atBottom: false, stickRef: { current: false }, scrollToBottom: vi.fn(), stickToBottom: m.stick,
    jumpToBottom: vi.fn(), releaseStick: vi.fn(), holdPosition: vi.fn(), noteUserScroll: vi.fn() }),
}));
// The real Tooltip, counted: only archived entries may pay for one.
vi.mock('../src/renderer/components/ui/Tooltip', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/components/ui/Tooltip')>();
  return { ...real, Tooltip: vi.fn(real.Tooltip) };
});

(globalThis as any).IntersectionObserver = class {
  constructor(private cb: (e: any[]) => void) {}
  observe(el: Element) { if (m.io === 'fire') this.cb([{ isIntersecting: true, target: el }]); }
  unobserve() {} disconnect() {} takeRecords() { return []; }
};
(globalThis as any).ResizeObserver = class {
  constructor(public cb: () => void) {}
  observe() { m.resizers.add(this); }
  unobserve() {} disconnect() { m.resizers.delete(this); }
};
const fireResize = () => act(async () => { for (const ro of [...m.resizers]) ro.cb(); });
// jsdom has no layout: tests that care supply one through m.layout (element -> top, or {top, height}).
const realRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function (this: Element) {
  const got = m.layout?.(this);
  if (got === undefined) return realRect.call(this);
  const { top, height } = typeof got === 'number' ? { top: got, height: 40 } : got;
  return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} } as DOMRect;
};

import ChatView, { UnmemoizedChatView } from '../src/renderer/components/ChatView';

// ---- the one mount helper ----------------------------------------------------------------
const sess = (o: Record<string, unknown> = {}) => ({
  timeline: [] as any[], queuedMessages: [] as any[], toolCalls: new Map(), toolGroups: new Map(), assistantTurns: new Map(), activeTurnToolIds: new Set(),
  isThinking: false, promptProcessing: null, attentionState: 'ok', errorMessage: null, stallWarning: null, lastActivityAt: 0, lastOutputAt: 0,
  modelState: 'idle', modelInfo: null, modelLoadedBytes: 0, modelEverResident: false,
  history: { cursor: null, hasMore: false, loading: false }, ...o,
});
/** Show a chat. `update` delivers new state the way the store would (the unmemoised view re-renders on it). */
function open(state: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
  m.state = sess(state);
  const el = () => <UnmemoizedChatView sessionId="s1" visible sessionActive {...props} />;
  const r = render(el());
  return {
    ...r,
    update(next: Record<string, unknown>, nextProps: Record<string, unknown> = {}) { m.state = sess(next); props = { ...props, ...nextProps }; r.rerender(el()); },
    scroller: () => r.container.querySelector('.chat-scroll') as HTMLElement,
    rows: () => [...r.container.querySelectorAll('.timeline-entry')] as HTMLElement[],
    entry: (key: string) => r.container.querySelector<HTMLElement>(`[data-entry-key="${key}"]`)!,
  };
}
const userEntry = (id: string) => ({ kind: 'user', message: { id, role: 'user', content: id, timestamp: 1 } });
const turnOf = (id: string, over: Record<string, unknown> = {}) => ({ id, segments: [{ type: 'text', content: `text of ${id}`, messageId: `${id}-m`, partId: 'p1' }], timestamp: 1000, stopReason: null, model: null, usage: null, anthropicRequestId: null, ...over });
const live = { cursor: { path: 'p', offset: 100, sizeAtRead: 900 }, hasMore: true, loading: false };

let requestPage: ReturnType<typeof vi.fn>;
beforeEach(() => {
  m.dispatch = vi.fn(); m.stick = vi.fn(); m.renders = {}; m.artifactActions = []; m.io = 'idle'; m.layout = null;
  requestPage = vi.fn().mockResolvedValue({ events: [], cursor: null, hasMore: false });
  (window as any).claude = { detach: { requestTranscriptPage: requestPage }, models: { load: vi.fn(async () => ({ ok: true })) } };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); resizeReset(); vi.useRealTimers(); vi.restoreAllMocks(); delete (window as any).claude; (Tooltip as any).mockClear(); });
function resizeReset() { m.resizers.clear(); }

// ---- what the conversation draws -----------------------------------------------------------
describe('what the conversation draws', () => {
  it.each([['empty_response', true], ['end_turn', false], [null, false]])(
    'a step with nothing in it (%s) shows a status line only when it ended empty', (stopReason, shown) => {
      // WHY: the empty-step footer once never appeared because the timeline dropped segment-less turns before they mounted.
      const v = open({ timeline: [{ kind: 'assistant-turn', turnId: 't' }], assistantTurns: new Map([['t', turnOf('t', { segments: [], stopReason })]]) });
      const status = v.container.querySelector('[role="status"]');
      expect(status !== null).toBe(shown);
      if (shown) expect(status!.textContent).toMatch(/empty/i);
    });

  it('a long conversation draws only its newest entries (older ones are height-holding spacers); a short one is drawn whole', () => {
    // An 800px window at the bottom of a column of 100px rows, since jsdom has no layout.
    m.layout = (el) => el.classList.contains('chat-scroll') ? { top: 0, height: 800 }
      : el.classList.contains('timeline-entry') ? { top: 800 - (() => { const all = [...el.parentElement!.querySelectorAll('.timeline-entry')]; return (all.length - all.indexOf(el)) * 100; })(), height: 100 } : undefined;
    const chat = (n: number) => {
      const timeline: any[] = []; const assistantTurns = new Map<string, any>();
      for (let i = 0; i < n; i++) {
        timeline.push(userEntry(`question ${i}`), { kind: 'assistant-turn', turnId: `t${i}` });
        assistantTurns.set(`t${i}`, turnOf(`t${i}`, { segments: [{ type: 'text', content: 'answer '.repeat(200), messageId: `m${i}` }], stopReason: 'end_turn' }));
      }
      return { timeline, assistantTurns };
    };
    const long = open(chat(60));
    const drawn = (rows: HTMLElement[]) => rows.filter((r) => r.childElementCount > 0);
    expect(long.rows().length).toBe(120);
    expect(drawn(long.rows()).length).toBeGreaterThanOrEqual(10);
    expect(drawn(long.rows()).length).toBeLessThan(40);
    expect(long.rows().at(-1)!.childElementCount).toBeGreaterThan(0);               // the newest is a real body
    for (const r of long.rows()) if (r.childElementCount === 0) expect(r.style.height).toMatch(/px$/);   // spacers keep the scroll length
    long.unmount();
    const short = open(chat(6));
    expect(drawn(short.rows()).length).toBe(short.rows().length);
  });

  it('entries above the last compaction are hinted (and only those); archiving one keeps its element', () => {
    const marker = { kind: 'system-marker', marker: { id: 'mk', variant: 'compact', label: 'Compacted', timestamp: 1000 } };
    const t = (...ids: string[]) => ids.map((id) => ({ kind: 'assistant-turn', turnId: id }));
    const turns = new Map(['a', 'b', 'c'].map((id) => [id, turnOf(id)]));
    const ARCHIVED = archivedTooltip('compact');
    // nothing archived: no Tooltip is built and the entry carries no hint
    const v = open({ timeline: t('a', 'b', 'c'), assistantTurns: turns });
    expect(Tooltip).not.toHaveBeenCalled();
    expect(v.entry('a').hasAttribute('data-hint')).toBe(false);
    // the compaction lands: the same element stays (it fades, not rebuilt) and now carries the hint
    const before = v.entry('a');
    v.update({ timeline: [...t('a', 'b'), marker, ...t('c')], assistantTurns: turns });
    expect(v.entry('a')).toBe(before);
    for (const k of ['a', 'b']) { expect(v.entry(k).getAttribute('data-hint')).toBe(ARCHIVED); expect(v.entry(k).getAttribute('aria-label')).toBe(ARCHIVED); }
    expect(v.entry('c').hasAttribute('data-hint')).toBe(false);
    // WHY: a Tooltip wrapper per live message would run for every streamed word; a fresh mount builds exactly one per archived entry
    v.unmount(); (Tooltip as any).mockClear();
    open({ timeline: [...t('a', 'b'), marker, ...t('c')], assistantTurns: turns });
    expect(Tooltip).toHaveBeenCalledTimes(2);
  });

  it('hovering an archived entry explains it after the usual delay, and leaving closes it', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() + 86_400_000 });
    const marker = { kind: 'system-marker', marker: { id: 'mk', variant: 'compact', label: 'Compacted', timestamp: 1000 } };
    const v = open({ timeline: [{ kind: 'assistant-turn', turnId: 'a' }, marker], assistantTurns: new Map([['a', turnOf('a')]]) });
    fireEvent.pointerEnter(v.entry('a'), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => { vi.advanceTimersByTime(800); });
    expect(screen.queryByRole('tooltip')?.textContent).toBe(archivedTooltip('compact'));
    fireEvent.pointerLeave(v.entry('a'), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  // Keep going also follows a reply cut off at its length limit, thinking that used the whole allowance,
  // and an empty reply, on the same row as the step limit's.
  const stopped = (stopReason: string | null, over: Record<string, unknown> = {}) => open(
    { timeline: [{ kind: 'assistant-turn', turnId: 't' }], assistantTurns: new Map([['t', turnOf('t', { segments: [], stopReason, ...over })]]) },
    { provider: 'native' });
  const keepGoing = () => screen.queryByRole('button', { name: 'Keep going' });

  it.each(['max_steps', 'max_tokens', 'thinking_exhausted', 'empty_response', 'spend_limit'])('a native reply that stopped on %s offers Keep going', (reason) => {
    stopped(reason);
    expect(keepGoing()).toBeTruthy();
  });

  it.each([['max_steps', /step limit/i], ['spend_limit', /spending pause/i]] as const)('%s says why once, on the line with Keep going', (reason, why) => {
    const v = stopped(reason);
    expect(v.container.textContent!.match(new RegExp(why.source, 'gi'))).toHaveLength(1);
    expect(keepGoing()!.parentElement!.textContent).toMatch(why);
  });

  it('a spending pause names the estimated amount', () => {
    const v = stopped('spend_limit', { usage: { spendPausedUsd: 0.524 } });
    expect(v.container.textContent).toContain('$0.52');
  });

  it('a normal ending shows no Keep going, and thinking that ran out says so', () => {
    const v = stopped('end_turn');
    expect(keepGoing()).toBeNull();
    v.unmount();
    const said = stopped('thinking_exhausted').container.textContent;
    expect(said).toMatch(/thinking/i);
    expect(said).not.toContain('thinking_exhausted'); // the fallback would show the raw code
  });
});

// ---- status while the assistant works ------------------------------------------------------
describe('status while the assistant works', () => {
  it('while compacting the compaction card is the only status, a stuck warning still shows, and a normal turn shows thinking', () => {
    // WHY lastOutputAt null: the thinking indicator hides itself briefly after real output, which would make its absence pass for the wrong reason.
    const compacting = { timeline: [{ kind: 'compacting', id: 'c1', startedAt: Date.now() }], isThinking: true, lastOutputAt: null, modelState: null, compactionPending: { startedAt: Date.now(), beforeContextTokens: null } };
    const v = open(compacting);
    expect(v.container.textContent).toMatch(/summarizing/i);
    expect(screen.queryByTestId('thinking-indicator')).toBeNull();
    // the one message that says something is wrong must survive the long operation most likely to hang
    v.update({ ...compacting, attentionState: 'stuck' });
    expect(screen.queryByTestId('thinking-indicator')).toBeNull();
    expect(v.container.textContent).toMatch(/still waiting/i);
    // not "fixed" by hiding the indicator everywhere
    v.update({ isThinking: true, lastOutputAt: null, modelState: null });
    expect(screen.getByTestId('thinking-indicator')).toBeTruthy();
    expect(v.container.textContent).not.toMatch(/summarizing/i);
  });

  it.each([
    ['accepted', async () => ({ ok: true }), false],
    ['refused as unsupported here', async () => { throw Object.assign(new Error('remote-unsupported: models:load'), { code: 'REMOTE_UNSUPPORTED' }); }, false],
    ['failing', async () => { throw new Error('engine stopped'); }, true],
  ])('Reload model on a dropped local model: a %s request %s', async (_n, load, notice) => {
    const toasts: string[] = [];
    const on = (e: Event) => toasts.push((e as CustomEvent).detail.message);
    window.addEventListener(APP_NOTICE_EVENT, on);
    try {
      const loadFn = vi.fn(load);
      (window as any).claude = { models: { load: loadFn } };
      open({ modelState: 'sleeping', modelInfo: { modelId: 'qwen-test', sizeBytes: 1024 }, modelEverResident: true });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /reload/i })); });
      await vi.waitFor(() => expect(loadFn).toHaveBeenCalledWith('qwen-test', 's1'));
      if (notice) await vi.waitFor(() => expect(toasts).toHaveLength(1));
      else {
        // settle: a notice for an accepted request would arrive within a tick
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
        expect(toasts).toHaveLength(0);
      }
    } finally { window.removeEventListener(APP_NOTICE_EVENT, on); }
  });
});

// ---- older messages page in as the reader scrolls up ---------------------------------------
describe('paging in older messages', () => {
  const one = { timeline: [userEntry('hi')] };
  const asks = (type: string) => m.dispatch.mock.calls.filter(([a]) => a.type === type).length;

  it('reaching the top asks for the next older page once, announcing first, and forwards its interruption boundary', async () => {
    m.io = 'fire';
    requestPage.mockResolvedValue({ events: [], cursor: null, hasMore: false, reconcileInterrupted: true, reconcileInterruptedToolIds: ['pre-resume-tool'] });
    const v = open({ ...one, history: live });
    await vi.waitFor(() => expect(m.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'HISTORY_PAGE_LOADED', sessionId: 's1', reconcileInterrupted: true, reconcileInterruptedToolIds: ['pre-resume-tool'] })));
    expect(requestPage).toHaveBeenCalledTimes(1);
    expect(requestPage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', beforeCursor: live.cursor }));
    // announcing first is what stops a second sentinel hit from double-fetching
    expect(m.dispatch.mock.calls[0][0]).toEqual({ type: 'HISTORY_PAGE_REQUESTED', sessionId: 's1' });
    expect(v.container.querySelector('[data-history-failed-box]')).toBeNull();
  });

  it('asks for nothing at the beginning of the conversation or while a page is already on its way', () => {
    m.io = 'fire';
    const top = open({ ...one });
    expect(top.container.querySelector('[data-history-sentinel]')).toBeNull();
    expect(top.container.textContent).not.toMatch(/previous messages/i);   // the retired button stays gone
    top.unmount();
    open({ ...one, history: { ...live, loading: true } });
    expect(requestPage).not.toHaveBeenCalled();
  });

  it('a page that cannot be located yet is not mistaken for the beginning: it retries by itself, then gives up', async () => {
    // WHY: "not locatable yet" once looked identical to "reached the start", which removed the cursor for good.
    m.io = 'fire';
    requestPage.mockResolvedValue({ events: [], cursor: null, hasMore: false, unresolved: true });
    vi.useFakeTimers();
    open({ ...one, history: live });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestPage.mock.calls.length).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requestPage.mock.calls.length).toBeLessThanOrEqual(10);   // never a permanent background poll
    expect(asks('HISTORY_PAGE_FAILED')).toBeGreaterThan(0);
    expect(asks('HISTORY_PAGE_LOADED')).toBe(0);
  });

  it('a page that fails to load says so with Try again, stops asking meanwhile, and recovers when retried or refilled', async () => {
    m.io = 'fire';
    requestPage.mockRejectedValueOnce(new Error('nope')).mockResolvedValue({ events: [], cursor: null, hasMore: false });
    const v = open({ ...one, history: live });
    await vi.waitFor(() => expect(v.container.querySelector('[data-history-failed-box]')).toBeTruthy());
    expect(asks('HISTORY_PAGE_FAILED')).toBe(1);
    expect(v.container.querySelector('[data-history-sentinel]')).toBeNull();   // no request loop
    expect(requestPage).toHaveBeenCalledTimes(1);
    fireEvent.click(within(v.container.querySelector<HTMLElement>('[data-history-failed-box]')!).getByRole('button'));
    await vi.waitFor(() => expect(requestPage.mock.calls.length).toBeGreaterThanOrEqual(2));   // the marker returns and, being in view, may ask again
    await vi.waitFor(() => expect(v.container.querySelector('[data-history-failed-box]')).toBeNull());
    // fail again, then something else refills the history (a reconnect sets a new cursor): notice clears and the new cursor is used
    requestPage.mockRejectedValueOnce(new Error('again'));
    v.update({ ...one, history: { ...live, cursor: { path: 'p', offset: 90, sizeAtRead: 900 } } }, { cwd: '/a' });
    await vi.waitFor(() => expect(v.container.querySelector('[data-history-failed-box]')).toBeTruthy());
    const fresh = { path: 'p', offset: 50, sizeAtRead: 900 };
    v.update({ ...one, history: { ...live, cursor: fresh } }, { cwd: '/refilled' });   // a changed prop: ChatView is memoised
    await vi.waitFor(() => expect(v.container.querySelector('[data-history-failed-box]')).toBeNull());
    await vi.waitFor(() => expect(requestPage).toHaveBeenLastCalledWith(expect.objectContaining({ beforeCursor: fresh })));
  });

  it.each([
    ['a failed load says so with Try again, instead of inviting a new conversation', { failed: true }, true, false],
    ['while it retries by itself it shows loading, with no error and no invitation', { retrying: true }, false, false],
    ['an ordinary empty chat still invites one', {}, false, true],
  ])('a saved conversation with nothing on screen: %s', (_name, history, failed, invites) => {
    const onRetryHistory = vi.fn();
    const v = open({ history: { cursor: null, hasMore: false, loading: false, ...history } }, { onRetryHistory });
    expect(screen.queryByText(/Start a conversation/) !== null).toBe(invites);
    expect(screen.queryByRole('alert') !== null).toBe(failed);
    if ((history as { retrying?: boolean }).retrying) expect(v.container.textContent).toMatch(/loading/i);
    if (failed) {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onRetryHistory).toHaveBeenCalledWith('s1');
    }
  });
});

// ---- the reader's place while older messages arrive -----------------------------------------
describe('the reader keeps their place', () => {
  /** Real-layout stand-in: each entry has a fixed place in the DOCUMENT; its place on screen is docY - scrollTop, as a browser lays it out. */
  const docLayout = (docY: Record<string, number>, boxShift = 0) => {
    m.layout = (el) => {
      if (el.classList.contains('chat-scroll')) return 0;
      if (!el.classList.contains('timeline-entry')) return undefined;
      const k = Object.keys(docY).find((key) => el.textContent?.includes(key));
      const box = boxShift && document.querySelector('[data-history-failed-box]') ? boxShift : 0;
      return k ? docY[k] + box - (document.querySelector('.chat-scroll') as HTMLElement).scrollTop : 0;
    };
  };
  const tail = [userEntry('older-visible'), userEntry('newest')];
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

  it('older pages and confirmations do not re-arm follow-the-bottom; a real send does', () => {
    // The tail objects are REUSED across a prepend, exactly as the reducer spreads them: that identity tells a prepend from an append.
    const v = open({ timeline: tail });
    m.stick.mockClear();
    v.update({ timeline: [userEntry('page-1'), userEntry('page-2'), ...tail] });
    expect(m.stick).not.toHaveBeenCalled();
    v.update({ timeline: [...tail, userEntry('just-sent')] });
    expect(m.stick).toHaveBeenCalled();
    // the transcript confirming a bubble already on screen (same message) while another entry lands is not a new send
    const message = { id: 'sent', role: 'user', content: 'sent', timestamp: 1 };
    v.update({ timeline: [userEntry('a'), { kind: 'user', message, pending: true }] });
    m.stick.mockClear();
    const marker = { kind: 'system-marker', marker: { id: 'm1', kind: 'model-switch', text: 'x', timestamp: 2 } };
    v.update({ timeline: [userEntry('a'), marker, { kind: 'user', message, pending: false, uuid: 'u1' }] });
    expect(m.stick).not.toHaveBeenCalled();
  });

  it('a prepended page leaves the reader where they were; their own scrolling is never undone; late layout above is corrected; then it lets go', async () => {
    vi.useFakeTimers();
    m.io = 'fire';
    const docY: Record<string, number> = { 'older-visible': 450, newest: 550 };
    docLayout(docY);
    const v = open({ timeline: tail, history: { cursor: { path: 'p', offset: 10, sizeAtRead: 99 }, hasMore: true, loading: false } });
    v.scroller().scrollTop = 400;
    await settle();                                           // the sentinel fires, the page resolves, the anchor is captured
    docY['older-visible'] = 650; docY.newest = 750;           // the page pushes the anchor 200px down the document
    await act(async () => { v.update({ timeline: [userEntry('page-1'), ...tail] }); });
    expect(v.scroller().scrollTop).toBe(600);                 // 400 + the drift, undone
    expect(v.scroller().style.overflowAnchor).toBe('none');   // browser anchoring is off only while we correct
    v.scroller().scrollTop = 100;                             // a scrollbar drag: no wheel/touch/key event
    await fireResize();
    expect(v.scroller().scrollTop).toBe(100);                 // the old code dragged this back to ~600
    docY['older-visible'] = 700;                              // a code block above the anchor finishes laying out: +50
    await fireResize();
    expect(v.scroller().scrollTop).toBe(150);
    v.scroller().scrollTop = 950;
    await fireResize();
    expect(v.scroller().scrollTop).toBe(950);
    await act(async () => { vi.advanceTimersByTime(800); });
    expect(v.scroller().style.overflowAnchor).toBe('');       // the previous setting is back
    docY['older-visible'] = 900; v.scroller().scrollTop = 300;
    await fireResize();
    expect(v.scroller().scrollTop).toBe(300);                 // after the window the view is no longer touched
  });

  it('the "couldn\'t load" notice appearing and going moves the view by exactly what the entries moved', async () => {
    m.io = 'fire';
    const BOX = 60;
    docLayout({ 'older-visible': 450, newest: 550 }, BOX);
    requestPage.mockResolvedValue(null);                      // the page fails
    const v = open({ timeline: tail, history: { cursor: { path: 'p', offset: 10, sizeAtRead: 99 }, hasMore: true, loading: false } });
    v.scroller().scrollTop = 400;
    await vi.waitFor(() => expect(v.container.querySelector('[data-history-failed-box]')).toBeTruthy());
    expect(v.scroller().scrollTop).toBe(400 + BOX);
    requestPage.mockReturnValue(new Promise(() => {}));       // the retry stays in flight
    await act(async () => { fireEvent.click(within(v.container.querySelector<HTMLElement>('[data-history-failed-box]')!).getByRole('button')); });
    expect(v.scroller().scrollTop).toBe(400);
  });
});

// ---- switching sessions ----------------------------------------------------------------------
describe('switching between open sessions', () => {
  let select: (id: string) => void;
  let bump: () => void;
  /** App's shape, reduced: every session mounted, one active, with stable callbacks or inline arrows. */
  function Shell({ stable }: { stable: boolean }) {
    const [active, setActive] = useState('s1');
    const [, setTick] = useState(0);
    select = setActive; bump = () => setTick((n) => n + 1);
    const onOpen = useCallback(() => {}, []);
    return <>{['s1', 's2', 's3'].map((id) => (
      <ChatView key={id} sessionId={id} visible={id === active} sessionActive={id === active} gamePane={null} onOpenProviderSettings={stable ? onOpen : () => {}} />
    ))}</>;
  }
  beforeEach(() => { m.state = sess(); });

  it('only the two chats involved do any work; unvisited chats do none but visited ones stay mounted', () => {
    render(<Shell stable />);
    expect(m.renders.s1).toBeGreaterThan(0);
    expect(m.renders.s2).toBeUndefined();
    expect(m.renders.s3).toBeUndefined();
    act(() => { select('s2'); });
    expect(m.renders.s2).toBeGreaterThan(0);
    act(() => { select('s1'); });
    expect(document.querySelector('[data-chat-session-id="s2"]')).not.toBeNull();
    const before = { ...m.renders };
    act(() => { select('s2'); });
    expect(m.renders.s1).toBeGreaterThan(before.s1);
    expect(m.renders.s3).toBe(before.s3);                       // the bystander
    const quiet = { ...m.renders };
    act(() => { bump(); });                                     // an App render that changes nothing about any chat
    expect(m.renders).toEqual(quiet);
  });

  it('one inline arrow among the props drags a visited bystander back in (why App uses stable callbacks)', () => {
    render(<Shell stable={false} />);
    act(() => { select('s3'); });
    act(() => { select('s1'); });
    const before = { ...m.renders };
    act(() => { select('s2'); });
    expect(m.renders.s3).toBeGreaterThan(before.s3);
  });

  it('Preview from the active terminal reaches the artifact store before its chat was ever shown', () => {
    render(<ChatView sessionId="terminal" visible={false} sessionActive gamePane={null} />);
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:preview-session', { detail: { provider: 'native', id: 'preview-target', title: 'Saved conversation' } })); });
    expect(m.artifactActions).toEqual([
      expect.objectContaining({ type: 'SESSION_REFERENCED', sessionId: 'terminal' }),
      expect.objectContaining({ type: 'SESSION_PREVIEW_SET', sessionId: 'terminal', id: 'preview-target' }),
    ]);
  });
});
