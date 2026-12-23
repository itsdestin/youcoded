// @vitest-environment jsdom
// SessionDrawer driven by a scripted ArtifactContext (setting state directly, counting renders). Separate
// from SessionDrawer.test.tsx because the vi.mock below replaces the context for the whole file.
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { NARROW_VIEWPORT_QUERY } from '../src/renderer/hooks/use-narrow-viewport';

const mocks = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn(), listeners: new Set<() => void>(), bodyRuns: 0, rowRenders: 0 }));

// A subscribing fake: SessionDrawer is memo'd, so a changed plain `() => state` would never reach it.
// Renders are counted by useArtifactDispatch calls (exactly one in the drawer body); a Profiler reports a
// commit even when the child bailed out.
vi.mock('../src/renderer/state/ArtifactContext', async () => {
  const { useReducer, useEffect } = await import('react');
  return {
    useArtifactDispatch: () => {
      mocks.bodyRuns++;
      const [, redraw] = useReducer((n: number) => n + 1, 0);
      useEffect(() => {
        const listener = () => redraw();
        mocks.listeners.add(listener);
        return () => { mocks.listeners.delete(listener); };
      }, []);
      return mocks.dispatch;
    },
    useArtifactSelector: (select: (s: any) => unknown) => select(mocks.state),
    // Pass-throughs for ActiveArtifactView, a child; deliberately not counted as drawer renders.
    useArtifactDispatchOptional: () => mocks.dispatch,
    useArtifactSelectorOptional: (select: (s: any) => unknown) => select(mocks.state),
  };
});

// ArtifactListItem calls formatRelativeTime once per render, so counting calls counts row renders.
vi.mock('../src/renderer/utils/format-time', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/utils/format-time')>();
  return { ...real, formatRelativeTime: (w: number | string) => { mocks.rowRenders++; return real.formatRelativeTime(w); } };
});

import { SessionDrawer } from '../src/renderer/components/SessionDrawer';

// Rows mount lazy previews; jsdom has no IntersectionObserver.
beforeEach(() => vi.stubGlobal('IntersectionObserver', class {
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords() { return []; }
}));
afterEach(() => vi.unstubAllGlobals());

// The drawer must list its own session when it opens, against the RESOLVED project root: transcript replay
// cannot be relied on to re-list files (paged history does not stream it).
describe('SessionDrawer lists its session when it opens', () => {
  const SESSION = 's1';
  const ROOT = '/projects/alpha';

  function baseState(drawerOpen: boolean) {
    return {
      sessionArtifacts: { [SESSION]: [] },
      drawerOpenBySession: { [SESSION]: drawerOpen },
      activeArtifactBySession: {},
      gitReviewBySession: {},
      pillError: {},
      drawerExpanded: false,
      // Added by the artifact-zoom / session-preview work merged from master.
      activeSessionPreviewBySession: {},
      referencedSessionsBySession: {},
    };
  }

  let listSession: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mocks.dispatch = vi.fn();
    listSession = vi.fn().mockResolvedValue({ ok: true, artifacts: [{ id: 'a1', path: `${ROOT}/perf-small.ts` }] });
    (window as any).claude = {
      artifacts: {
        listSession,
        checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
      },
    };
  });
  afterEach(() => cleanup());

  it('calls listSession with the RESOLVED project root and loads the rows', async () => {
    mocks.state = baseState(true);
    render(<SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="p" projectName="alpha" />);
    await waitFor(() => expect(listSession).toHaveBeenCalledWith(SESSION, ROOT));
    await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SESSION_ARTIFACTS_LOADED', sessionId: SESSION }),
    ));
  });

  it('does not list while the drawer is closed', () => {
    mocks.state = baseState(false);
    render(<SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="p" projectName="alpha" />);
    expect(listSession).not.toHaveBeenCalled();
  });

  it('does not list before the project root has resolved', () => {
    mocks.state = baseState(true);
    render(<SessionDrawer cwd="" sessionId={SESSION} projectRoot="" projectId="p" projectName="alpha" />);
    expect(listSession).not.toHaveBeenCalled();
  });
});

// While a tapped path is being looked up, the drawer says what it is doing, with neither the empty state
// nor the load error under it.
describe('SessionDrawer while a tapped file is being looked up', () => {
  const SESSION = 's1';
  const ROOT = '/projects/alpha';

  function baseState(pending: string | null) {
    return {
      sessionArtifacts: { [SESSION]: [] },
      drawerOpenBySession: { [SESSION]: true },
      activeArtifactBySession: {},
      gitReviewBySession: {},
      pillError: {},
      pillPending: { [SESSION]: pending },
      drawerExpanded: false,
      activeSessionPreviewBySession: {},
      referencedSessionsBySession: {},
    };
  }

  /** Change the fake artifact state the way a context update would. */
  function setArtifactState(next: ReturnType<typeof baseState>) {
    act(() => {
      mocks.state = next;
      for (const listener of mocks.listeners) listener();
    });
  }

  /** Declare the viewport (jsdom has no matchMedia; its absence reads as wide). */
  function setViewport(narrow: boolean) {
    (window as any).matchMedia = (query: string) => ({
      matches: narrow && query === NARROW_VIEWPORT_QUERY,
      media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    });
  }

  let listSession: ReturnType<typeof vi.fn>;
  const originalMatchMedia = (window as any).matchMedia;

  beforeEach(() => {
    mocks.dispatch = vi.fn();
    listSession = vi.fn().mockResolvedValue({ ok: true, artifacts: [] });
    (window as any).claude = {
      artifacts: {
        listSession,
        checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
      },
    };
  });
  afterEach(() => {
    cleanup();
    mocks.listeners.clear();
    (window as any).matchMedia = originalMatchMedia;
  });

  function renderDrawer() {
    return render(<SessionDrawer sessionId={SESSION} cwd={ROOT} projectRoot={ROOT} projectId="p" projectName="alpha" />);
  }

  it('says "Opening <name>…", politely announced, and not "Nothing here yet"', async () => {
    setViewport(false);
    mocks.state = baseState('CLAUDE.md');
    renderDrawer();
    await waitFor(() => expect(listSession).toHaveBeenCalled());
    const note = screen.getByText('Opening CLAUDE.md…');
    expect(note.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
  });

  it('control: with nothing pending the empty state is shown (so the check above is not vacuous)', async () => {
    setViewport(false);
    mocks.state = baseState(null);
    renderDrawer();
    await waitFor(() => expect(screen.getByText(/Nothing here yet/)).toBeTruthy());
    expect(screen.queryByText(/^Opening /)).toBeNull();
  });

  it("hides the list's load-error state too while pending — and shows it again once nothing is", async () => {
    setViewport(false);
    listSession.mockRejectedValue(new Error('socket closed'));
    // Signal first: with nothing pending, wait until the load error is really on
    // screen. Checking "absent while pending" before that point would pass
    // whether or not the drawer hides it.
    mocks.state = baseState(null);
    renderDrawer();
    await screen.findByText(/Couldn’t load this chat’s files/);

    setArtifactState(baseState('CLAUDE.md'));
    expect(screen.queryByText(/Couldn’t load this chat’s files/)).toBeNull();
    expect(screen.getByText('Opening CLAUDE.md…')).toBeTruthy();

    setArtifactState(baseState(null));
    expect(screen.getByText(/Couldn’t load this chat’s files/)).toBeTruthy();
    expect(screen.queryByText(/^Opening /)).toBeNull();
  });

  it('says so when the computer refuses to list the files, instead of showing none', async () => {
    listSession.mockResolvedValue({ ok: false, error: 'not-allowed' });
    mocks.state = baseState(null);
    renderDrawer();
    await screen.findByText('Couldn’t load this chat’s files: not-allowed');
  });

  it('a file already open stays open with no note over it while the next tap is looked up', async () => {
    setViewport(false);
    const tracked = {
      id: 'a1', path: 'notes.md', kind: 'internal', absolutePath: null, lastModified: '', status: 'active',
      versions: [{ id: 'v1', kind: 'create', at: '', sessionId: SESSION }], comments: [], tags: [],
    };
    Object.assign((window as any).claude.artifacts, {
      get: vi.fn().mockResolvedValue({ ok: true, content: '# notes', orphan: false, binary: false, truncated: false, sizeBytes: 7, mtimeMs: 1 }),
      onChanged: () => () => {},
    });
    listSession.mockResolvedValue({ ok: true, artifacts: [tracked] });
    mocks.state = { ...baseState('CLAUDE.md'), sessionArtifacts: { [SESSION]: [tracked] }, activeArtifactBySession: { [SESSION]: 'a1' } };
    renderDrawer();
    await waitFor(() => expect(listSession).toHaveBeenCalled());
    expect(screen.queryByText('Opening CLAUDE.md…')).toBeNull();
  });

  // With a file showing the list is hidden, so the note must show over the file.
  it('a tap that could not open shows its note over the open file', async () => {
    setViewport(false);
    const tracked = {
      id: 'a1', path: 'notes.md', kind: 'internal', absolutePath: null, lastModified: '', status: 'active',
      versions: [{ id: 'v1', kind: 'create', at: '', sessionId: SESSION }], comments: [], tags: [],
    };
    Object.assign((window as any).claude.artifacts, {
      get: vi.fn().mockResolvedValue({ ok: true, content: '# notes', orphan: false, binary: false, truncated: false, sizeBytes: 7, mtimeMs: 1 }),
      onChanged: () => () => {},
    });
    listSession.mockResolvedValue({ ok: true, artifacts: [tracked] });
    const open = { ...baseState(null), sessionArtifacts: { [SESSION]: [tracked] }, activeArtifactBySession: { [SESSION]: 'a1' } };
    mocks.state = { ...open, pillError: { [SESSION]: 'Couldn’t open old.png — it isn’t here.' } };
    renderDrawer();
    // The collapsed list keeps its own copy (width 0, unseen); the one that counts is over the file.
    const notes = await screen.findAllByText('Couldn’t open old.png — it isn’t here.');
    expect(notes.some((n) => n.closest('.drawer-content'))).toBe(true);

  });

  // Both float over the bottom of the file: the button once sat on the bar's "Load the whole file".
  it.each([[false, '36px'], [true, '104px']])('lifts the Comments button above the Large file bar (cut short: %s)', async (truncated, bottom) => {
    setViewport(false);
    const tracked = {
      id: 'a1', path: 'server.md', kind: 'internal', absolutePath: null, lastModified: '', status: 'active',
      versions: [{ id: 'v1', kind: 'create', at: '', sessionId: SESSION }], comments: [], tags: [],
    };
    Object.assign((window as any).claude.artifacts, {
      get: vi.fn().mockResolvedValue({ ok: true, content: '# notes', orphan: false, binary: false, truncated, sizeBytes: 9_000_000, mtimeMs: 1 }),
      onChanged: () => () => {},
    });
    listSession.mockResolvedValue({ ok: true, artifacts: [tracked] });
    mocks.state = { ...baseState(null), sessionArtifacts: { [SESSION]: [tracked] }, activeArtifactBySession: { [SESSION]: 'a1' } };
    renderDrawer();
    const button = await screen.findByRole('button', { name: /^Comments/ });
    if (truncated) await screen.findByText('Large file');
    await waitFor(() => expect((button.closest('.inset-x-0') as HTMLElement).style.bottom).toContain(bottom));
  });

  // On a phone the bar is two lines tall, so the buttons stand on its real height.
  it('lifts the Comments button by however tall the bar is', async () => {
    setViewport(false);
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) { return this.dataset.fileBar === undefined ? 0 : 80; });
    const tracked = {
      id: 'a1', path: 'server.md', kind: 'internal', absolutePath: null, lastModified: '', status: 'active',
      versions: [{ id: 'v1', kind: 'create', at: '', sessionId: SESSION }], comments: [], tags: [],
    };
    Object.assign((window as any).claude.artifacts, {
      get: vi.fn().mockResolvedValue({ ok: true, content: '# notes', orphan: false, binary: false, truncated: true, sizeBytes: 9_000_000, mtimeMs: 1 }),
      onChanged: () => () => {},
    });
    listSession.mockResolvedValue({ ok: true, artifacts: [tracked] });
    mocks.state = { ...baseState(null), sessionArtifacts: { [SESSION]: [tracked] }, activeArtifactBySession: { [SESSION]: 'a1' } };
    renderDrawer();
    const button = await screen.findByRole('button', { name: /^Comments/ });
    await waitFor(() => expect((button.closest('.inset-x-0') as HTMLElement).style.bottom).toContain('138px'));
    height.mockRestore();
  });

  it('shows the note on a phone-width screen as well', async () => {
    setViewport(true);
    mocks.state = baseState('report.xlsx');
    renderDrawer();
    await waitFor(() => expect(listSession).toHaveBeenCalled());
    expect(screen.getByText('Opening report.xlsx…')).toBeTruthy();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
  });
});

// The drawer must not redraw per streamed token. Two halves: the drawer skips a parent re-render with
// unchanged props (pinned here), and App hands the artifact provider a stable store read by selectors
// (tests/artifact-store-selectors.test.tsx and ast-grep rule artifact-provider-stable-store).
describe('the file pane and a streaming reply', () => {
  const SESSION = 's1';
  const ROOT = '/projects/alpha';

  beforeEach(() => {
    mocks.dispatch = vi.fn();
    mocks.state = {
      sessionArtifacts: { [SESSION]: [] },
      drawerOpenBySession: { [SESSION]: true },
      activeArtifactBySession: {},
      gitReviewBySession: {},
      pillError: {},
      drawerExpanded: false,
      activeSessionPreviewBySession: {},
      referencedSessionsBySession: {},
    };
    (window as any).claude = {
      artifacts: {
        listSession: vi.fn().mockResolvedValue({ ok: true, artifacts: [{ id: 'a1', path: `${ROOT}/perf-small.ts` }] }),
        checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
        onChanged: () => () => {},
      },
    };
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it('does not re-render when its parent does and its props have not changed', async () => {
    let bump: () => void = () => {};

    function Streamer() {
      // Stands in for ChatView: re-renders on every token, passing the drawer
      // the same five strings each time.
      const [tokens, setTokens] = useState(0);
      bump = () => setTokens((t) => t + 1);
      return (
        <div data-tokens={tokens}>
          <SessionDrawer sessionId={SESSION} cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="alpha" />
        </div>
      );
    }

    render(<Streamer />);
    // Let the drawer's own async work settle first, so the count below is only
    // about parent re-renders.
    await waitFor(() => expect((window as any).claude.artifacts.listSession).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });

    mocks.bodyRuns = 0;
    for (let i = 0; i < 40; i++) await act(async () => { bump(); });

    expect(mocks.bodyRuns).toBe(0);
  });

  // Each row also skips the drawer's OWN re-renders (search typing, filters): fresh per-row closures would
  // redraw every row.
  function mkArtifact(id: string, name: string, minutesAgo: number): any {
    const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    return {
      id, path: `${ROOT}/${name}`, kind: 'internal', absolutePath: null,
      lastModified: ts, status: 'active',
      versions: [{ id: `v-${id}`, ts, sessionId: SESSION, type: 'create', author: 'agent' }],
      comments: [], tags: [],
    };
  }

  async function renderSettledDrawer() {
    const utils = render(
      <SessionDrawer sessionId={SESSION} cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="alpha" />
    );
    await waitFor(() => expect((window as any).claude.artifacts.checkExistence).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    return utils;
  }

  describe('file rows skip the drawer\'s own re-renders', () => {
    beforeEach(() => {
      mocks.state.sessionArtifacts[SESSION] = [
        mkArtifact('a1', 'perf-small.ts', 5),
        mkArtifact('a2', 'perf-big.ts', 10),
      ];
      (window as any).claude.artifacts.removeRecord = vi.fn().mockResolvedValue({ ok: true });
    });

    it('typing in the drawer search re-renders only rows whose visibility changed', async () => {
      await renderSettledDrawer();
      // Sanity: the probe is actually wired up (both rows painted once at mount)
      // — an assertion that stayed green with a broken counter would prove nothing.
      expect(mocks.rowRenders).toBeGreaterThan(0);
      mocks.rowRenders = 0;

      // Both fixtures match every query used, so neither row changes and neither should redraw.
      const search = screen.getByLabelText('Search files');
      fireEvent.change(search, { target: { value: 'perf' } });
      await act(async () => {});

      expect(mocks.rowRenders).toBe(0);
    });

    it('a shared row handler still uses the CURRENT sessionId, not one frozen at the first render', async () => {
      // Rows share stable onSelectId/onRemoveId, which must read render values through `rowActions.current`.
      // A changed sessionId prop on the same instance exposes a stale closure.
      const SESSION2 = 's2';
      mocks.state.drawerOpenBySession[SESSION2] = true;
      mocks.state.sessionArtifacts[SESSION2] = [mkArtifact('b1', 'other.ts', 1)];

      const { rerender } = await renderSettledDrawer();
      fireEvent.click(screen.getByText('perf-small.ts').closest('button')!);
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET', sessionId: SESSION, artifactId: 'a1' })
      );
      mocks.dispatch.mockClear();

      rerender(
        <SessionDrawer sessionId={SESSION2} cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="alpha" />
      );
      await waitFor(() => expect(screen.getByText('other.ts')).toBeTruthy());

      fireEvent.click(screen.getByText('other.ts').closest('button')!);
      // A stale callback (closed over SESSION='s1' from the very first render)
      // would dispatch with sessionId 's1' here. The fresh one reads the
      // CURRENT sessionId through rowActions.current.
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET', sessionId: SESSION2, artifactId: 'b1' })
      );
    });

    // Same for onRemoveId: handleRemoveRecord must also read the CURRENT activeArtifactId.
    it('a shared row handler still removes using the CURRENT sessionId and active-artifact state, not values frozen at the first render', async () => {
      const SESSION2 = 's2';
      mocks.state.drawerOpenBySession[SESSION2] = true;
      mocks.state.sessionArtifacts[SESSION2] = [mkArtifact('b1', 'other.ts', 1)];
      // Selecting b1 mounts the content pane, which reads the file through
      // this handler — unrelated to what this test pins, so it just needs an
      // answer.
      (window as any).claude.artifacts.get = vi.fn().mockResolvedValue({ ok: true, content: '' });

      const { rerender } = await renderSettledDrawer();

      rerender(
        <SessionDrawer sessionId={SESSION2} cwd={ROOT} projectRoot={ROOT} projectId="p1" projectName="alpha" />
      );
      await waitFor(() => expect(screen.getByText('other.ts')).toBeTruthy());

      // Select b1 so it becomes s2's active artifact — a non-narrow select
      // keeps the list open (keepListOpen = !narrowViewport), so the row stays
      // reachable for the remove click below.
      fireEvent.click(screen.getByText('other.ts').closest('button')!);
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET', sessionId: SESSION2, artifactId: 'b1' })
      );
      mocks.dispatch.mockClear();

      // Apply what the reducer would. The drawer is memo'd, so a keystroke in the search box (internal state)
      // forces the render that picks it up.
      mocks.state.activeArtifactBySession[SESSION2] = 'b1';
      fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'other' } });
      await act(async () => {});

      fireEvent.click(screen.getByRole('button', { name: /^Remove other\.ts from this list/ }));

      // A stale handler shows in the ACTIVE_ARTIFACT_CLEARED dispatch: missing, or for 's1'.
      await waitFor(() =>
        expect(mocks.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: SESSION2 })
        )
      );
      expect((window as any).claude.artifacts.removeRecord).toHaveBeenCalledWith(ROOT, 'b1');
    });
  });
});
