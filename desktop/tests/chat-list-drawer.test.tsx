// @vitest-environment jsdom
// The files pane beside a chat (SessionDrawer), driven the way a person uses it: open it, tap a file,
// preview a past chat, press its buttons, hit Escape. ONE fake artifact store for the whole file; it
// redraws the pane when a test changes the state (like the real store) and counts the pane's own renders.
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within, cleanup } from '@testing-library/react';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactRecord } from '../src/shared/artifacts/types';
import { COPY } from '../src/shared/chatsearch-refs';
import { __resetMissingArtifactsCache } from '../src/renderer/hooks/useMissingArtifacts';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { NARROW_VIEWPORT_QUERY } from '../src/renderer/hooks/use-narrow-viewport';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { previewPage } from './helpers/preview-page';
import { resetOfficeAvailabilityForTests } from '../src/renderer/components/office/office-availability';

const mocks = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn(), listeners: new Set<() => void>(), bodyRuns: 0, rowRenders: 0, showDeleted: vi.fn() }));

// WHY a subscribing fake: the pane is React.memo'd, so a changed state only reaches it if the store redraws
// its consumers. WHY count useArtifactDispatch: called once in the pane's own body, so it counts the pane's renders.
vi.mock('../src/renderer/state/ArtifactContext', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/state/ArtifactContext')>();
  const { useReducer, useEffect } = await import('react');
  return {
    ...real,
    useArtifactDispatch: () => {
      mocks.bodyRuns++;
      const [, redraw] = useReducer((n: number) => n + 1, 0);
      useEffect(() => { const l = () => redraw(); mocks.listeners.add(l); return () => { mocks.listeners.delete(l); }; }, []);
      return mocks.dispatch;
    },
    useArtifactSelector: (select: (s: any) => unknown) => select(mocks.state),
    useArtifactDispatchOptional: () => mocks.dispatch,
    useArtifactSelectorOptional: (select: (s: any) => unknown) => select(mocks.state),
  };
});
// WHY: counts file-ROW renders (a row calls this once per render) while the real function still runs.
vi.mock('../src/renderer/utils/format-time', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/utils/format-time')>();
  return { ...real, formatRelativeTime: (w: number | string) => { mocks.rowRenders++; return real.formatRelativeTime(w); } };
});
// The real theme hook reads storage/fonts on mount; give the pane only the fields it reads.
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ hideCodeAndConfigs: false, setHideCodeAndConfigs: vi.fn(), showDeletedArtifacts: false, setShowDeletedArtifacts: mocks.showDeleted, drawerWidth: 420, setDrawerWidth: vi.fn(), resetDrawerWidth: vi.fn() }),
}));
import { SessionDrawer } from '../src/renderer/components/SessionDrawer';

const ROOT = '/home/u/proj';
const unsupported = Object.assign(new Error('remote-unsupported: shell:open-path'), { code: 'REMOTE_UNSUPPORTED' });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); }); // for negative checks: let a late toast arrive

function rec(id: string, path: string, over: Partial<ArtifactRecord> = {}): ArtifactRecord {
  const ts = new Date().toISOString();
  return { id, path, kind: 'internal', absolutePath: null, lastModified: ts, status: 'active',
    versions: [{ id: `v-${id}`, ts, sessionId: 'sess', type: 'create', author: 'agent' }], comments: [], tags: [], ...over } as ArtifactRecord;
}

let toasts: string[] = [];
const onToast = (e: Event) => toasts.push((e as CustomEvent).detail.message);
let narrow = false;

beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
beforeEach(() => {
  toasts = [];
  mocks.dispatch = vi.fn();
  mocks.showDeleted = vi.fn();
  narrow = false;
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} takeRecords() { return []; } });
  (window as any).matchMedia = (q: string) => ({ matches: narrow && q === NARROW_VIEWPORT_QUERY, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
  window.addEventListener(APP_NOTICE_EVENT, onToast);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  // WHY unmount FIRST: hooks run last-registered-first, so this file's afterEach beat the shared unmount in
  // setup-dom.ts and un-stubbed IntersectionObserver while a just-painted file row's thumbnail effect was still
  // queued. The effect then ran with no observer: "ReferenceError: IntersectionObserver is not defined" (CI
  // 49169269488, only when the test ended right as the held list painted). Unmounting cancels the queued effect.
  cleanup();
  window.removeEventListener(APP_NOTICE_EVENT, onToast);
  mocks.listeners.clear();
  __resetMissingArtifactsCache();
  delete (window as any).claude;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface MountOpts {
  state?: Record<string, any>;
  artifacts?: Record<string, any>;
  claude?: Record<string, any>;
  props?: Record<string, any>;
  /** Wrap the pane (siblings, providers). */
  wrap?: (pane: React.ReactElement) => React.ReactElement;
}

/** One mount: a full fake window.claude (every part the pane or its preview reads) plus the fake store. */
function mount(o: MountOpts = {}) {
  const api: Record<string, any> = {
    get: vi.fn(() => new Promise(() => {})), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
    listSession: vi.fn().mockResolvedValue({ ok: true, artifacts: [] }), onChanged: undefined, ...o.artifacts,
  };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES, artifacts: api, shell: {},
    chatsearch: { read: vi.fn(async (r: { id: string }) => previewPage(r.id, [])), resolve: vi.fn().mockResolvedValue({ ok: true, results: [] }) },
    session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }), setTag: vi.fn().mockResolvedValue({ ok: true }), setNote: vi.fn().mockResolvedValue({ ok: true }), setFlag: vi.fn().mockResolvedValue({ ok: true }) },
    tags: { list: vi.fn().mockResolvedValue([]), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    defaults: { get: vi.fn().mockResolvedValue({ model: 'sonnet', skipPermissions: false }) },
    ...o.claude,
  };
  mocks.state = { ...initialArtifactState, sessionArtifacts: { sess: [] }, drawerOpenBySession: { sess: true }, activeArtifactBySession: {}, ...o.state };
  const props = { sessionId: 'sess', projectRoot: ROOT, cwd: ROOT, projectId: 'p1', projectName: 'proj', ...o.props };
  const pane = <SessionDrawer {...(props as any)} />;
  const utils = render(o.wrap ? o.wrap(pane) : pane);
  return { ...utils, api, dispatch: mocks.dispatch, props };
}
/** Change the fake store the way a context update would. */
const setStore = (patch: Record<string, any>) => act(() => { mocks.state = { ...mocks.state, ...patch }; for (const l of mocks.listeners) l(); });
const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const fileRow = (name: string) => screen.getByText(name).closest('button')!;
const header = () => document.querySelector('[data-session-files-header]') as HTMLElement;

describe('opening the files pane', () => {
  it.each([
    ['opens', { drawerOpenBySession: { sess: true } }, ROOT, true],
    ['is closed', { drawerOpenBySession: { sess: false } }, ROOT, false],
    ['has no project folder resolved yet', { drawerOpenBySession: { sess: true } }, '', false],
  ])('lists the chat\'s files only when the pane %s', async (_n, state, root, lists) => {
    const { api, dispatch } = mount({ state, props: { projectRoot: root, cwd: '' }, artifacts: { listSession: vi.fn().mockResolvedValue({ ok: true, artifacts: [{ id: 'a1', path: `${ROOT}/x.ts` }] }) } });
    if (lists) {
      // WHY: the pane lists its own chat, against the RESOLVED root, rather than relying on transcript replay to fill it
      await waitFor(() => expect(api.listSession).toHaveBeenCalledWith('sess', ROOT));
      await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'SESSION_ARTIFACTS_LOADED', sessionId: 'sess' })));
    } else {
      await settle();
      expect(api.listSession).not.toHaveBeenCalled();
    }
  });

  it('describes a file by what THIS chat did to it, ignoring other chats\' edits', async () => {
    const h = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
    const a = rec('a1', 'PITFALLS.md', { lastModified: h(24 * 7), versions: [
      { id: 'v1', ts: h(24 * 21), sessionId: 'old-1', type: 'create', author: 'agent' },
      { id: 'v2', ts: h(24 * 7), sessionId: 'old-2', type: 'edit', author: 'agent' },
      { id: 'v3', ts: h(3), sessionId: 'sess', type: 'read', author: 'agent' }] });
    mount({ state: { sessionArtifacts: { sess: [a] } } });
    const row = await waitFor(() => fileRow('PITFALLS.md'));
    expect(row.textContent).toMatch(/view/i);          // a read here, not "edited"
    expect(row.textContent).not.toMatch(/edit|creat/i);
    expect(row.textContent).toMatch(/3\s*h/);          // this chat's read (3h ago), not the 7-day-old record time
  });

  it('holds the list for the on-disk check, but never blanks it forever', async () => {
    const state = { sessionArtifacts: { sess: [rec('a1', 'out/report.md')] } };
    // No folder to check against: nothing is held and no check is issued.
    const first = mount({ state, props: { cwd: '' } });
    expect(screen.queryByText('report.md')).toBeTruthy();
    expect(first.api.checkExistence).not.toHaveBeenCalled();
    first.unmount();
    // A check that never answers: held briefly, then painted anyway.
    mount({ state, artifacts: { checkExistence: vi.fn(() => new Promise(() => {})) } });
    expect(screen.queryByText('report.md')).toBeNull();
    // WHY 10s: the hold is half a second of real time; on a stalled machine 3s was once not enough.
    await waitFor(() => expect(screen.queryByText('report.md')).toBeTruthy(), { timeout: 10_000 });
  });
});

describe('a files pane with nothing to list', () => {
  it('says so when the computer refuses to list the files, instead of showing none', async () => {
    mount({ artifacts: { listSession: vi.fn().mockResolvedValue({ ok: false, error: 'not-allowed' }) } });
    const said = await screen.findByText(/not-allowed/);
    expect(said.textContent).toMatch(/couldn.t load/i);
  });

  it('when every file of the chat is gone it says so and offers to show them, never that none were written', async () => {
    mount({ state: { sessionArtifacts: { sess: [rec('g', 'out/gone.md', { status: 'deleted', versions: [] })] } } });
    expect(await screen.findByText(/moved or deleted/i)).toBeInTheDocument();
    expect(screen.queryByText(/nothing here/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show deleted/i }));
    expect(mocks.showDeleted).toHaveBeenCalledWith(true);
  });
});

describe('with a file open', () => {
  const open = (path: string, claude: Record<string, any> = {}) => mount({
    state: { sessionArtifacts: { sess: [rec('a1', path)] }, activeArtifactBySession: { sess: 'a1' } },
    artifacts: { get: vi.fn().mockResolvedValue({ ok: true, content: 'hello', absolutePath: `${ROOT}/${path}` }) },
    claude,
  });

  it('keeps the list open while the file scrolls itself, and closes it on the person\'s wheel or swipe', () => {
    const { container } = open('a.md');
    const list = () => container.querySelector('.drawer-body')!.hasAttribute('data-list-open');
    const pane = () => container.querySelector('.artifact-content-pane')!;
    const show = () => fireEvent.click(screen.getByRole('button', { name: 'Show list' }));
    show();
    fireEvent.scroll(pane());
    expect(list()).toBe(true);
    fireEvent.wheel(pane());
    expect(list()).toBe(false);
    show();
    fireEvent.touchMove(pane());
    expect(list()).toBe(false);
  });

  it('offers a Word file its Office versions, and keeps them through a redraw without asking again', async () => {
    resetOfficeAvailabilityForTests();
    const versions = vi.fn().mockResolvedValue([]);
    const { rerender, props } = open('Essay.docx', { office: { status: vi.fn().mockResolvedValue({ available: true }), versions } });
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier versions' }));
    await screen.findByText(/no earlier versions/i);
    rerender(<SessionDrawer {...(props as any)} projectName="proj2" />);
    expect(screen.getByText(/no earlier versions/i)).toBeInTheDocument();
    expect(versions).toHaveBeenCalledTimes(1);
    expect(versions).toHaveBeenCalledWith(`${ROOT}/Essay.docx`);
  });
});

describe('tapping a file path in the chat', () => {
  const pending = (p: string | null, extra: Record<string, any> = {}) => ({ pillPending: { sess: p }, ...extra });
  const opening = (name: string) => screen.queryByText(new RegExp(name.replace('.', '\\.')));
  const emptyState = () => screen.queryByText(/nothing here/i);

  it('says it is opening the file (politely announced) instead of "nothing here", and drops the note when done', async () => {
    const { api } = mount({ state: pending('CLAUDE.md') });
    await waitFor(() => expect(api.listSession).toHaveBeenCalled());
    expect(opening('CLAUDE.md')!.getAttribute('aria-live')).toBe('polite');
    expect(emptyState()).toBeNull();
    await setStore(pending(null));
    expect(opening('CLAUDE.md')).toBeNull();
    expect(emptyState()).toBeTruthy(); // control: the empty state is what hides while a tap is pending
  });

  it('also hides the list\'s load error while pending, and shows it again afterwards', async () => {
    mount({ artifacts: { listSession: vi.fn().mockRejectedValue(new Error('socket closed')) } });
    await screen.findByText(/couldn.t load/i);       // positive signal first
    await setStore(pending('CLAUDE.md'));
    expect(screen.queryByText(/couldn.t load/i)).toBeNull();
    expect(opening('CLAUDE.md')).toBeTruthy();
    await setStore(pending(null));
    expect(screen.queryByText(/couldn.t load/i)).toBeTruthy();
  });

  it('says it on a phone-width screen too', async () => {
    narrow = true;
    mount({ state: pending('report.xlsx') });
    await waitFor(() => expect(opening('report.xlsx')).toBeTruthy());
    expect(emptyState()).toBeNull();
  });

  describe('with a file already open', () => {
    const tracked = rec('a1', 'notes.md');
    const open = { sessionArtifacts: { sess: [tracked] }, activeArtifactBySession: { sess: 'a1' } };
    const artifacts = { get: vi.fn().mockResolvedValue({ ok: true, content: '# notes', orphan: false, binary: false, truncated: false, sizeBytes: 7, mtimeMs: 1 }), onChanged: () => () => {} };

    it('puts no "opening" note over it while the next tap is looked up', async () => {
      const { api } = mount({ state: { ...open, ...pending('CLAUDE.md') }, artifacts: { ...artifacts, listSession: vi.fn().mockResolvedValue({ ok: true, artifacts: [tracked] }) } });
      await waitFor(() => expect(api.listSession).toHaveBeenCalled());
      expect(opening('CLAUDE.md')).toBeNull();
    });
    it('shows a "could not open" note over the open file, where it is seen (the list is hidden)', async () => {
      mount({ state: { ...open, pillError: { sess: 'Couldn’t open old.png — it isn’t here.' } }, artifacts });
      // The collapsed list keeps its own unseen copy; the one over the file must exist too.
      const notes = await screen.findAllByText(/old\.png/);
      expect(notes.some((n) => n.closest('.drawer-content'))).toBe(true);
    });
  });
});

describe('the files pane while the chat streams a reply', () => {
  const rows = [rec('a1', 'perf-small.ts'), rec('a2', 'perf-big.ts')];
  async function settled(opts: MountOpts = {}) {
    const m = mount({ ...opts, state: { sessionArtifacts: { sess: rows }, ...opts.state } });
    await waitFor(() => expect(m.api.checkExistence).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    return m;
  }

  it('does not redraw when its parent does and its props are unchanged', async () => {
    let bump: () => void = () => {};
    function Streamer() { const [n, setN] = useState(0); bump = () => setN((t) => t + 1); return <div data-n={n}><SessionDrawer sessionId="sess" cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="proj" /></div>; }
    const m = await settled({ wrap: () => <Streamer /> });
    expect(m.api.listSession).toHaveBeenCalled();
    mocks.bodyRuns = 0;
    for (let i = 0; i < 40; i++) await act(async () => { bump(); });
    expect(mocks.bodyRuns).toBe(0);
  });

  it('typing in the search box does not redraw rows whose visibility did not change', async () => {
    await settled();
    expect(mocks.rowRenders).toBeGreaterThan(0); // the counter is wired up (both rows painted at mount)
    mocks.rowRenders = 0;
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'perf' } }); // matches both
    await act(async () => {});
    expect(mocks.rowRenders).toBe(0);
  });

  it('row buttons act on the CURRENT chat after the pane is pointed at another, not the first one', async () => {
    // WHY: the rows share ONE stable select/remove callback for the pane's life; if it closed over the first
    // chat's id, a click after switching chats would act on the wrong chat.
    const other = rec('b1', 'other.ts', { versions: [{ id: 'vb', ts: new Date().toISOString(), sessionId: 's2', type: 'create', author: 'agent' }] });
    const m = await settled({ state: { drawerOpenBySession: { sess: true, s2: true }, sessionArtifacts: { sess: rows, s2: [other] } },
      artifacts: { removeRecord: vi.fn().mockResolvedValue({ ok: true }), get: vi.fn().mockResolvedValue({ ok: true, content: '' }) } });
    fireEvent.click(fileRow('perf-small.ts'));
    expect(m.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 'sess', artifactId: 'a1' }));
    m.dispatch.mockClear();

    m.rerender(<SessionDrawer sessionId="s2" cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="proj" />);
    await waitFor(() => expect(screen.getByText('other.ts')).toBeTruthy());
    fireEvent.click(fileRow('other.ts'));
    expect(m.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 's2', artifactId: 'b1' }));

    // Removing the now-active file must clear it for THIS chat (needs the current active id, not a frozen one).
    mocks.state.activeArtifactBySession.s2 = 'b1';
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'other' } });
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /^remove other\.ts/i }));
    await waitFor(() => expect(m.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: 's2' })));
    expect(m.api.removeRecord).toHaveBeenCalledWith(ROOT, 'b1');
  });
});

describe('previewing a past conversation', () => {
  const PREVIEW = { provider: 'claude' as 'claude' | 'native', id: 'abc', title: 'A conversation about the drawer' };
  const ok = (o: Record<string, any> = {}) => ({ status: 'ok', id: PREVIEW.id, provider: 'claude', title: PREVIEW.title, projectName: 'proj', originalPath: ROOT,
    lastActive: '2026-08-20T00:00:00.000Z', createdAt: '2026-08-19T00:00:00.000Z', tags: [], complete: false, tombstone: false, projectSlug: 'proj-slug',
    projectPath: ROOT, missingProject: false, notSyncedYet: false, ...o });
  const TAGS = [{ id: 'tag_work', label: 'work', color: 'tag-blue', archived: false, createdAt: '' }];
  const preview = (row: any, claude: Record<string, any> = {}, p = PREVIEW) => mount({
    state: { activeSessionPreviewBySession: { sess: p } },
    claude: { chatsearch: { read: vi.fn(async (r: { id: string }) => previewPage(r.id, [])), resolve: vi.fn().mockResolvedValue({ ok: true, results: row ? [row] : [{ status: 'unknown', query: '' }] }) }, tags: { list: vi.fn().mockResolvedValue(TAGS) }, ...claude } });
  const resumeBtn = () => screen.queryByRole('button', { name: /resume session/i });
  const organize = async () => { await screen.findByText(PREVIEW.title); fireEvent.click(screen.getByRole('button', { name: new RegExp(`organize.*${PREVIEW.title}`, 'i') })); };

  it('uses one top bar: the title in the file-name slot, one close that closes the pane, and a list toggle', async () => {
    const m = preview(null);
    expect(await screen.findByText(PREVIEW.title)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^close$/i })).toHaveLength(1); // not a second one from the preview itself
    const body = document.querySelector('.drawer-body') as HTMLElement;
    expect(body.getAttribute('data-list-open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show list/i }));
    expect(body.getAttribute('data-list-open')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /hide list/i }));
    expect(body.getAttribute('data-list-open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    expect(m.dispatch).toHaveBeenCalledWith({ type: 'DRAWER_CLOSED', sessionId: 'sess' });
  });

  it('falls back to the shared untitled copy for a conversation with no title', async () => {
    preview(null, {}, { provider: 'native', id: 'xyz', title: '' });
    expect(await screen.findByText(COPY.untitled)).toBeTruthy();
  });

  it.each([
    ['is resumable', ok(), true, null],
    ['has no project folder on this device', ok({ missingProject: true, projectSlug: '', projectPath: '' }), false, COPY.resumeMissingProject],
    ['has not synced to this device yet', ok({ notSyncedYet: true }), false, COPY.resumeNotSynced],
  ])('offers Resume only when the conversation %s, and says why when it cannot', async (_n, row, offered, why) => {
    preview(row);
    if (offered) {
      await waitFor(() => expect(resumeBtn()).toBeTruthy());
      expect(resumeBtn()).not.toBeDisabled();
      expect(screen.queryByRole('switch', { name: /new window/i })).toBeNull();   // a resume from here always opens a tab
    } else {
      await waitFor(() => expect(screen.getAllByText(why!).length).toBeGreaterThan(0));
      expect(resumeBtn()).toBeNull();
    }
  });

  it('keeps Resume off on the assistant lane until a model is picked, with no skip-permissions switch', async () => {
    preview(ok({ provider: 'native' }), {}, { ...PREVIEW, provider: 'native' });
    await waitFor(() => expect(resumeBtn()).toBeTruthy());
    expect(resumeBtn()).toBeDisabled();
    expect(screen.queryByRole('switch', { name: /skip permissions/i })).toBeNull();
  });

  it('Resume hands the app the conversation and the picked options', async () => {
    preview(ok({ projectSlug: 'my-slug', projectPath: '/my/path' }));
    await waitFor(() => expect(resumeBtn()).toBeTruthy());
    const heard = vi.fn();
    const listen = (e: any) => heard(e.detail);
    window.addEventListener('youcoded:resume-session', listen);
    fireEvent.click(resumeBtn()!);
    window.removeEventListener('youcoded:resume-session', listen);
    await waitFor(() => expect(heard).toHaveBeenCalledWith({ claudeSessionId: PREVIEW.id, projectSlug: 'my-slug', projectPath: '/my/path', provider: 'claude', model: 'sonnet', dangerous: false, binding: undefined }));
  });

  it('shows Complete as the meta store has it, and toggling writes the flag', async () => {
    const setFlag = vi.fn().mockResolvedValue({ ok: true });
    preview(ok(), { session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: { complete: true } }), setFlag } });
    fireEvent.click(await screen.findByRole('button', { name: /not complete/i }));
    expect(setFlag).toHaveBeenCalledWith(PREVIEW.id, 'complete', false);
  });

  describe('the tag and note sheet reads and writes the meta store', () => {
    it('opens with what the store answered, not the search index', async () => {
      preview(ok(), { session: { getMeta: vi.fn().mockResolvedValue({ tags: ['tag_work'], note: 'a note', supported: true, flags: {} }) } });
      await organize();
      expect(await screen.findByPlaceholderText(/tag/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /remove work/i })).toBeInTheDocument();
      expect(screen.getByText(/a note/)).toBeInTheDocument();
    });

    it.each([[true, 'keeps'], [false, 'rolls back']])('with a write that answers ok=%s, a tag apply %s', async (okWrite) => {
      const setTag = vi.fn().mockResolvedValue({ ok: okWrite });
      preview(ok(), { session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }), setTag, setNote: vi.fn() } });
      await organize();
      fireEvent.click(await screen.findByRole('button', { name: /add work/i }));
      expect(screen.getByRole('button', { name: /remove work/i })).toBeInTheDocument(); // optimistic, before the write answers
      await waitFor(() => expect(setTag).toHaveBeenCalledWith(PREVIEW.id, 'tag_work', true));
      // A failed write must not look like it succeeded.
      await waitFor(() => expect(screen.getByRole('button', { name: okWrite ? /remove work/i : /add work/i })).toBeInTheDocument());
    });

    it.each([[true, 'edited'], [false, 'original']])('with a note write that answers ok=%s, the note ends as "%s"', async (okWrite, shown) => {
      const setNote = vi.fn().mockResolvedValue({ ok: okWrite });
      preview(ok(), { session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'original', supported: true, flags: {} }), setNote } });
      await organize();
      await waitFor(() => expect(document.querySelector('[data-hint*="note" i]')).toBeTruthy());
      fireEvent.click(document.querySelector('[data-hint*="note" i]')!); // the hover hint is the control's only name
      const field = screen.getByRole('textbox', { name: /note/i });
      expect(field).toHaveValue('original');
      fireEvent.change(field, { target: { value: 'edited' } });
      fireEvent.blur(field);
      await waitFor(() => expect(setNote).toHaveBeenCalledWith(PREVIEW.id, 'edited'));
      await waitFor(() => expect(screen.getByText(new RegExp(shown))).toBeInTheDocument());
    });
  });
});

describe('Escape beside the chat', () => {
  // WHY: stopping the assistant is never harder with the files pane open. From the chat box Escape takes the pane
  // at most one step, then reaches the chat's stop handler; with focus inside the pane each Escape peels a layer.
  function open() {
    const tracked = rec('a1', 'notes.md');
    const stop = vi.fn();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) stop(); };
    window.addEventListener('keydown', onKey);
    const m = mount({ state: { sessionArtifacts: { sess: [tracked] }, activeArtifactBySession: { sess: 'a1' } },
      wrap: (pane) => <EscCloseProvider><input data-testid="chat-box" />{pane}</EscCloseProvider> });
    return { ...m, stop, press: (el: Element) => fireEvent.keyDown(el, { key: 'Escape' }), off: () => window.removeEventListener('keydown', onKey) };
  }
  it('from the chat box the second Escape reaches the stop handler', () => {
    const m = open();
    const chat = screen.getByTestId('chat-box');
    chat.focus();
    m.press(chat);
    expect(m.dispatch).toHaveBeenCalledTimes(1);
    expect(m.stop).not.toHaveBeenCalled();
    m.press(chat); m.press(chat);
    expect(m.stop).toHaveBeenCalledTimes(2);
    m.off();
  });
  it('with focus inside the pane each Escape peels one of its layers and never stops the assistant', () => {
    const m = open();
    const inside = m.container.querySelector('aside button') as HTMLElement;
    inside.focus();
    m.press(inside); m.press(inside); m.press(inside);
    expect(m.dispatch).toHaveBeenCalledTimes(3);
    expect(m.stop).not.toHaveBeenCalled();
    m.off();
  });
});

describe('a file-pane button that fails says so, and a success stays quiet', () => {
  const state = { sessionArtifacts: { sess: [rec('a1', 'notes.md')] }, activeArtifactBySession: { sess: 'a1' } };
  const clip = (writeText: () => Promise<void>, legacy: boolean) => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    (document as any).execCommand = vi.fn(() => legacy);
  };
  afterEach(() => { delete (navigator as any).clipboard; delete (document as any).execCommand; });

  it('Copy path: a failed copy is announced; a good copy ticks "Copied", copies the full path, and cancels its reset on close', async () => {
    clip(() => Promise.reject(new Error('denied')), false);
    mount({ state });
    await press(/copy path/i);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    document.body.innerHTML = '';

    const writeText = vi.fn().mockResolvedValue(undefined);
    clip(writeText, false);
    const set = vi.spyOn(window, 'setTimeout');
    const clear = vi.spyOn(window, 'clearTimeout');
    toasts = [];
    const m = mount({ state });
    await press(/copy path/i);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /copied/i })).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith(`${ROOT}/notes.md`);
    expect(toasts).toEqual([]);
    // WHY: the tick's reset must be cancelled when the pane closes, or it fires on a gone component.
    const id = set.mock.results[set.mock.calls.findIndex((c) => c[1] === 1500)].value;
    m.unmount();
    expect(clear).toHaveBeenCalledWith(id);
  });

  it.each([
    ['the computer answers with an error text', vi.fn().mockResolvedValue('No application is associated'), 1],
    ['the call is rejected', vi.fn().mockRejectedValue(new Error('ipc closed')), 1],
    ['it opens fine (empty answer)', vi.fn().mockResolvedValue(''), 0],
    ['the call is "not available here"', vi.fn().mockRejectedValue(unsupported), 0],
  ])('Open with the default app: when %s, announces %i failure(s)', async (_n, openPath, count) => {
    mount({ state, claude: { shell: { openPath } } });
    await press(/default app/i);
    await vi.waitFor(() => expect(openPath).toHaveBeenCalledWith(`${ROOT}/notes.md`, expect.any(String)));
    await settle();
    expect(toasts).toHaveLength(count);
  });

  describe('Remove from list', () => {
    // The list is collapsed while a file is open: show it, let the pane's own read finish, then press the row's remove button.
    async function remove(removeRecord: any) {
      const m = mount({ state, artifacts: { removeRecord, listSession: vi.fn().mockResolvedValue({ ok: true, artifacts: [rec('a1', 'notes.md')] }) } });
      await press(/show list/i);
      await vi.waitFor(() => expect(m.api.listSession).toHaveBeenCalled());
      await settle();
      m.api.listSession.mockClear(); m.dispatch.mockClear();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /^remove notes\.md/i })); });
      await settle();
      return m;
    }
    it.each([
      ['a refusal', vi.fn().mockResolvedValue({ ok: false, error: 'write conflict' }), 1],
      ['a rejected call', vi.fn().mockRejectedValue(new Error('ipc closed')), 1],
      ['a rejection "not available here"', vi.fn().mockRejectedValue(unsupported), 0],
      ['a phone with no removeRecord at all', undefined, 0],
    ])('%s leaves the list alone and announces %i failure(s)', async (_n, removeRecord, count) => {
      const m = await remove(removeRecord);
      expect(toasts).toHaveLength(count);
      expect(m.api.listSession).not.toHaveBeenCalled();
      expect(m.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ACTIVE_ARTIFACT_CLEARED' }));
    });
    it('a removal that works re-reads the list, clears the open file and says nothing', async () => {
      const m = await remove(vi.fn().mockResolvedValue({ ok: true }));
      expect(m.api.listSession).toHaveBeenCalled();
      expect(m.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'SESSION_ARTIFACTS_LOADED' }));
      expect(toasts).toEqual([]);
    });
  });

  describe('rename', () => {
    async function rename(impl: any) {
      const m = mount({ state, artifacts: { rename: impl } });
      fireEvent.click(within(header()).getByText('notes.md').closest('button')!);
      const input = within(header()).getByRole('textbox') as HTMLInputElement;
      await act(async () => { fireEvent.change(input, { target: { value: 'renamed' } }); });
      const before = header().textContent;
      expect(within(header()).queryByRole('alert')).toBeNull(); // no failure note before anything has failed
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      return { ...m, input, before, noteText: () => header().textContent!.replace(before!, '') };
    }
    it('a rejected rename keeps the field open with what was typed and shows an error note', async () => {
      const r = await rename(vi.fn().mockRejectedValue(new Error('ipc closed')));
      await waitFor(() => expect(header().textContent!.length).toBeGreaterThan(r.before!.length));
      expect(within(header()).getByRole('alert')).toBeInTheDocument();
      expect(r.input).toBeInTheDocument();
      expect(r.input.value).toBe('renamed');
    });
    it('a host refusal shows its own reason, different from the generic one', async () => {
      const generic = await rename(vi.fn().mockRejectedValue(new Error('x')));
      await waitFor(() => expect(header().textContent!.length).toBeGreaterThan(generic.before!.length));
      const genericText = header().textContent;
      generic.unmount();
      const named = await rename(vi.fn().mockResolvedValue({ ok: false, error: 'name-taken' }));
      await waitFor(() => expect(header().textContent!.length).toBeGreaterThan(named.before!.length));
      expect(header().textContent).not.toBe(genericText);
    });
    it('"not available here" closes the field quietly', async () => {
      await rename(vi.fn().mockRejectedValue(unsupported));
      await waitFor(() => expect(within(header()).queryByRole('textbox')).toBeNull());
      expect(toasts).toEqual([]);
    });
    it('a rename that works closes the field and re-reads the list', async () => {
      const r = await rename(vi.fn().mockResolvedValue({ ok: true }));
      await waitFor(() => expect(r.api.listSession).toHaveBeenCalled());
      await waitFor(() => expect(within(header()).queryByRole('textbox')).toBeNull());
      expect(within(header()).queryByRole('alert')).toBeNull();
      expect(toasts).toEqual([]);
    });
  });
});
