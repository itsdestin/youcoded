// @vitest-environment jsdom
// The chat's file list when files were deleted, and a side panel too thin for list and file together.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { ArtifactContext, ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import type { ArtifactAction } from '../src/renderer/state/artifact-actions';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactRecord } from '../src/shared/artifacts/types';
import { __resetMissingArtifactsCache } from '../src/renderer/hooks/useMissingArtifacts';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const setShowDeleted = vi.fn();
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ hideCodeAndConfigs: false, setHideCodeAndConfigs: vi.fn(), showDeletedArtifacts: false, setShowDeletedArtifacts: setShowDeleted, drawerWidth: 420, setDrawerWidth: vi.fn(), resetDrawerWidth: vi.fn() }),
}));
import { SessionDrawer } from '../src/renderer/components/SessionDrawer';

const file = (id: string, status: 'active' | 'deleted'): ArtifactRecord => ({
  id, path: `${id}.md`, kind: 'internal', absolutePath: null, lastModified: new Date().toISOString(), status,
  versions: [{ id: 'v1', ts: new Date().toISOString(), sessionId: 'sess', type: 'create', author: 'agent' }], comments: [], tags: [],
});

let width = 800;
beforeAll(() => {
  (window as any).IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} takeRecords() { return []; } };
});
beforeEach(() => {
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (window as any).ResizeObserver = class {
    constructor(private cb: (e: any[]) => void) {}
    observe(el: Element) { this.cb([{ target: el, contentRect: { width, height: 600 } }]); }
    disconnect() {} unobserve() {}
  };
});
afterEach(() => { cleanup(); __resetMissingArtifactsCache(); delete (window as any).claude; setShowDeleted.mockClear(); width = 800; });

async function mount(artifacts: ArtifactRecord[], activeId?: string, read: () => Promise<unknown> = () => new Promise(() => {})) {
  const dispatch = vi.fn();
  (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: {}, artifacts: {
    get: vi.fn(read), onChanged: () => () => {},
    checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
    listSession: vi.fn().mockResolvedValue({ ok: true, artifacts }),
  } };
  const state = { ...initialArtifactState, sessionArtifacts: { sess: artifacts }, drawerOpenBySession: { sess: true }, activeArtifactBySession: { sess: activeId ?? null } };
  const tree = (value: typeof state) => <ArtifactContext.Provider value={{ state: value, dispatch }}>
    <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="p" projectName="proj" />
  </ArtifactContext.Provider>;
  const view = render(tree(state));
  await act(async () => {});
  return view;
}

describe('deleted files under a list that still has files', () => {
  it('says how many are hidden and shows them on request', async () => {
    await mount([file('a', 'active'), file('b', 'deleted'), file('c', 'deleted')]);
    expect(screen.getByText('2 deleted')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(setShowDeleted).toHaveBeenCalledWith(true);
  });
  it('says nothing when nothing is hidden', async () => {
    await mount([file('a', 'active')]);
    expect(screen.queryByText(/deleted/)).toBeNull();
  });
});

// Both float over the bottom of the file, so the button must stand above the bar (on a phone the bar is two lines tall).
describe('the Comments button over a large file', () => {
  const big = (truncated: boolean) => () => Promise.resolve({ ok: true, content: '# notes', orphan: false, binary: false, truncated, sizeBytes: 9_000_000, mtimeMs: 1 });
  const lift = () => (screen.getByRole('button', { name: /^Comments/ }).closest('.inset-x-0') as HTMLElement).style.bottom;

  it.each([[false, '36px'], [true, '104px']])('lifts above the Large file bar (cut short: %s)', async (truncated, bottom) => {
    await mount([file('a', 'active')], 'a', big(truncated));
    if (truncated) await screen.findByText('Large file');
    await vi.waitFor(() => expect(lift()).toContain(bottom));
  });

  it('lifts by however tall the bar is', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) { return this.dataset.fileBar === undefined ? 0 : 80; });
    try {
      await mount([file('a', 'active')], 'a', big(true));
      await vi.waitFor(() => expect(lift()).toContain('138px'));
    } finally { height.mockRestore(); }
  });
});

describe('a thin side panel', () => {
  const row = () => fireEvent.click(screen.getByText('a.md', { selector: '.drawer-list *' }));
  it('gives the file the whole panel once one is picked, with a labelled way back', async () => {
    width = 345;
    const { container } = await mount([file('a', 'active')], 'a');
    const body = () => container.querySelector('.drawer-content') as HTMLElement;
    const back = screen.getByRole('button', { name: 'Back to the file list' });
    fireEvent.click(back);
    expect(body().className).toContain('hidden ');
    row();
    expect(screen.getByRole('button', { name: 'Back to the file list' })).toBeInTheDocument();
    expect(body().className).not.toMatch(/(^| )hidden( |$)/);
  });
  // The real store, so "opened here" is whatever the reducer records, not a shape the test invents.
  async function mountLive() {
    width = 345;
    const artifacts = [file('a', 'active'), file('b', 'active')];
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: {}, artifacts: {
      get: vi.fn(() => new Promise(() => {})),
      checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
      listSession: vi.fn().mockResolvedValue({ ok: true, artifacts }),
    } };
    const store = createArtifactStore({ ...initialArtifactState, sessionArtifacts: { sess: artifacts, other: [file('c', 'active')] },
      drawerOpenBySession: { sess: true }, activeArtifactBySession: { sess: 'a', other: 'c' } });
    const view = render(<EscCloseProvider><ArtifactProvider store={store}>
      <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="p" projectName="proj" />
    </ArtifactProvider></EscCloseProvider>);
    await act(async () => {});
    const listCovers = () => /(^| )hidden( |$)/.test((view.container.querySelector('.drawer-content') as HTMLElement).className);
    const openList = () => fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }));
    const send = (action: ArtifactAction) => act(async () => { store.dispatch(action); });
    return { listCovers, openList, send, panelOpen: () => store.getState().drawerOpenBySession.sess };
  }
  it('puts the list away when this chat opens something from outside it', async () => {
    const { listCovers, openList, send } = await mountLive();
    openList();
    await send({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 'sess', artifactId: 'a' });   // the same file again, from a chat pill
    expect(listCovers()).toBe(false);
    openList();
    await send({ type: 'SESSION_PREVIEW_SET', sessionId: 'sess', provider: 'claude', id: 'x', title: 'Old chat' });
    expect(listCovers()).toBe(false);
  });
  it('keeps the list open while files change that this chat did not open', async () => {
    const { listCovers, openList, send } = await mountLive();
    openList();
    await send({ type: 'SESSION_ARTIFACT_UPSERTED', sessionId: 'other', artifact: file('c2', 'active'), replaces: 'c' });   // another chat renames its open file
    expect(listCovers()).toBe(true);
    await send({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 'project-view', artifactId: 'c' });   // a file picked on the Projects screen
    expect(listCovers()).toBe(true);
    await send({ type: 'SESSION_PREVIEW_SET', sessionId: 'other', provider: 'claude', id: 'x', title: 'Old chat' });
    expect(listCovers()).toBe(true);
  });
  it('closes on one Escape after the open file is removed while the list is over it', async () => {
    const { openList, send, panelOpen } = await mountLive();
    openList();
    await send({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: 'sess' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(panelOpen()).toBe(false);
  });
  it('a wide panel keeps the list beside the file', async () => {
    const { container } = await mount([file('a', 'active')], 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Show list' }));
    row();
    expect(screen.getByRole('button', { name: 'Hide list' })).toBeInTheDocument();
    expect((container.querySelector('.drawer-content') as HTMLElement).className).not.toMatch(/(^| )hidden( |$)/);
  });
});

describe('a thin side panel\'s file actions', () => {
  it('folds them behind More, so the name has room', async () => {
    width = 300;
    await mount([file('a', 'active')], 'a');
    expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument();
  });
  it('keeps the icons where there is room', async () => {
    await mount([file('a', 'active')], 'a');
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });
});
