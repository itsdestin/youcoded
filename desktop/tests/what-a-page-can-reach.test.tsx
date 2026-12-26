// @vitest-environment jsdom
// What a page (a small app built by someone else) can reach through the app's host: its live sockets, its camera
// video, the chat list and the programs it may run. Pages run other people's code, so most of what is checked is
// a REFUSAL: only this page's own frame may ask, only with an approved line, only inside its scope, and the page
// is never handed main's ids, an offer or an answer. Real code throughout (the socket hub, the video hub, PageHost,
// page-chats); only main's side (the bridge), the browser's peer connection, <video> and bitmap maker are scripted.
// Wording is never pinned: where two outcomes must be told apart, the reasons are compared with each other.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, renderHook } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { resetPageChatsCache } from '../src/renderer/components/pages/page-chats';
import { createPageSocketHub, RESUME_RETRY_MS, SOCKET_PING_MS } from '../src/renderer/components/pages/page-socket-host';
import { createPageVideoHub, DISCONNECT_MS, ICE_GATHER_CAP_MS, QUIET_MS, VIDEO_MAX_MS, VIDEO_PING_MS, type PeerLike, type VideoElLike, type VideoHostDeps } from '../src/renderer/components/pages/page-video-host';
import { usePageSockets } from '../src/renderer/components/pages/use-page-sockets';
import { PAGE_CHATS_REFUSED as REFUSED, PAGE_PROGRAM_REFUSED, type PageChatScope, type PageConnectionStatus, type PageSocketEvent } from '../src/shared/pages-types';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
let visibility: 'visible' | 'hidden' = 'visible';
function setVisibility(v: 'visible' | 'hidden') { visibility = v; document.dispatchEvent(new Event('visibilitychange')); }
beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
afterEach(() => { vi.useRealTimers(); });

// ── Live sockets ────────────────────────────────────────────────────────────────────────────────────────────
const OPEN = { type: 'youcoded:socket:open', id: 's1', url: 'http://ha.local:8123/api/websocket' };
const SEND = (id: string, text: unknown) => ({ type: 'youcoded:socket:send', id, text });

/** Main's side of the four socket calls plus the event push. */
function makeBridge() {
  let n = 0;
  const listeners = new Set<(e: PageSocketEvent) => void>();
  const bridge = {
    socketOpen: vi.fn(async () => ({ ok: true as const, socket: `m${++n}` })),
    socketSend: vi.fn(async () => ({ ok: true as const })),
    socketClose: vi.fn(async () => ({ ok: true as const })),
    socketPing: vi.fn(async () => ({ ok: true as const })),
    onSocketEvent: vi.fn((cb: (e: PageSocketEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; }),
  };
  return { bridge, push: (e: PageSocketEvent) => listeners.forEach((l) => l(e)), listeners };
}
function socketRig() {
  const m = makeBridge();
  const posted: any[] = [];
  const hub = createPageSocketHub({ pageId: 'personal:home', bridge: () => m.bridge as any, post: (x) => posted.push(x) });
  return { m, posted, hub };
}
/** A slow open: the reply is held until the test releases it. */
function holdNextOpen(m: ReturnType<typeof makeBridge>) {
  let release!: (r: { ok: true; socket: string }) => void;
  m.bridge.socketOpen.mockImplementationOnce(() => new Promise((r) => { release = r as typeof release; }));
  return (socket: string) => release({ ok: true, socket });
}

describe('a page\'s live socket', () => {
  it('opens through main, never shows the page main\'s ids, sends only once open, and resolves nothing forged', async () => {
    const { m, posted, hub } = socketRig();
    expect(hub.handleFrameMessage(OPEN)).toBe(true);
    await flush();
    expect(m.bridge.socketOpen).toHaveBeenCalledWith(expect.objectContaining({ page: 'personal:home', url: OPEN.url, frame: expect.any(String) }));
    expect(posted[0]).toMatchObject({ type: 'youcoded:socket:event', id: 's1', kind: 'state', state: 'connecting' });
    hub.handleFrameMessage(SEND('s1', '{"type":"ping"}')); // still connecting
    expect(m.bridge.socketSend).not.toHaveBeenCalled();
    m.push({ socket: 'm1', kind: 'state', state: 'open' });
    m.push({ socket: 'm1', kind: 'messages', texts: ['hello'] });
    expect(posted.at(-2)).toMatchObject({ id: 's1', kind: 'state', state: 'open' });
    expect(posted.at(-1)).toEqual({ type: 'youcoded:socket:event', id: 's1', kind: 'messages', texts: ['hello'] });
    expect(JSON.stringify(posted)).not.toContain('m1');
    hub.handleFrameMessage(SEND('s1', '{"type":"ping"}'));
    expect(m.bridge.socketSend).toHaveBeenCalledWith(expect.objectContaining({ socket: 'm1', text: '{"type":"ping"}' }));

    // Forged or malformed: nothing is posted to the page and main hears nothing more.
    const before = posted.length;
    m.bridge.socketSend.mockClear();
    m.push({ socket: 'someone-elses-socket', kind: 'messages', texts: ['x'] });
    hub.handleFrameMessage(SEND('sNope', 'x'));
    hub.handleFrameMessage(SEND('s1', 42));
    hub.handleFrameMessage(SEND('s1', 'x'.repeat(64_001)));
    hub.handleFrameMessage({ type: 'youcoded:socket:close', id: 'sNope' });
    hub.handleFrameMessage({ ...OPEN, id: 42 });
    hub.handleFrameMessage({ ...OPEN, id: 'x'.repeat(65) });
    hub.handleFrameMessage(OPEN); // the page repeating an id it already opened
    expect(posted).toHaveLength(before);
    expect(m.bridge.socketSend).not.toHaveBeenCalled();
    expect(m.bridge.socketClose).not.toHaveBeenCalled();
    expect(m.bridge.socketOpen).toHaveBeenCalledTimes(1);
    expect(hub.handleFrameMessage({ type: 'youcoded:data:set' })).toBe(false); // not a socket message
    hub.dispose();
  });

  it('answers every open it will not make with "closed" and its own reason, so the page never waits forever', async () => {
    const { m, posted, hub } = socketRig();
    const whyOf = (id: string) => { const p = posted.filter((x) => x.id === id).at(-1); expect(p).toMatchObject({ kind: 'state', state: 'closed' }); return p.why as string; };
    hub.handleFrameMessage({ ...OPEN, id: 'badUrl', url: 7 });
    hub.handleFrameMessage({ ...OPEN, id: 'longUrl', url: 'x'.repeat(3000) });
    for (let i = 0; i < 8; i++) hub.handleFrameMessage({ ...OPEN, id: `k${i}` });
    hub.handleFrameMessage({ ...OPEN, id: 'ninth' });
    expect(m.bridge.socketOpen).toHaveBeenCalledTimes(8);
    // No bridge at all (a remote browser without it).
    const none = createPageSocketHub({ pageId: 'p', bridge: () => undefined, post: (x) => posted.push(x) });
    none.handleFrameMessage({ ...OPEN, id: 'nobridge' });
    const reasons = [whyOf('badUrl'), whyOf('longUrl'), whyOf('ninth'), whyOf('nobridge')];
    expect(reasons.every((r) => typeof r === 'string' && r.length > 0)).toBe(true);
    // The too-many reason and the no-bridge reason differ from each other and from "could not read".
    expect(new Set([reasons[0], reasons[2], reasons[3]]).size).toBe(3);
    hub.dispose(); none.dispose();

    // Main refuses an open: its own words reach the page untouched.
    const second = socketRig();
    second.m.bridge.socketOpen.mockResolvedValueOnce({ ok: false, message: 'main says no' } as any);
    second.hub.handleFrameMessage(OPEN);
    await flush();
    expect(second.posted.at(-1)).toMatchObject({ state: 'closed', why: 'main says no' });
    second.hub.dispose();
  });

  it('still ends the page\'s handle when main refuses faster than the open\'s own reply', async () => {
    const { m, posted, hub } = socketRig();
    m.bridge.socketOpen.mockImplementationOnce((async () => {
      m.push({ socket: 'm9', kind: 'state', state: 'closed', why: 'Connection refused.' });
      return { ok: true as const, socket: 'm9' };
    }) as any);
    hub.handleFrameMessage(OPEN);
    await flush();
    expect(posted.at(-1)).toMatchObject({ id: 's1', kind: 'state', state: 'closed', why: 'Connection refused.' });
    hub.dispose();
  });

  it('pings main every 20 seconds while visible, never while hidden, and ends the handle when main has lost the socket', async () => {
    vi.useFakeTimers();
    const { m, posted, hub } = socketRig();
    hub.handleFrameMessage(OPEN);
    await vi.advanceTimersByTimeAsync(SOCKET_PING_MS);
    expect(m.bridge.socketPing).toHaveBeenCalledTimes(1);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(SOCKET_PING_MS * 5);
    expect(m.bridge.socketPing).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    hub.dispose();

    const gone = socketRig();
    setVisibility('visible');
    gone.hub.handleFrameMessage(OPEN);
    await flush();
    gone.m.push({ socket: 'm1', kind: 'state', state: 'open' });
    gone.m.bridge.socketPing.mockResolvedValueOnce({ ok: false, reason: 'not-approved', message: 'gone' } as any);
    await vi.advanceTimersByTimeAsync(SOCKET_PING_MS);
    await flush();
    expect(gone.posted.at(-1)).toMatchObject({ id: 's1', kind: 'state', state: 'closed' });
    gone.hub.dispose();
    expect(posted.length).toBeGreaterThan(0);
  });

  it('pauses in main while the window is hidden, comes back once on show, and waits when opened or interrupted while hidden', async () => {
    vi.useFakeTimers();
    const { m, posted, hub } = socketRig();
    hub.handleFrameMessage(OPEN);
    await flush();
    m.push({ socket: 'm1', kind: 'state', state: 'open' });
    setVisibility('hidden');
    expect(m.bridge.socketClose).toHaveBeenCalledWith(expect.objectContaining({ socket: 'm1' }));
    expect(posted.at(-1)).toMatchObject({ id: 's1', kind: 'state', state: 'paused' });
    m.push({ socket: 'm1', kind: 'messages', texts: ['late'] }); // from the closed connection: not the page's any more
    expect(JSON.stringify(posted)).not.toContain('late');
    // Main refuses the reopen: paused (not closed) with main's reason, then asked again later and it works.
    m.bridge.socketOpen.mockResolvedValueOnce({ ok: false, message: 'too fast' } as any);
    setVisibility('visible');
    await flush();
    expect(posted.at(-1)).toMatchObject({ id: 's1', state: 'paused', why: 'too fast' });
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS);
    await flush();
    expect(m.bridge.socketOpen).toHaveBeenCalledTimes(3); // the first open, the refused reopen, the retry
    m.push({ socket: 'm2', kind: 'state', state: 'open' });
    expect(posted.at(-1)).toMatchObject({ id: 's1', state: 'open' });
    // Repeated refusals give up with "closed" and leave no timer behind.
    setVisibility('hidden');
    m.bridge.socketOpen.mockResolvedValue({ ok: false, message: 'No.' } as any);
    setVisibility('visible');
    for (let i = 0; i < 6; i++) { await flush(); await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS); }
    await flush();
    expect(posted.at(-1)).toMatchObject({ id: 's1', state: 'closed', why: 'No.' });
    expect(vi.getTimerCount()).toBe(0);
    hub.dispose();

    // Opened while hidden: waits paused, opens nothing until shown. Hidden again while main is still answering: the late socket is closed.
    setVisibility('hidden');
    const h = socketRig();
    h.hub.handleFrameMessage(OPEN);
    await flush();
    expect(h.m.bridge.socketOpen).not.toHaveBeenCalled();
    expect(h.posted[0]).toMatchObject({ state: 'paused' });
    const release = holdNextOpen(h.m);
    setVisibility('visible');
    await flush();
    expect(h.m.bridge.socketOpen).toHaveBeenCalledTimes(1);
    setVisibility('hidden');
    release('orphan');
    await flush();
    expect(h.m.bridge.socketClose).toHaveBeenCalledWith(expect.objectContaining({ socket: 'orphan' }));
    h.hub.dispose();
  });

  it('tells the page every socket is closed when the hub ends, closes them in main, and closes one main answered late', async () => {
    const { m, posted, hub } = socketRig();
    hub.handleFrameMessage(OPEN);
    hub.handleFrameMessage({ ...OPEN, id: 's2' });
    await flush();
    m.push({ socket: 'm1', kind: 'state', state: 'open' });
    posted.length = 0;
    hub.dispose();
    expect(posted.map((p) => [p.id, p.state])).toEqual([['s1', 'closed'], ['s2', 'closed']]);
    expect(posted[0].why).toEqual(expect.any(String));
    expect(m.bridge.socketClose).toHaveBeenCalledTimes(2);
    expect(m.listeners.size).toBe(0);

    const slow = socketRig();
    const release = holdNextOpen(slow.m);
    slow.hub.handleFrameMessage(OPEN);
    slow.hub.dispose();
    release('late');
    await flush();
    expect(slow.m.bridge.socketClose).toHaveBeenCalledWith(expect.objectContaining({ socket: 'late' }));
  });
});

// ── PageHost: who may talk, chats and programs ────────────────────────────────────────────────────────────
const PAGE_ID = 'p:board';
const TAGS = [
  { id: 'tag_work', label: 'Work', color: 'tag-blue', archived: false, createdAt: '' },
  { id: 'tag_home', label: 'Home', color: 'tag-green', archived: false, createdAt: '' },
];
// What session.browse answers. Deliberately carries fields a page must never see (size, projectSlug, device).
const ROWS = [
  { sessionId: 'c-lab1', name: 'Fix the login', projectSlug: 'lab', projectPath: '/home/me/Lab', lastModified: Date.parse('2026-10-15T10:00:00Z'), size: 9000, device: 'laptop', provider: 'claude',
    tags: ['tag_work', 'tag_gone'], note: 'next: tests', flags: { priority: true }, lastUsedModel: { modelId: 'claude-opus-5-20260101', providerType: 'claude-code', providerLabel: 'Claude Code' },
    branch: '12-login-fix', created: Date.parse('2026-10-01T08:00:00Z'), open: true },
  { sessionId: 'c-lab2', name: 'Old idea', projectSlug: 'lab', projectPath: '/home/me/Lab', lastModified: Date.parse('2026-09-01T10:00:00Z'), size: 100, flags: { complete: true } },
  { sessionId: 'c-notes', name: 'Groceries', projectSlug: 'notes', projectPath: '/home/me/Notes', lastModified: Date.parse('2026-10-10T10:00:00Z'), size: 100, tags: ['tag_home'] },
  { sessionId: 'c-away', name: 'From another computer', projectSlug: '', projectPath: '/Users/x/Away', lastModified: Date.parse('2026-10-09T10:00:00Z'), size: 0, missingProject: true },
];
const chatsLine = (access: 'lookup' | 'full', scope: PageChatScope = { all: true }, approved = true): PageConnectionStatus => ({ id: 'chats', kind: 'chats', access, scope, approved });
const PROGRAM: PageConnectionStatus = { id: 'work', kind: 'program', file: 'work-items.mjs', approved: true };

let current: any;
let session: Record<string, ReturnType<typeof vi.fn>>;
let pagesApi: Record<string, any>;
let sockets: ReturnType<typeof makeBridge>;

/** The page the app lists, with these connection lines and this document. */
function usePage(connections: PageConnectionStatus[], html = '<p>board</p>', stamp = 1) {
  current = { id: PAGE_ID, name: 'Work board', description: '', icon: 'page', home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: stamp, connections, html, data: null };
  snapshot.current.pages = [{ ...current, html: undefined }];
}
function Host({ open = true }: { open?: boolean }) {
  return (
    <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: open, openPageId: PAGE_ID }, dispatch: vi.fn() }}>
      <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
    </ArtifactProvider>
  );
}
beforeEach(() => {
  resetPageChatsCache();
  Object.defineProperty(window.navigator, 'userActivation', { value: { isActive: true }, configurable: true });
  sockets = makeBridge();
  session = {
    browse: vi.fn(async () => ROWS.map((r) => ({ ...r }))),
    setTag: vi.fn(async () => ({ ok: true })),
    setNote: vi.fn(async () => ({ ok: true })),
    setFlag: vi.fn(async () => ({ ok: true })),
  };
  pagesApi = {
    ...sockets.bridge,
    get: vi.fn(async () => ({ ok: true, page: current })),
    setData: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => []),
    runProgram: vi.fn(async () => ({ ok: true, output: 'done', exitCode: 0 })),
    stopPrograms: vi.fn(async () => ({ ok: true })),
  };
  (window as any).claude = { pages: pagesApi, session, tags: { list: vi.fn(async () => TAGS) } };
  usePage([chatsLine('lookup')]);
});
afterEach(() => { delete (window as any).claude; delete (window.navigator as any).userActivation; });

/** Mount the framed page; `ask` posts as the page's frame (or as `source`), `answerFor` waits for the host's reply. */
async function mount() {
  const view = render(<Host />);
  await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
  await act(async () => {});
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  frame.focus(); // the click that asked was inside the page
  const answers: any[] = [];
  (frame.contentWindow as Window).postMessage = ((m: unknown) => { answers.push(m); }) as Window['postMessage'];
  let n = 0;
  const post = (data: Record<string, unknown>, source: unknown = frame.contentWindow) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, source: source as Window })); });
  const answerFor = async (id: string, type?: string) => {
    await waitFor(() => expect(answers.some((a) => a.id === id && (!type || a.type === type))).toBe(true));
    return answers.find((a) => a.id === id && (!type || a.type === type)).result;
  };
  const ask = (request: Record<string, unknown>, source?: unknown) => { const id = `q${++n}`; post({ type: 'youcoded:chats', id, request }, source); return id; };
  const chat = async (request: Record<string, unknown>) => answerFor(ask(request));
  const run = async (data: Record<string, unknown>) => { const id = `g${++n}`; post({ type: 'youcoded:program', id, ...data }); return answerFor(id, 'youcoded:program:result'); };
  return { view, frame, answers, ask, chat, run, post, answerFor };
}
/** A refusal's reason, compared with the app's own constants (never with typed-out sentences). */
const refusedWith = (r: any, reason: string) => expect(r).toEqual({ ok: false, reason });

describe('PageHost closes a page\'s sockets with its frame and hears only that frame', () => {
  const openLive = async (m: Awaited<ReturnType<typeof mount>>) => {
    // The page's script runs once its frame loads, so the host may not be listening on the first try; the hub ignores a repeated id.
    await waitFor(() => { m.post(OPEN); expect(sockets.bridge.socketOpen).toHaveBeenCalledTimes(1); });
    await flush();
  };

  it('opens for the frame\'s own page, and ignores a stranger or another window\'s message', async () => {
    usePage([]);
    const m = await mount();
    await openLive(m);
    expect(sockets.bridge.socketOpen).toHaveBeenCalledWith(expect.objectContaining({ page: PAGE_ID, url: OPEN.url }));
    m.post({ ...OPEN, id: 's2' }, null);
    m.post({ ...OPEN, id: 's3' }, window); // another sandboxed frame or the app itself is not this page
    await flush();
    expect(sockets.bridge.socketOpen).toHaveBeenCalledTimes(1);
    m.view.unmount();
  });

  it.each([
    ['the page view unmounts', (m: Awaited<ReturnType<typeof mount>>) => m.view.unmount()],
    ['the page view is closed', (m: Awaited<ReturnType<typeof mount>>) => m.view.rerender(<Host open={false} />)],
    // The page's code changes: the list's stamp moves and the document is read again.
    ['the page is edited and its document changes', (m: Awaited<ReturnType<typeof mount>>) => { usePage([], '<p>two</p>', 2); m.view.rerender(<Host />); }],
  ])('closes every socket when %s', async (_name, end) => {
    usePage([]);
    const m = await mount();
    await openLive(m);
    end(m);
    await waitFor(() => expect(sockets.bridge.socketClose).toHaveBeenCalledWith(expect.objectContaining({ socket: 'm1' })));
    m.view.unmount();
  });
});

describe('a page asking about chats', () => {
  it('gets only the short list of fields for each chat, reads once for calls made together, and reads fresh after a change', async () => {
    usePage([chatsLine('full')]);
    const m = await mount();
    const r = await m.chat({ op: 'list' });
    expect(r.ok).toBe(true);
    expect(r.chats).toHaveLength(4);
    expect(r.chats[0]).toEqual({
      id: 'c-lab1', name: 'Fix the login', lastActive: '2026-10-15T10:00:00.000Z', created: '2026-10-01T08:00:00.000Z',
      // A tag deleted from the app is left out; the rest carry the app's colour name. The model shows no release date.
      tags: [{ id: 'tag_work', name: 'Work', color: 'tag-blue' }],
      note: 'next: tests', project: { name: 'Lab', path: '/home/me/Lab' },
      model: 'claude-opus-5', pinned: true, complete: false, branch: '12-login-fix', open: true,
    });
    expect(r.chats[1]).toMatchObject({ id: 'c-lab2', pinned: false, complete: true, open: false, branch: null, created: null, model: null, tags: [], note: '' });
    // The page's copy is built from a short list, not passed through (no size, device or project slug).
    for (const c of r.chats) expect(Object.keys(c).sort()).toEqual(Object.keys(r.chats[0]).sort());
    await m.chat({ op: 'list' });
    expect(session.browse).toHaveBeenCalledTimes(1);
    expect(session.browse).toHaveBeenCalledWith({ includeOpen: true });
    await m.chat({ op: 'setNote', chat: 'c-lab1', text: 'x' });
    await m.chat({ op: 'list' });
    expect(session.browse).toHaveBeenCalledTimes(2);
    m.view.unmount();
  });

  it.each([
    ['projects by name or exact path', { projects: ['Lab', '/home/me/Notes'] }, ['c-lab1', 'c-lab2', 'c-notes']],
    ['a tag by name in any case', { tag: 'work' }, ['c-lab1']],
    ['a tag by its id', { tag: 'tag_home' }, ['c-notes']],
    ['a tag that does not exist', { tag: 'Nope' }, []],
  ] as Array<[string, PageChatScope, string[]]>)('lists only the chats in the line\'s scope: %s', async (_n, scope, ids) => {
    usePage([chatsLine('lookup', scope)]);
    const m = await mount();
    const r = await m.chat({ op: 'list' });
    expect(r.ok).toBe(true);
    expect(r.chats.map((c: any) => c.id).sort()).toEqual(ids);
    m.view.unmount();
  });

  it('refuses, each for its own reason, when nobody allowed it, the request is broken, or the chats cannot be read', async () => {
    // Its line still waits for a yes: the page is not even framed, so nothing is read.
    usePage([chatsLine('lookup', { all: true }, false)]);
    const waiting = render(<Host />);
    await waitFor(() => expect(pagesApi.get).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector('iframe')).toBeNull();
    expect(session.browse).not.toHaveBeenCalled();
    waiting.unmount();

    // A page with no chats line at all, posting the message itself.
    usePage([{ id: 'start-session', kind: 'session', approved: true }]);
    let m = await mount();
    refusedWith(await m.chat({ op: 'list' }), REFUSED.notAllowed);
    expect(session.browse).not.toHaveBeenCalled();
    m.view.unmount();

    // A tag scope cannot be judged when the tag list cannot be read.
    usePage([chatsLine('lookup', { tag: 'Work' })]);
    (window as any).claude.tags.list = vi.fn(async () => ({ ok: false, error: 'broken' }));
    m = await mount();
    refusedWith(await m.chat({ op: 'list' }), REFUSED.unavailable);
    m.view.unmount();
    resetPageChatsCache();

    usePage([chatsLine('lookup')]);
    m = await mount();
    for (const request of [{ op: 'delete', chat: 'c-lab1' }, { op: 'resume' }, { op: 'setTag', chat: 'c-lab1' }, {}]) refusedWith(await m.chat(request), REFUSED.badRequest);
    // A message from a window that is not this page's frame is never answered.
    const before = m.answers.length;
    m.ask({ op: 'list' }, null);
    m.ask({ op: 'list' }, window);
    expect(await m.chat({ op: 'list' })).toMatchObject({ ok: true });
    expect(m.answers).toHaveLength(before + 1);
    m.view.unmount();
    resetPageChatsCache();

    session.browse.mockRejectedValue(new Error('x'));
    m = await mount();
    refusedWith(await m.chat({ op: 'list' }), REFUSED.unavailable);
    m.view.unmount();
  });

  describe('opening a chat', () => {
    let resumed: any[];
    const onResume = (e: Event) => { resumed.push((e as CustomEvent).detail); };
    beforeEach(() => { resumed = []; window.addEventListener('youcoded:resume-session', onResume); });
    afterEach(() => { window.removeEventListener('youcoded:resume-session', onResume); });

    it('asks the app to resume it right after a click, and refuses a timer or a click elsewhere', async () => {
      const m = await mount();
      expect(await m.chat({ op: 'resume', chat: 'c-notes' })).toEqual({ ok: true });
      expect(resumed).toEqual([{ claudeSessionId: 'c-notes', projectSlug: 'notes', projectPath: '/home/me/Notes', provider: undefined }]);
      resumed.length = 0;
      (window.navigator as any).userActivation.isActive = false; // a timer, not a person
      refusedWith(await m.chat({ op: 'resume', chat: 'c-notes' }), REFUSED.noClick);
      (window.navigator as any).userActivation.isActive = true;
      m.frame.blur(); // a click elsewhere in the app: the page does not hold the focus
      refusedWith(await m.chat({ op: 'resume', chat: 'c-notes' }), REFUSED.noClick);
      expect(resumed).toEqual([]);
      m.view.unmount();
    });

    it('refuses a chat outside the scope or unknown (one reason) and one that cannot be opened here (another)', async () => {
      usePage([chatsLine('lookup', { projects: ['Lab'] })]);
      let m = await mount();
      refusedWith(await m.chat({ op: 'resume', chat: 'c-notes' }), REFUSED.outOfScope);
      refusedWith(await m.chat({ op: 'resume', chat: 'no-such-chat' }), REFUSED.outOfScope);
      m.view.unmount();
      resetPageChatsCache();
      usePage([chatsLine('lookup')]);
      m = await mount();
      refusedWith(await m.chat({ op: 'resume', chat: 'c-away' }), REFUSED.cannotResume);
      expect(resumed).toEqual([]);
      m.view.unmount();
    });
  });

  describe('changing tags, notes and marks', () => {
    it('is refused with a look-up line for every kind of change, and nothing is written', async () => {
      const m = await mount();
      for (const request of [
        { op: 'setTag', chat: 'c-lab1', tag: 'Work', on: false },
        { op: 'setNote', chat: 'c-lab1', text: 'hi' },
        { op: 'setMark', chat: 'c-lab1', mark: 'pinned', on: false },
      ]) refusedWith(await m.chat(request), REFUSED.notAllowedToChange);
      expect([session.setTag, session.setNote, session.setFlag].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
      m.view.unmount();
    });

    it('with a full line sets a tag by name or id, a note and the pinned and complete marks; renames, deletes and unknown marks are refused', async () => {
      usePage([chatsLine('full')]);
      const m = await mount();
      expect(await m.chat({ op: 'setTag', chat: 'c-notes', tag: 'work', on: true })).toEqual({ ok: true });
      expect(session.setTag).toHaveBeenLastCalledWith('c-notes', 'tag_work', true);
      expect(await m.chat({ op: 'setTag', chat: 'c-notes', tag: 'tag_home', on: false })).toEqual({ ok: true });
      expect(session.setTag).toHaveBeenLastCalledWith('c-notes', 'tag_home', false);
      expect(await m.chat({ op: 'setNote', chat: 'c-notes', text: 'buy milk' })).toEqual({ ok: true });
      expect(session.setNote).toHaveBeenLastCalledWith('c-notes', 'buy milk');
      // "Pinned" is the app's Priority mark.
      expect(await m.chat({ op: 'setMark', chat: 'c-notes', mark: 'pinned', on: true })).toEqual({ ok: true });
      expect(session.setFlag).toHaveBeenLastCalledWith('c-notes', 'priority', true);
      expect(await m.chat({ op: 'setMark', chat: 'c-notes', mark: 'complete', on: true })).toEqual({ ok: true });
      expect(session.setFlag).toHaveBeenLastCalledWith('c-notes', 'complete', true);
      session.setFlag.mockClear();
      for (const request of [{ op: 'rename', chat: 'c-notes', name: 'x' }, { op: 'delete', chat: 'c-notes' }, { op: 'setMark', chat: 'c-notes', mark: 'helpful', on: true }]) {
        expect(await m.chat(request)).toMatchObject({ ok: false });
      }
      expect(session.setFlag).not.toHaveBeenCalled();
      // The app's own reason for a failed save is passed on.
      session.setNote.mockResolvedValue({ ok: false, error: 'the conversation store is busy' });
      expect(await m.chat({ op: 'setNote', chat: 'c-notes', text: 'hi' })).toEqual({ ok: false, reason: 'the conversation store is busy' });
      m.view.unmount();
    });

    it('refuses a chat outside the scope, a tag the app lacks and an over-long note, each for its own reason, and writes nothing', async () => {
      usePage([chatsLine('full', { projects: ['Lab'] })]);
      const m = await mount();
      refusedWith(await m.chat({ op: 'setNote', chat: 'c-notes', text: 'sneaky' }), REFUSED.outOfScope);
      refusedWith(await m.chat({ op: 'setTag', chat: 'c-notes', tag: 'Work', on: true }), REFUSED.outOfScope);
      refusedWith(await m.chat({ op: 'setMark', chat: 'c-notes', mark: 'pinned', on: true }), REFUSED.outOfScope);
      refusedWith(await m.chat({ op: 'setTag', chat: 'c-lab1', tag: 'Invented', on: true }), REFUSED.unknownTag);
      refusedWith(await m.chat({ op: 'setNote', chat: 'c-lab1', text: 'x'.repeat(8001) }), REFUSED.noteTooLong);
      expect([session.setTag, session.setNote, session.setFlag].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
      m.view.unmount();
    });
  });
});

describe('a page running a program', () => {
  it('runs an allowed file with its input; refuses another file, a bad input and a message from elsewhere', async () => {
    usePage([PROGRAM]);
    const m = await mount();
    expect(await m.run({ file: 'work-items.mjs', input: '{"a":1}' })).toEqual({ ok: true, output: 'done', exitCode: 0 });
    expect(pagesApi.runProgram).toHaveBeenCalledWith(PAGE_ID, 'work-items.mjs', '{"a":1}');
    pagesApi.runProgram.mockClear();
    expect(await m.run({ file: 'other.mjs', input: '' })).toEqual({ ok: false, reason: PAGE_PROGRAM_REFUSED.notAllowed });
    expect(await m.run({ file: 'work-items.mjs', input: 7 })).toEqual({ ok: false, reason: PAGE_PROGRAM_REFUSED.badRequest });
    const before = m.answers.length;
    m.post({ type: 'youcoded:program', id: 'z', file: 'work-items.mjs', input: '' }, window);
    expect(m.answers).toHaveLength(before);
    expect(pagesApi.runProgram).not.toHaveBeenCalled();
    m.view.unmount();
  });

  it('stops what the page started when the page closes, and asks for nothing on a page with no program', async () => {
    usePage([PROGRAM]);
    const m = await mount();
    expect(pagesApi.stopPrograms).not.toHaveBeenCalled();
    m.view.unmount();
    expect(pagesApi.stopPrograms).toHaveBeenCalledWith(PAGE_ID);
    pagesApi.stopPrograms.mockClear();
    usePage([chatsLine('lookup')]);
    (await mount()).view.unmount();
    expect(pagesApi.stopPrograms).not.toHaveBeenCalled();
  });
});

// ── Camera video ────────────────────────────────────────────────────────────────────────────────────────────
const START = { type: 'youcoded:video:start', id: 'v1', connection: 'ha', target: 'camera.living_room' };
const ACK = (n: unknown, id = 'v1') => ({ type: 'youcoded:video:ack', id, n });

class FakePeer implements PeerLike {
  transceivers: Array<[string, unknown]> = [];
  channels: string[] = [];
  remote: Array<{ type: string; sdp: string }> = [];
  candidates: unknown[] = [];
  closed = false;
  localDescription: { sdp?: string } | null = null;
  iceGatheringState = 'complete';
  connectionState = 'new';
  private listeners = new Map<string, Array<(e: any) => void>>();
  addTransceiver(kind: 'audio' | 'video', init: { direction: 'recvonly' }) { this.transceivers.push([kind, init]); }
  createDataChannel(label: string) { this.channels.push(label); }
  async createOffer() { return { type: 'offer', sdp: 'v=0 offer' }; }
  async setLocalDescription(d: { sdp?: string }) { this.localDescription = { sdp: `${d.sdp} +ice` }; }
  async setRemoteDescription(d: { type: 'answer'; sdp: string }) { this.remote.push(d); }
  async addIceCandidate(c: unknown) { this.candidates.push(c); }
  close() { this.closed = true; }
  addEventListener(t: string, cb: (e: any) => void) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), cb]); }
  removeEventListener(t: string, cb: (e: any) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== cb)); }
  emit(t: string, e: any = {}) { (this.listeners.get(t) ?? []).forEach((cb) => cb(e)); }
}
class FakeEl implements VideoElLike {
  srcObject: unknown = null; videoWidth = 640; muted = true; readyState = 4; removed = false; plays = 0;
  cb: (() => void) | null = null;
  play() { this.plays++; }
  remove() { this.removed = true; }
  requestVideoFrameCallback = (cb: () => void) => { this.cb = cb; return 1; };
  cancelVideoFrameCallback = () => { this.cb = null; };
  /** A new picture is ready. */
  frame() { const cb = this.cb; this.cb = null; cb?.(); }
}
interface Bitmap { id: number; closed: boolean; close(): void }

function videoRig(extra: Partial<VideoHostDeps> = {}, opts: { frameGone?: boolean; profileOf?: NonNullable<Parameters<typeof createPageVideoHub>[0]['profileOf']> } = {}) {
  let n = 0;
  const listeners = new Set<(e: PageSocketEvent) => void>();
  const bridge = {
    videoStart: vi.fn(async () => ({ ok: true as const, video: `lv${++n}` })),
    videoStop: vi.fn(async () => ({ ok: true as const })),
    videoPing: vi.fn(async () => ({ ok: true as const })),
    onSocketEvent: vi.fn((cb: (e: PageSocketEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; }),
  };
  const peers: FakePeer[] = [];
  const els: FakeEl[] = [];
  const bitmaps: Bitmap[] = [];
  const bitmapOpts: unknown[] = [];
  const posted: any[] = [];
  const transfers: unknown[][] = [];
  const deferred: Array<() => void> = [];
  let hold = false;
  const deps: Partial<VideoHostDeps> = {
    createPeer: () => { const p = new FakePeer(); peers.push(p); return p; },
    createVideoEl: () => { const e = new FakeEl(); els.push(e); return e; },
    createBitmap: (_src, o) => new Promise((resolve) => {
      bitmapOpts.push(o);
      const b: Bitmap = { id: bitmaps.length + 1, closed: false, close() { this.closed = true; } };
      bitmaps.push(b);
      if (hold) deferred.push(() => resolve(b as unknown as ImageBitmap)); else resolve(b as unknown as ImageBitmap);
    }),
    ...extra,
  };
  const hub = createPageVideoHub({
    pageId: 'personal:home', frame: 'f1', bridge: () => bridge as any, deps, profileOf: opts.profileOf,
    // The real post does nothing, and does not throw, when the frame is gone: it answers false.
    post: (m, t) => { if (opts.frameGone && (m as any).kind === 'frame') return false; posted.push(m); transfers.push(t ?? []); return true; },
  });
  return {
    hub, bridge, peers, els, bitmaps, bitmapOpts, posted, transfers,
    push: (e: PageSocketEvent) => listeners.forEach((l) => l(e)),
    holdBitmaps: (on: boolean) => { hold = on; },
    releaseBitmaps: () => deferred.splice(0).forEach((f) => f()),
    states: () => posted.filter((m) => m.kind === 'state').map((m) => (m.why ? [m.state, m.why] : [m.state])),
    frames: () => posted.filter((m) => m.kind === 'frame'),
  };
}
type VRig = ReturnType<typeof videoRig>;
/** Start a video and bring it to the point a picture can arrive (main answered, a video track exists). */
async function playing(r: VRig) {
  r.hub.handleFrameMessage(START);
  await flush();
  r.push({ socket: 'lv1', kind: 'video-answer', answer: 'v=0 answer' });
  await flush();
  const pc = r.peers[0];
  pc.emit('track', { track: { kind: 'audio' }, streams: [{ audio: true }] });
  pc.emit('track', { track: { kind: 'video' }, streams: [{ video: true }] });
  return { pc, el: r.els[0] };
}
/** Time moves only when a test says so (the pump spaces pictures by the clock). */
const tick = (ms = 100) => vi.setSystemTime(Date.now() + ms);
/** Let `ms` pass with the camera sending a picture every 5 seconds (a camera that is alive). */
async function alive(r: VRig, ms: number) { for (let t = 0; t < ms; t += 5_000) { await vi.advanceTimersByTimeAsync(5_000); r.els[0].frame(); } }
const lastWhy = (r: VRig) => { const s = r.states().at(-1)!; expect(s[0]).toBe('stopped'); return s[1] as string; };

describe('a page\'s camera video starts', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it('builds a receive-only peer, sends main only the offer, and never shows the page main\'s id, an offer or an answer', async () => {
    const r = videoRig();
    expect(r.hub.handleFrameMessage(START)).toBe(true);
    await flush();
    expect(r.peers[0].transceivers).toEqual([['audio', { direction: 'recvonly' }], ['video', { direction: 'recvonly' }]]);
    expect(r.peers[0].channels).toEqual(['dataSendChannel']); // the data channel Nest needs
    expect(r.bridge.videoStart).toHaveBeenCalledWith({ page: 'personal:home', frame: 'f1', connection: 'ha', target: 'camera.living_room', offer: 'v=0 offer +ice' });
    expect(r.states()).toEqual([['starting']]);
    expect(JSON.stringify(r.posted)).not.toMatch(/lv1|offer|answer/);
    r.hub.dispose();
  });

  it("builds the offer a device's own camera profile asks for", async () => {
    const profile = { targetPrefix: 'camera.', send: '{}', answer: 'a', candidate: 'c', failed: 'f', tracks: ['video'] as Array<'video'>, dataChannel: false as const };
    const r = videoRig({}, { profileOf: (c) => (c === 'ha' ? profile : undefined) });
    r.hub.handleFrameMessage(START);
    await flush();
    expect(r.peers[0].transceivers).toEqual([['video', { direction: 'recvonly' }]]);
    expect(r.peers[0].channels).toEqual([]);
    r.hub.dispose();
  });

  it('waits for network-address gathering, but never more than the cap', async () => {
    const r = videoRig({ createPeer: () => { const p = new FakePeer(); p.iceGatheringState = 'gathering'; r.peers.push(p); return p; } });
    r.hub.handleFrameMessage(START);
    await vi.advanceTimersByTimeAsync(ICE_GATHER_CAP_MS - 1);
    expect(r.bridge.videoStart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(r.bridge.videoStart).toHaveBeenCalledTimes(1);
    r.hub.dispose();
  });

  it('refuses a bad message or a fifth video with "stopped" and its own reason, and ignores a repeated id', async () => {
    const r = videoRig();
    const bad = [{ ...START, id: '' }, { ...START, id: 'x'.repeat(65) }, { ...START, connection: 3 }, { ...START, connection: 'c'.repeat(65) }, { ...START, target: '' }, { ...START, target: 'c'.repeat(129) }];
    for (const m of bad) r.hub.handleFrameMessage(m);
    await flush();
    expect(r.bridge.videoStart).not.toHaveBeenCalled();
    r.hub.handleFrameMessage(START); r.hub.handleFrameMessage(START); // the same id twice
    await flush();
    expect(r.bridge.videoStart).toHaveBeenCalledTimes(1);
    // A start with a usable id is answered "stopped" so the page never waits forever.
    r.hub.handleFrameMessage({ ...START, id: 'bad1', connection: 3 });
    const unreadable = r.posted.at(-1);
    expect(unreadable).toMatchObject({ id: 'bad1', kind: 'state', state: 'stopped' });
    for (let i = 0; i < 3; i++) r.hub.handleFrameMessage({ ...START, id: `k${i}` });
    r.hub.handleFrameMessage({ ...START, id: 'fifth' });
    expect(r.posted.at(-1)).toMatchObject({ id: 'fifth', state: 'stopped' });
    expect(r.posted.at(-1).why).not.toBe(unreadable.why);
    await flush();
    expect(r.bridge.videoStart).toHaveBeenCalledTimes(4);
    expect(r.hub.handleFrameMessage({ type: 'youcoded:socket:open' })).toBe(false);
    r.hub.dispose();
  });

  it('tells the page plainly when main refuses, and releases the peer and element', async () => {
    const r = videoRig();
    r.bridge.videoStart.mockResolvedValueOnce({ ok: false as any, message: 'No camera by that name.' } as any);
    r.hub.handleFrameMessage(START);
    await flush();
    expect(r.states()).toEqual([['starting'], ['stopped', 'No camera by that name.']]);
    expect(r.peers[0].closed).toBe(true);
    expect(r.els[0].removed).toBe(true);
    r.hub.dispose();
  });

  it('applies main\'s answer, holds candidates until it is set, ignores a malformed one, and keeps what main pushed before its own reply', async () => {
    const r = videoRig();
    r.hub.handleFrameMessage(START);
    await flush();
    r.push({ socket: 'lv1', kind: 'video-candidate', candidate: '{"candidate":"candidate:1 1 udp 1 192.168.0.60 5 typ host"}' });
    r.push({ socket: 'lv1', kind: 'video-candidate', candidate: 'not json' });
    expect(r.peers[0].candidates).toEqual([]); // held until the answer is set
    r.push({ socket: 'lv1', kind: 'video-answer', answer: 'v=0 answer' });
    await flush();
    expect(r.peers[0].remote).toEqual([{ type: 'answer', sdp: 'v=0 answer' }]);
    expect(r.peers[0].candidates).toEqual([{ candidate: 'candidate:1 1 udp 1 192.168.0.60 5 typ host' }]);
    r.push({ socket: 'lv1', kind: 'video-candidate', candidate: '{"candidate":"candidate:2 1 udp 1 192.168.0.61 5 typ host"}' });
    await flush();
    expect(r.peers[0].candidates).toHaveLength(2);
    // An event for an id it never mapped is not the page's.
    r.push({ socket: 'lv99', kind: 'video-stopped', why: 'forged' });
    expect(r.states().flat()).not.toContain('forged');
    // Only the video track is shown, muted and playing.
    r.peers[0].emit('track', { track: { kind: 'audio' }, streams: [{ audio: true }] });
    r.peers[0].emit('track', { track: { kind: 'video' }, streams: [{ video: true }] });
    expect(r.els[0]).toMatchObject({ srcObject: { video: true }, plays: 1, muted: true });
    r.hub.dispose();

    // Main can push before the start's own reply reaches the host: nothing is lost.
    const early = videoRig();
    early.bridge.videoStart.mockImplementationOnce(async () => {
      early.push({ socket: 'lv1', kind: 'video-answer', answer: 'v=0 early answer' });
      return { ok: true as const, video: 'lv1' };
    });
    early.hub.handleFrameMessage(START);
    await flush();
    expect(early.peers[0].remote).toEqual([{ type: 'answer', sdp: 'v=0 early answer' }]);
    early.hub.dispose();
  });
});

describe('the camera frame pump: one picture at a time, and none left open', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it('sends a picture and says "playing", makes the next only after the page acks that one, and ignores a wrong or repeated ack', async () => {
    const r = videoRig();
    const { el } = await playing(r);
    el.frame(); await flush();
    expect(r.frames()).toHaveLength(1);
    expect(r.frames()[0]).toMatchObject({ type: 'youcoded:video:event', id: 'v1', kind: 'frame', n: 1 });
    expect(r.states()).toEqual([['starting'], ['playing']]);
    expect(r.transfers[r.posted.indexOf(r.frames()[0])]).toEqual([r.bitmaps[0]]); // transferred, not copied
    el.frame(); await flush(); el.frame(); await flush();
    expect(r.bitmaps).toHaveLength(1); // the page is still drawing
    r.hub.handleFrameMessage(ACK(5));
    r.hub.handleFrameMessage(ACK(1, 'v9'));
    tick(); el.frame(); await flush(); // time has passed, so only the missing ack holds the next picture back
    expect(r.bitmaps).toHaveLength(1);
    r.hub.handleFrameMessage(ACK(1)); r.hub.handleFrameMessage(ACK(1));
    tick(); el.frame(); await flush();
    expect(r.frames().map((f) => f.n)).toEqual([1, 2]);
    el.frame(); await flush();
    expect(r.bitmaps).toHaveLength(2); // the second ack of picture 1 did not free picture 2
    r.hub.dispose();
  });

  it('closes a bitmap that was being made when the video ended, or that cannot be posted, and does not wait for an ack that cannot come', async () => {
    const r = videoRig();
    const { el } = await playing(r);
    r.holdBitmaps(true);
    el.frame(); await flush();
    r.hub.handleFrameMessage({ type: 'youcoded:video:stop', id: 'v1' });
    r.releaseBitmaps(); await flush();
    expect(r.bitmaps[0].closed).toBe(true);
    expect(r.frames()).toHaveLength(0);
    r.hub.dispose();

    const g = videoRig({}, { frameGone: true });
    await playing(g);
    g.els[0].frame(); await flush();
    expect(g.bitmaps[0].closed).toBe(true);
    tick(); g.els[0].frame(); await flush();
    expect(g.bitmaps).toHaveLength(2);
    g.hub.dispose();
  });

  it('makes at most about 15 pictures a second, and asks for a smaller one only when the camera is wider than 1280 pixels', async () => {
    const r = videoRig();
    const { el } = await playing(r);
    for (let i = 1; i <= 30; i++) {
      el.frame(); await flush();
      r.hub.handleFrameMessage(ACK(r.frames().at(-1)?.n));
      tick(33); // a 30 fps camera, a page that acks at once
    }
    expect(r.bitmaps.length).toBeGreaterThanOrEqual(10);
    expect(r.bitmaps.length).toBeLessThanOrEqual(16);
    expect(r.bitmapOpts[0]).toBeUndefined(); // 640 wide: left alone
    el.videoWidth = 1920;
    tick(); el.frame(); await flush();
    expect(r.bitmapOpts.at(-1)).toEqual({ resizeWidth: 1280, resizeQuality: 'low' });
    r.hub.dispose();
  });

  it('reads the track directly when the element\'s frame callback is missing or stalls, and closes a frame that arrives while one is out', async () => {
    const closes: number[] = [];
    const queue: Array<(v: { done: boolean; value?: { close(): void } }) => void> = [];
    const r = videoRig({
      createVideoEl: () => { const e = new FakeEl(); (e as any).requestVideoFrameCallback = undefined; r.els.push(e); return e; },
      createProcessor: () => ({ read: () => new Promise((res) => queue.push(res)), cancel: () => {} }),
    });
    await playing(r);
    let frameNo = 0;
    const feed = async () => { tick(); const n = ++frameNo; queue.shift()!({ done: false, value: { close: () => closes.push(n) } }); await flush(); };
    await feed();
    expect(r.frames()).toHaveLength(1);
    await feed(); // arrives while picture 1 is out: closed, not kept
    expect(closes).toEqual([1, 2]);
    expect(r.bitmaps).toHaveLength(1);
    r.hub.handleFrameMessage(ACK(1));
    await feed();
    expect(r.bitmaps).toHaveLength(2);
    r.hub.dispose();

    let readers = 0;
    const s = videoRig({ createProcessor: () => { readers++; return { read: () => new Promise(() => {}), cancel: () => {} }; } });
    await playing(s);
    expect(readers).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readers).toBe(1);
    s.hub.dispose();
  });
});

describe('when a camera video must stop', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it('stops for the page\'s own request, tells main once, releases the peer and element, and does not echo it back to the page', async () => {
    const r = videoRig();
    const { pc, el } = await playing(r);
    r.hub.handleFrameMessage({ type: 'youcoded:video:stop', id: 'v1' });
    expect(r.bridge.videoStop).toHaveBeenCalledWith({ page: 'personal:home', frame: 'f1', video: 'lv1' });
    expect([pc.closed, el.removed, el.srcObject]).toEqual([true, true, null]);
    expect(r.states()).toEqual([['starting']]);
    r.hub.dispose();
  });

  // Each way a video ends tells the page "stopped" with a reason of its own, and tells main only when main does not already know.
  const CASES: Array<[string, (r: VRig) => Promise<void>, boolean]> = [
    ['main says stopped', async (r) => { await playing(r); r.push({ socket: 'lv1', kind: 'video-stopped', why: 'main\'s own words' }); }, false],
    ['the peer connection fails', async (r) => { const { pc } = await playing(r); pc.connectionState = 'failed'; pc.emit('connectionstatechange'); }, true],
    ['the window is hidden', async (r) => { await playing(r); setVisibility('hidden'); }, true],
    ['the hub ends (frame unmounted or its document changed)', async (r) => { await playing(r); r.hub.dispose(); }, true],
    ['it reaches the time limit', async (r) => { const { el } = await playing(r); el.frame(); await alive(r, VIDEO_MAX_MS); }, true],
    ['the camera never produces a picture', async (r) => { await playing(r); await vi.advanceTimersByTimeAsync(30_000); }, true],
    ['main no longer knows the video (a ping says so)', async (r) => {
      const { el } = await playing(r); el.frame();
      r.bridge.videoPing.mockResolvedValueOnce({ ok: false, message: 'gone' } as any);
      await alive(r, VIDEO_PING_MS);
    }, false],
    ['the connection stays disconnected too long', async (r) => {
      const { pc, el } = await playing(r); el.frame();
      pc.connectionState = 'disconnected'; pc.emit('connectionstatechange');
      await vi.advanceTimersByTimeAsync(DISCONNECT_MS - 1_000);
      pc.connectionState = 'connected'; pc.emit('connectionstatechange'); // it comes back: still playing
      await alive(r, DISCONNECT_MS * 2);
      expect(r.states().at(-1)).toEqual(['playing']);
      pc.connectionState = 'disconnected'; pc.emit('connectionstatechange');
      await vi.advanceTimersByTimeAsync(DISCONNECT_MS + 1);
    }, true],
    ['no picture comes for a while after playing began', async (r) => {
      const { el } = await playing(r); el.frame(); await vi.advanceTimersByTimeAsync(10);
      await alive(r, 10_000);
      expect(r.states().at(-1)).toEqual(['playing']);
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1_000);
    }, true],
  ];
  it('ends each of these ways with a reason of its own, the peer closed, and main told exactly when it must be', async () => {
    const whys: string[] = [];
    for (const [name, run, tellsMain] of CASES) {
      const r = videoRig();
      await run(r);
      whys.push(lastWhy(r));
      expect({ name, closed: r.peers[0].closed, told: r.bridge.videoStop.mock.calls.length }).toEqual({ name, closed: true, told: tellsMain ? 1 : 0 });
      if (name === 'main says stopped') expect(whys.at(-1)).toBe('main\'s own words');
      r.hub.dispose();
      setVisibility('visible');
    }
    expect(new Set(whys).size).toBe(CASES.length);
  });

  it('does not start again when the window is shown, and refuses to start while hidden without building a peer', async () => {
    const r = videoRig();
    await playing(r);
    setVisibility('hidden');
    setVisibility('visible');
    await flush();
    expect(r.bridge.videoStart).toHaveBeenCalledTimes(1);
    r.hub.dispose();

    setVisibility('hidden');
    const h = videoRig();
    h.hub.handleFrameMessage(START);
    await flush();
    expect(h.states()).toHaveLength(1);
    lastWhy(h);
    expect(h.peers).toHaveLength(0);
    expect(h.bridge.videoStart).not.toHaveBeenCalled();
    h.hub.dispose();
  });

  it('stops a late answer or picture after the hub ends, and closes main\'s video if the page stopped it while main was still answering', async () => {
    const r = videoRig();
    const { pc } = await playing(r);
    r.hub.dispose();
    r.push({ socket: 'lv1', kind: 'video-answer', answer: 'late' });
    expect(pc.remote).toEqual([{ type: 'answer', sdp: 'v=0 answer' }]);

    const s = videoRig();
    let release!: () => void;
    s.bridge.videoStart.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true as const, video: 'lv7' }); }));
    s.hub.handleFrameMessage(START);
    await flush();
    s.hub.handleFrameMessage({ type: 'youcoded:video:stop', id: 'v1' });
    release();
    await flush();
    expect(s.bridge.videoStop).toHaveBeenCalledWith({ page: 'personal:home', frame: 'f1', video: 'lv7' });
    s.hub.dispose();
  });

  it('pings main every 20 seconds while visible, and not at all while hidden', async () => {
    const r = videoRig();
    const { el } = await playing(r);
    el.frame();
    await alive(r, VIDEO_PING_MS * 2);
    expect(r.bridge.videoPing).toHaveBeenCalledTimes(2);
    expect(r.bridge.videoPing).toHaveBeenCalledWith({ page: 'personal:home', frame: 'f1', video: 'lv1' });
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(VIDEO_PING_MS * 3);
    expect(r.bridge.videoPing).toHaveBeenCalledTimes(2);
    r.hub.dispose();
  });
});

describe('a camera video wired to a frame', () => {
  it('starts for a message from the page\'s own frame, not a stranger\'s, and stops on unmount', async () => {
    const r = videoRig();
    const frameWindow = { postMessage: vi.fn() };
    const frameRef = { current: { contentWindow: frameWindow } as unknown as HTMLIFrameElement };
    const bridge = { ...r.bridge, videoPlayback: { createPeer: () => { const p = new FakePeer(); r.peers.push(p); return p; }, createVideoEl: () => { const e = new FakeEl(); r.els.push(e); return e; } } };
    const { unmount } = renderHook(() => usePageSockets(frameRef, 'personal:home', true, 'doc1', () => bridge as any));
    window.dispatchEvent(new MessageEvent('message', { data: START, source: {} as MessageEventSource }));
    await flush();
    expect(r.bridge.videoStart).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data: START, source: frameWindow as unknown as MessageEventSource }));
    await waitFor(() => expect(r.bridge.videoStart).toHaveBeenCalledTimes(1));
    expect(frameWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'youcoded:video:event', kind: 'state', state: 'starting' }), '*', undefined);
    unmount();
    expect(r.bridge.videoStop).toHaveBeenCalledTimes(1);
    expect(r.peers[0].closed).toBe(true);
  });
});
