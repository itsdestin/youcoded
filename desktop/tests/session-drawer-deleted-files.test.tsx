// @vitest-environment jsdom
// The chat's file list when files were deleted, and a side panel too thin for list and file together.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { ArtifactContext } from '../src/renderer/state/ArtifactContext';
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

async function mount(artifacts: ArtifactRecord[], activeId?: string) {
  const dispatch = vi.fn();
  (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: {}, artifacts: {
    get: vi.fn(() => new Promise(() => {})),
    checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
    listSession: vi.fn().mockResolvedValue({ ok: true, artifacts }),
  } };
  const state = { ...initialArtifactState, sessionArtifacts: { sess: artifacts }, drawerOpenBySession: { sess: true }, activeArtifactBySession: { sess: activeId ?? null } };
  const tree = (value: typeof state) => <ArtifactContext.Provider value={{ state: value, dispatch }}>
    <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="p" projectName="proj" />
  </ArtifactContext.Provider>;
  const view = render(tree(state));
  await act(async () => {});
  return { ...view, open: (next: object) => view.rerender(tree({ ...state, ...next })) };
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
  it('puts the list away when something is opened from outside it', async () => {
    width = 345;
    const view = await mount([file('a', 'active'), file('b', 'active')], 'a');
    const body = () => view.container.querySelector('.drawer-content') as HTMLElement;
    const openList = () => fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }));
    openList();
    view.open({ activeArtifactBySession: { sess: 'a' } });   // the same file again, from a chat pill
    expect(body().className).not.toMatch(/(^| )hidden( |$)/);
    openList();
    view.open({ activeArtifactBySession: { sess: null }, activeSessionPreviewBySession: { sess: { provider: 'claude', id: 'x', title: 'Old chat' } } });
    expect(body().className).not.toMatch(/(^| )hidden( |$)/);
    expect(screen.getByRole('button', { name: 'Back to the file list' })).toBeInTheDocument();
  });
  it('a wide panel keeps the list beside the file', async () => {
    const { container } = await mount([file('a', 'active')], 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Show list' }));
    row();
    expect(screen.getByRole('button', { name: 'Hide list' })).toBeInTheDocument();
    expect((container.querySelector('.drawer-content') as HTMLElement).className).not.toMatch(/(^| )hidden( |$)/);
  });
});
