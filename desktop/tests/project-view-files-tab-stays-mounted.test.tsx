// @vitest-environment jsdom
// Project View keeps the Files tab mounted: unmounting it re-runs the file list and drops the project
// watcher, whose rebuild re-walks the tree on the main thread. FilesTab hides by `hidden` without
// refetching; the ast-grep rule filestab-mounted-with-hidden-prop holds ProjectView to passing it.
// A HIDDEN tab must also not redraw (it holds up to 2,000 cards), whether from inline callbacks or its
// own read of the app-wide file state.
import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { folderPageFromRecords } from '../src/shared/artifacts/folder-page';
import { ProjectView } from '../src/renderer/components/project-view/ProjectView';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { isRemoteMode } from '../src/renderer/platform';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import { findByHint, queryByHint } from './helpers/hint-queries';

// The render counter sits on useProjectWatch, which FilesTab calls once per render: a wrapper outside
// its memo would miss renders driven by context FilesTab reads itself.
const probe = vi.hoisted(() => ({ filesTabRenders: 0 }));
vi.mock('../src/renderer/hooks/useProjectWatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/hooks/useProjectWatch')>();
  return {
    useProjectWatch: (...args: Parameters<typeof actual.useProjectWatch>) => {
      probe.filesTabRenders++;
      return actual.useProjectWatch(...args);
    },
  };
});
// The band across the top is the app's shared header (settings gear, pinned
// pages); it has nothing to do with the Files tab and needs app-level state.
vi.mock('../src/renderer/components/ScreenBand', () => ({ ScreenBand: () => null }));

const listAllFiles = vi.fn();
// Folder browsing reads one folder at a time (artifacts:list-folder); the whole list is only for search.
const listFolder = vi.fn();

const FILES = [
  { id: 'f1', kind: 'internal', path: 'notes.md', lastModified: new Date().toISOString() },
];
const project = { id: 'p1', path: '/proj', name: 'Proj' } as any;

function renderTab(hidden: boolean) {
  return render(
    <FilesTab
      project={project}
      search=""
      types={new Set()}
      sortBy="name"
      view="list"
      onViewChange={vi.fn()}
      refreshKey={0}
      hidden={hidden}
      pvActiveId={null}
      artifactDispatch={vi.fn()}
    />,
  );
}

beforeEach(() => {
  probe.filesTabRenders = 0;
  (globalThis as any).IntersectionObserver = class {
    observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
  };
  listAllFiles.mockResolvedValue({ ok: true, files: FILES });
  listFolder.mockImplementation((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(FILES as any, dir, opts)));
  (window as any).claude = {
    // The host's answer for the screen under test; a getter so a test that flips the connection mode mid-way (the
    // "+ Add file" case) gets the other screen's answer, as a reconnect to a different host would.
    get capabilities() { return isRemoteMode() ? REMOTE_SCREEN_CAPABILITIES : DESKTOP_WINDOW_CAPABILITIES; },
    artifacts: {
      listAllFiles,
      listFolder,
      listProjectsIndex: () => Promise.resolve({ ok: true, projects: [project] }),
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      get: () => Promise.resolve({ ok: false }),
      readBinary: () => Promise.resolve({ ok: false }),
      searchContent: () => Promise.resolve({ ok: true, hits: [] }),
    },
    project: {
      listConversations: () => Promise.resolve({ ok: true, conversations: [] }),
      listContext: () => Promise.resolve({ ok: true, groups: [] }),
      repoInfo: () => Promise.resolve(null),
    },
    syncSpaces: {
      status: () => Promise.reject(new Error('no sync in tests')),
      onEvent: () => () => {},
    },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// A REAL ArtifactProvider whose value the test controls, the way App's reducer
// would: `dispatch` is stable (useReducer's is), `state` is replaced wholesale.
let setArtifactState: (s: any) => void = () => {};
let harnessDispatch: ReturnType<typeof vi.fn> = vi.fn();
function Harness() {
  const [state, setState] = useState<any>({ projectViewOpen: true, activeArtifactBySession: {} });
  setArtifactState = setState;
  const [dispatch] = useState(() => vi.fn());
  harnessDispatch = dispatch;
  const value = React.useMemo(() => ({ state, dispatch }), [state, dispatch]);
  return (
    <ArtifactProvider value={value}>
      <ProjectView
        onNewConversation={vi.fn()}
        onResumeConversation={vi.fn() as any}
        settingsOpen={false}
        onToggleSettings={vi.fn()}
      />
    </ArtifactProvider>
  );
}

describe('hidden FilesTab does not re-render', () => {
  it('stays still while other tabs are clicked', async () => {
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    fireEvent.click(view.getByRole('button', { name: 'Conversations' }));
    // Switching away flips `hidden`, which is a real prop change — one render
    // is expected there. Measure from after that commit.
    const afterSwitch = probe.filesTabRenders;
    fireEvent.click(view.getByRole('button', { name: 'Instructions & memories' }));
    fireEvent.click(view.getByRole('button', { name: 'Conversations' }));
    expect(probe.filesTabRenders).toBe(afterSwitch);
  });

  it('stays still when another session writes a file', async () => {
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    fireEvent.click(view.getByRole('button', { name: 'Conversations' }));
    const before = probe.filesTabRenders;
    // What another session's file write looks like from here: a new state
    // object, a new per-session map, and Project View's own entry unchanged.
    act(() => {
      setArtifactState((s: any) => ({
        ...s,
        activeArtifactBySession: { ...s.activeArtifactBySession, 'some-other-session': 'x1' },
      }));
    });
    expect(probe.filesTabRenders).toBe(before);
  });
});

describe('Files tab survives a tab switch', () => {
  it('hides on `hidden` without refetching the file list', async () => {
    const { container, rerender } = renderTab(false);
    await findByHint(container, 'notes.md');
    expect(listFolder).toHaveBeenCalledTimes(1);
    // Browsing never waits on the whole-project walk.
    expect(listAllFiles).not.toHaveBeenCalled();

    // Stable callbacks, as ProjectView passes them.
    const onViewChange = vi.fn();
    const artifactDispatch = vi.fn();
    const shown = (h: boolean) => (
      <FilesTab project={project} search="" types={new Set()} sortBy="name" view="list"
        onViewChange={onViewChange} refreshKey={0} hidden={h}
        pvActiveId={null} artifactDispatch={artifactDispatch} />
    );
    rerender(shown(true));    // → Conversations
    // Hidden means display:none, NOT gone: the rows are still in the DOM, so the
    // watcher subscription and the loaded list are still alive.
    // WHY kept (class): 'hidden' is the only observable proxy for "not shown"; without it the Files tab
    // would stay painted on top of the Conversations tab.
    expect(container.firstElementChild?.className).toBe('hidden');
    expect(container.querySelector('button[data-hint="notes.md"]')).not.toBeNull();

    rerender(shown(false));   // → back to Files
    await waitFor(() => expect(container.firstElementChild?.className).not.toBe('hidden'));
    // The one call from the first mount, and no more.
    expect(listFolder).toHaveBeenCalledTimes(1);
  });
});

describe('opening a file from the Files tab', () => {
  it('asks the app to open it, and shows it once the app has', async () => {
    // FilesTab no longer reads the app-wide file state itself: Project View hands
    // it the open file's id and the dispatch. Both ends of that hand-off, together.
    const view = render(<Harness />);
    fireEvent.click(await findByHint(view.container, 'notes.md'));
    expect(harnessDispatch).toHaveBeenCalledWith({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 'project-view', artifactId: 'f1' });
    expect(queryByHint(document.body, 'Open with the default app')).toBeNull();
    // What App's reducer does with that action.
    act(() => {
      setArtifactState((st: any) => ({ ...st, activeArtifactBySession: { ...st.activeArtifactBySession, 'project-view': 'f1' } }));
    });
    expect(await findByHint(document.body, 'Open with the default app')).toBeTruthy();
  });
});

// A computer from before phones could add files does not report `projectWrites`; its button would only be refused.
describe('"+ Add file"', () => {
  it.each([
    ['local', true], ['remote', true], ['remote', false],
  ] as const)('%s screen, computer accepts files: %s', async (mode, accepts) => {
    const { setConnectionMode } = await import('../src/renderer/platform');
    const claude = (window as any).claude;
    const had = Object.getOwnPropertyDescriptor(claude, 'capabilities')!;
    Object.defineProperty(claude, 'capabilities', { configurable: true, value: { ...claude.capabilities, projectWrites: accepts } });
    setConnectionMode(mode);
    try {
      const view = render(<Harness />);
      await findByHint(view.container, 'notes.md');
      expect(view.queryAllByRole('button', { name: '+ Add file' })).toHaveLength(accepts ? 1 : 0);
    } finally {
      setConnectionMode('local');
      Object.defineProperty(claude, 'capabilities', had);
    }
  });
});

// Project View read its project list once per open, and a project's conversations once per
// project — so a read lost during a phone's drop left them empty until the view was closed
// and reopened. A remote reconnect asks again, without moving off the chosen project.
describe('Project View after a remote reconnect', () => {
  const reconnect = async () => {
    const { REMOTE_RECONNECTED_EVENT } = await import('../src/renderer/remote-events');
    await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
  };

  it('a project list that failed to load fills in', async () => {
    const index = vi.fn()
      .mockRejectedValueOnce(new Error('Lost the connection before the computer answered.'))
      .mockResolvedValue({ ok: true, projects: [project] });
    (window as any).claude.artifacts.listProjectsIndex = index;
    const view = render(<Harness />);
    await waitFor(() => expect(index).toHaveBeenCalledTimes(1));
    expect(queryByHint(view.container, 'notes.md')).toBeNull();
    await reconnect();
    expect(await findByHint(view.container, 'notes.md')).toBeTruthy();
  });

  it('a conversation list that failed to load is read again', async () => {
    const conversations = vi.fn()
      .mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValue({ ok: true, conversations: [{ sessionId: 'c1', name: 'Plan', lastModified: Date.now(), projectSlug: 'x', size: 1 }] });
    (window as any).claude.project.listConversations = conversations;
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(1));
    await reconnect();
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.getByRole('button', { name: /Conversations/ }).textContent).toContain('1'));
  });
});

// Counting walks every saved folder and reads all chat history, so only the dropdown that shows the numbers asks.
describe('project counts', () => {
  it('are not read on open, are read once when the dropdown first opens, and no wrong number shows meanwhile', async () => {
    let answer: (v: unknown) => void = () => {};
    const counted = { ...project, stats: { artifactCount: 1 }, fileCount: 40, conversationCount: 7 };
    const index = vi.fn((opts?: { withCounts?: boolean }) => (opts?.withCounts
      ? new Promise((r) => { answer = r; })
      : Promise.resolve({ ok: true, projects: [{ ...project, stats: { artifactCount: 1 } }] })));
    (window as any).claude.artifacts.listProjectsIndex = index;
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    expect(index.mock.calls.filter(([o]) => o?.withCounts)).toHaveLength(0);

    const trigger = () => view.container.querySelector('button.group') as HTMLElement;
    fireEvent.click(trigger());
    await waitFor(() => expect(index.mock.calls.filter(([o]) => o?.withCounts)).toHaveLength(1));
    expect(view.baseElement.querySelector('[data-counts]')).toBeNull();
    await act(async () => { answer({ ok: true, projects: [counted] }); });
    expect(view.baseElement.querySelector('[data-counts]')?.textContent).toMatch(/40\s*files\s*·\s*7\s*chats/);

    fireEvent.click(view.getByRole('button', { name: 'Close project switcher' }));
    fireEvent.click(trigger());
    expect(index.mock.calls.filter(([o]) => o?.withCounts)).toHaveLength(1);
  });

  // The view closes while counting and opens again: the old answer must not mark the new list counted.
  it('ignores counts that arrive after the list was read again', async () => {
    const answers: ((v: unknown) => void)[] = [];
    const index = vi.fn((opts?: { withCounts?: boolean }) => (opts?.withCounts
      ? new Promise((r) => { answers.push(r); })
      : Promise.resolve({ ok: true, projects: [{ ...project, stats: { artifactCount: 1 } }] })));
    (window as any).claude.artifacts.listProjectsIndex = index;
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    const trigger = () => view.container.querySelector('button.group') as HTMLElement;
    fireEvent.click(trigger());
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.click(view.getByRole('button', { name: 'Close project switcher' }));
    await act(async () => { setArtifactState((st: any) => ({ ...st, projectViewOpen: false })); });
    await act(async () => { setArtifactState((st: any) => ({ ...st, projectViewOpen: true })); });
    await act(async () => { answers[0]({ ok: true, projects: [{ ...project, stats: { artifactCount: 1 }, fileCount: 40 }] }); });
    fireEvent.click(trigger());
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(view.baseElement.querySelector('[data-counts]')).toBeNull();
  });
});

// "0 files" while still counting read as an empty project.
describe('the project card while it is still counting', () => {
  it('shows a dash, not zero', async () => {
    const never = () => new Promise<never>(() => {});
    (window as any).claude.artifacts.listAllFiles = never;
    (window as any).claude.project.listConversations = never;
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    const hero = view.container.querySelector('[data-guide-anchor="project-hero"]')!;
    expect(hero.textContent).toContain('— files');
    expect(hero.textContent).toContain('— conversations');
    expect(hero.textContent).toContain('— instructions & memories');
  });
});

describe('the project card after files arrive on disk', () => {
  it('counts again when the list is read again', async () => {
    const listeners = new Set<(e: unknown) => void>();
    (window as any).claude.artifacts.onChanged = (cb: (e: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb); };
    const view = render(<Harness />);
    await findByHint(view.container, 'notes.md');
    const hero = () => view.container.querySelector('[data-guide-anchor="project-hero"]')!.textContent;
    await waitFor(() => expect(hero()).toContain('1 files'));
    const arrived = [...FILES, { ...FILES[0], id: 'f2', path: 'plan.md' }];
    listAllFiles.mockResolvedValue({ ok: true, files: arrived });
    listFolder.mockImplementation((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(arrived as any, dir, opts)));
    act(() => { for (const cb of listeners) cb({ projectRoot: project.path, by: 'external', kind: 'add' }); });
    await findByHint(view.container, 'plan.md');
    await waitFor(() => expect(hero()).toContain('2 files'));
  });
});

describe('a project folder that comes back', () => {
  it('has its files counted again', async () => {
    let gone = true; let told: (e: unknown) => void = () => {};
    listAllFiles.mockImplementation(() => Promise.resolve({ ok: true, files: gone ? [] : FILES }));
    (window as any).claude.artifacts.listProjectsIndex = () => Promise.resolve({ ok: true, projects: [{ ...project, ...(gone ? { missing: true } : {}) }] });
    (window as any).claude.syncSpaces.onEvent = (cb: (e: unknown) => void) => { told = cb; return () => {}; };
    const view = render(<Harness />);
    await waitFor(() => expect(listAllFiles).toHaveBeenCalled());
    gone = false;
    act(() => told({ type: 'projects-changed' }));
    await waitFor(() => expect(view.container.textContent).toContain("1 files0 conversations"), { timeout: 4000 });
  });
});

describe('files that arrive after their folder', () => {
  it('are counted when the list shows them', async () => {
    let arrived = false; let counted = 0;
    listAllFiles.mockImplementation(() => { counted++; return Promise.resolve({ ok: true, files: arrived ? FILES : [] }); });
    listFolder.mockImplementation(async (_id: string, dir: string, opts: any) => {
      await waitFor(() => expect(counted).toBeGreaterThan(0));
      arrived = true;
      return folderPageFromRecords(FILES as any, dir, opts);
    });
    const view = render(<Harness />);
    await waitFor(() => expect(view.container.textContent).toContain('1 files0 conversations'), { timeout: 4000 });
  });
});
