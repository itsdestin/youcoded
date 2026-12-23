// @vitest-environment jsdom
// SessionDrawer inside the REAL ArtifactContext (SessionDrawer-scripted-state.test.tsx mocks it file-wide).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ArtifactContext } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactRecord } from '../src/shared/artifacts/types';
import { COPY, providerLabel, type ResolvedConversation } from '../src/shared/chatsearch-refs';
import { __resetMissingArtifactsCache } from '../src/renderer/hooks/useMissingArtifacts';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

// theme-context reads localStorage / matchMedia / queryLocalFonts on mount and
// doesn't export its raw Context, so mock the hook to the fields SessionDrawer
// actually consumes.
const showDeleted = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({
    hideCodeAndConfigs: false,
    setHideCodeAndConfigs: vi.fn(),
    showDeletedArtifacts: false,
    setShowDeletedArtifacts: showDeleted,
    drawerWidth: 420,
    setDrawerWidth: vi.fn(),
    resetDrawerWidth: vi.fn(),
  }),
}));

import { SessionDrawer } from '../src/renderer/components/SessionDrawer';
import { previewPage } from './helpers/preview-page';
import { resetOfficeAvailabilityForTests } from '../src/renderer/components/office/office-availability';

// WHY the cache reset after every case: each section below was its own file, so
// each started with a fresh useMissingArtifacts cache; resetting it keeps one
// section's checks from leaking into the next.
afterEach(() => { cleanup(); __resetMissingArtifactsCache(); });
// WHY: previews observe visibility in browsers, while jsdom has no
// IntersectionObserver. Structure tests keep thumbnails below the fetch gate.
beforeAll(() => {
  (window as any).IntersectionObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
  };
});

// A file only 'delivered' in this session is labelled "delivered", not "viewed" or "created".
describe('SessionDrawer — delivered label', () => {
  it('centers filename and status beside an 84×48 preview without hiding the remove action', async () => {
    const artifact: ArtifactRecord = {
      id: 'preview', path: 'out/chart.png', kind: 'internal', absolutePath: null,
      lastModified: new Date().toISOString(), status: 'active',
      versions: [{ id: 'v1', ts: new Date().toISOString(), sessionId: 'sess', type: 'delivered', author: 'agent' }],
      comments: [], tags: [],
    };
    const state = { ...initialArtifactState, sessionArtifacts: { sess: [artifact] }, drawerOpenBySession: { sess: true }, activeArtifactBySession: {} };
    (window as any).claude = { artifacts: { get: vi.fn(), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }) } };
    const { container } = render(<ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
      <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="proj-1" projectName="proj" />
    </ArtifactContext.Provider>);
    const row = await screen.findByRole('button', { name: /^chart\.png/ });
    const preview = row.querySelector('.w-21');
    expect(preview).toBeTruthy();
    expect(preview?.className).toContain('h-12');
    expect(row.querySelector('.justify-center.gap-1')).toBeTruthy();
    expect(container.querySelector('[data-session-files-scroll].scroll-mask')).toBeTruthy();
    expect(container.querySelector('[data-session-files-header]')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Remove chart\.png from this list/ })).toBeInTheDocument();
    // A clipped card would shrink the remove button's coarse-pointer hit target.
    expect(row.closest('.group')?.className).not.toContain('overflow-hidden');
  });

  it('labels a delivered-only file "delivered"', async () => {
    const artifact: ArtifactRecord = {
      id: 'a1', path: 'out/chart.png', kind: 'internal', absolutePath: null,
      lastModified: new Date().toISOString(), status: 'active',
      versions: [{ id: 'v1', ts: new Date().toISOString(), sessionId: 'sess', type: 'delivered', author: 'agent', toolUseId: 'toolu_1' }],
      comments: [], tags: [],
    };
    const state = {
      ...initialArtifactState,
      sessionArtifacts: { sess: [artifact] },
      drawerOpenBySession: { sess: true },
      activeArtifactBySession: {},
    };
    (window as any).claude = {
      artifacts: { get: vi.fn(), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }), onChanged: undefined },
    };
    const { container } = render(
      <ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
        <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="proj-1" projectName="proj" />
      </ArtifactContext.Provider>,
    );
    // Read the label div itself: textContent joins siblings with no separator, so a \bword\b match on the
    // container never hits. The list holds a frame while the on-disk check settles.
    await waitFor(() => expect(container.querySelector('.text-3xs')).toBeTruthy());
    const label = container.querySelector('.text-3xs')?.textContent ?? '';
    expect(label).toMatch(/^delivered\b/);
    expect(label).not.toMatch(/^(created|viewed|edited)\b/);
  });
});

// Row labels describe what THIS session did, not the record's whole history: edits in other sessions plus
// one read here shows "viewed" with that read's time.
describe('SessionDrawer row labels are scoped to THIS session', () => {
  const SESSION = 'sess-current';
  const OTHER_SESSION_1 = 'sess-old-1';
  const OTHER_SESSION_2 = 'sess-old-2';
  const ROOT = '/home/u/proj';

  // jsdom has no matchMedia, which every SessionDrawer render needs (useNarrowViewport).
  (window as any).matchMedia = (window as any).matchMedia || ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => true,
  }));

  it('shows "viewed" and the read\'s own timestamp for a file only read in this session, ignoring edits from other sessions', async () => {
    const now = Date.now();
    const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000).toISOString();
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
    const threeWeeksAgo = new Date(now - 21 * 24 * 60 * 60 * 1000).toISOString();

    const artifact: ArtifactRecord = {
      id: 'a1',
      path: 'PITFALLS.md',
      kind: 'internal',
      absolutePath: null,
      // Record-global cache — stale/misleading for THIS session's row; the fix
      // must not read this field when this session has its own version(s).
      lastModified: sevenDaysAgo,
      status: 'active',
      versions: [
        // Edited weeks ago, in a DIFFERENT session — must not count toward
        // this session's status word or supply this session's timestamp.
        { id: 'v1', ts: threeWeeksAgo, sessionId: OTHER_SESSION_1, type: 'create', author: 'agent' },
        { id: 'v2', ts: sevenDaysAgo, sessionId: OTHER_SESSION_2, type: 'edit', author: 'agent' },
        // The ONLY version event belonging to the current session: a read.
        { id: 'v3', ts: threeHoursAgo, sessionId: SESSION, type: 'read', author: 'agent' },
      ],
      comments: [],
      tags: [],
    };

    const state = {
      ...initialArtifactState,
      sessionArtifacts: { [SESSION]: [artifact] },
      drawerOpenBySession: { [SESSION]: true },
      // No active artifact selected — renders the list-only branch, which
      // needs no artifacts.get mock for content.
      activeArtifactBySession: {},
    };

    (window as any).claude = {
      artifacts: {
        get: vi.fn(),
        checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
        onChanged: undefined,
      },
      // The preview header calls useTagRegistry() even with no preview open.
      tags: { list: vi.fn().mockResolvedValue([]) },
    };

    const { container } = render(
      <ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
        <SessionDrawer
          sessionId={SESSION}
          projectRoot={ROOT}
          cwd={ROOT}
          projectId="proj-1"
          projectName="proj"
        />
      </ArtifactContext.Provider>,
    );

    // The label "{statusWord} · {relTime}" has its own div. The list holds a frame while the on-disk check
    // settles.
    await waitFor(() => expect(container.querySelector('.text-3xs')).toBeTruthy());
    const labelEl = container.querySelector('.text-3xs');
    const label = labelEl?.textContent ?? null;

    expect(label).toBeTruthy();
    // The word must be "viewed" (only a read in THIS session) — NOT "edited",
    // which is what the record-global version count (2 non-read versions,
    // both in OTHER sessions) would wrongly report.
    expect(label).toMatch(/^viewed · /);
    // The timestamp must be THIS session's read (~3h ago), not the
    // record-global lastModified cache (7 days ago, which would render as a
    // locale date string, not "Xh ago").
    expect(label).toMatch(/^viewed · 3h ago$/);
  });
});

// The list is held a frame for the on-disk check (no flash of deleted files); both escapes are pinned, no
// folder to check and a check that never answers, so the pane cannot stay blank.
const artifact: ArtifactRecord = {
  id: 'a1', path: 'out/report.md', kind: 'internal', absolutePath: null,
  lastModified: new Date().toISOString(), status: 'active',
  versions: [{ id: 'v1', ts: new Date().toISOString(), sessionId: 'sess', type: 'create', author: 'agent', toolUseId: 'toolu_1' }],
  comments: [], tags: [],
};

const state = {
  ...initialArtifactState,
  sessionArtifacts: { sess: [artifact] },
  drawerOpenBySession: { sess: true },
  activeArtifactBySession: {},
};

function renderDrawer(cwd: string) {
  return render(
    <ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
      <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd={cwd} projectId="proj-1" projectName="proj" />
    </ArtifactContext.Provider>,
  );
}

describe('SessionDrawer settle hold', () => {
  it('does not hold when there is no folder to check against', () => {
    // cwd is optional on BOTH call sites (ChatView, TerminalRightSlot) and
    // arrives as ''. Holding on a check that can never be issued would blank
    // the list forever.
    (window as any).claude = {
      artifacts: { get: vi.fn(), checkExistence: vi.fn(), onChanged: undefined },
    };
    const { container } = renderDrawer('');
    expect(container.querySelector('.text-3xs')).toBeTruthy();   // the row, on frame one
    expect((window as any).claude.artifacts.checkExistence).not.toHaveBeenCalled();
  });

  it('paints anyway when the check never answers', async () => {
    (window as any).claude = {
      artifacts: { get: vi.fn(), checkExistence: vi.fn(() => new Promise(() => {})), onChanged: undefined },
    };
    const { container } = renderDrawer('/home/u/proj');
    expect(container.querySelector('.text-3xs')).toBeFalsy();    // held, briefly
    await waitFor(() => expect(container.querySelector('.text-3xs')).toBeTruthy(), { timeout: 3000 });
  });
});

describe('SessionDrawer with a file open', () => {
  const open = (path: string, office = false) => {
    Element.prototype.scrollIntoView = vi.fn();
    (window as any).matchMedia = (window as any).matchMedia || ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    resetOfficeAvailabilityForTests();
    (window as any).claude = {
      artifacts: { get: vi.fn().mockResolvedValue({ ok: true, content: 'hello', absolutePath: `/home/u/proj/${path}` }), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }) },
      tags: { list: vi.fn().mockResolvedValue([]) },
      ...(office ? { office: { status: vi.fn().mockResolvedValue({ available: true }), versions: vi.fn().mockResolvedValue([]) } } : {}),
    };
    const st = { ...initialArtifactState, sessionArtifacts: { sess: [{ ...artifact, path }] }, drawerOpenBySession: { sess: true }, activeArtifactBySession: { sess: artifact.id } };
    const tree = (name: string) => (
      <ArtifactContext.Provider value={{ state: { ...st }, dispatch: vi.fn() }}>
        <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="proj-1" projectName={name} />
      </ArtifactContext.Provider>
    );
    const view = render(tree('proj'));
    return { ...view, redraw: () => view.rerender(tree('proj2')) };
  };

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

  it('offers a Word file its Office versions', async () => {
    const { redraw } = open('Essay.docx', true);
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier versions' }));
    await screen.findByText('No earlier versions yet.');
    // The panel redraws while a reply streams; the open list must not reload each time.
    redraw();
    expect(screen.getByText('No earlier versions yet.')).toBeTruthy();
    expect((window as any).claude.office.versions).toHaveBeenCalledTimes(1);
    expect((window as any).claude.office.versions).toHaveBeenCalledWith('/home/u/proj/Essay.docx');
  });
});

// A preview reuses the drawer's top bar: the conversation title takes the filename's slot and its ✕ is the
// only close control (no second header).
describe('SessionDrawer previewing a past conversation', () => {

  /** Find a control by its hover hint: the app's <Tooltip> puts the words in `data-hint`. */
  const hintSel = (t: string) => `[data-hint="${t.replace(/"/g, '\\"')}"]`;
  const allByHint = (t: string) => Array.from(document.querySelectorAll(hintSel(t))) as HTMLElement[];
  const getByHint = (t: string): HTMLElement => {
    const found = allByHint(t);
    if (found.length !== 1) throw new Error(`expected one control hinted ${JSON.stringify(t)}, found ${found.length}`);
    return found[0];
  };
  const findByHint = async (t: string): Promise<HTMLElement> => {
    await waitFor(() => expect(allByHint(t).length).toBe(1));
    return getByHint(t);
  };


  // jsdom implements neither scrollIntoView nor matchMedia. `matches: false` keeps the wide layout.
  beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
    (window as any).matchMedia = (window as any).matchMedia || ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => true,
    }));
  });

  const SESSION = 'sess-preview';
  const ROOT = '/home/u/proj';
  // WHY the widened provider: one case previews an assistant-lane ('native') conversation.
  const PREVIEW: { provider: 'claude' | 'native'; id: string; title: string } = { provider: 'claude', id: 'abc', title: 'A conversation about the drawer' };

  function stateWithPreview() {
    return {
      ...initialArtifactState,
      // sessionArtifacts must be a real array: the drawer's inline `[]` fallback is new each render and makes
      // the orphan-check effect spin. The app always seeds the key before the drawer opens.
      sessionArtifacts: { [SESSION]: [] },
      drawerOpenBySession: { [SESSION]: true },
      activeSessionPreviewBySession: { [SESSION]: PREVIEW },
    };
  }

  function mockWindowClaude() {
    (window as any).claude = {
      artifacts: { get: vi.fn(), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }) },
      chatsearch: {
        read: vi.fn(async (req: { id: string }) => previewPage(req.id, [])),
        // 'unknown' keeps these header tests indifferent to Resume.
        resolve: vi.fn().mockResolvedValue({ ok: true, results: [{ status: 'unknown', query: '' }] }),
      },
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }) },
      tags: { list: vi.fn().mockResolvedValue([]) },
      // The resume card mounts ModelPicker, which asks for the model
      // lists on mount. Without these it throws on the undefined `.providers`
      // before anything renders.
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
      defaults: { get: vi.fn().mockResolvedValue({ model: 'sonnet', skipPermissions: false }) },
    };
  }

  describe('SessionDrawer: one header for a previewed conversation', () => {
    it('shows the conversation title in the top bar and exactly one close control', async () => {
      mockWindowClaude();
      render(
        <ArtifactContext.Provider value={{ state: stateWithPreview(), dispatch: vi.fn() }}>
          <SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="proj-1" projectName="proj" />
        </ArtifactContext.Provider>,
      );

      // Title occupies the same top-bar slot the filename does for a file.
      expect(await screen.findByText(PREVIEW.title)).toBeTruthy();

      // Exactly one close control on the whole pane — the drawer's, not a
      // second one from the pane. (Before the fix there were two: the drawer's
      // title-less bar plus the pane's own ✕.)
      expect(allByHint('Close')).toHaveLength(1);

      // The read-only caption sits in the scroll area, lane name first.
      expect(await screen.findByText(new RegExp(`${providerLabel(PREVIEW.provider)}.*read-only`))).toBeTruthy();
      expect(screen.queryByText(/Past conversation/)).toBeNull();
    });

    it('the ☰ list toggle and the bar layout work the same as they do for a file', async () => {
      mockWindowClaude();
      const { container } = render(
        <ArtifactContext.Provider value={{ state: stateWithPreview(), dispatch: vi.fn() }}>
          <SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="proj-1" projectName="proj" />
        </ArtifactContext.Provider>,
      );
      await screen.findByText(PREVIEW.title);

      const list = container.querySelector('.drawer-list') as HTMLElement;
      expect(list.className).toContain('w-0'); // collapsed by default, same as a freshly-opened file

      fireEvent.click(getByHint('Show list'));
      expect(list.className).toContain('w-[210px]');
    });

    it('clicking the bar close button closes the whole drawer for a preview — same action a file\'s close performs', async () => {
      mockWindowClaude();
      const dispatch = vi.fn();
      render(
        <ArtifactContext.Provider value={{ state: stateWithPreview(), dispatch }}>
          <SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="proj-1" projectName="proj" />
        </ArtifactContext.Provider>,
      );
      await screen.findByText(PREVIEW.title);

      fireEvent.click(getByHint('Close'));
      expect(dispatch).toHaveBeenCalledWith({ type: 'DRAWER_CLOSED', sessionId: SESSION });
    });

    it('falls back to the shared "Untitled conversation" copy when a referenced conversation has no title', async () => {
      mockWindowClaude();
      const state = {
        ...initialArtifactState,
        sessionArtifacts: { [SESSION]: [] }, // see stateWithPreview() comment above
        drawerOpenBySession: { [SESSION]: true },
        activeSessionPreviewBySession: { [SESSION]: { provider: 'native' as const, id: 'xyz', title: '' } },
      };
      render(
        <ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
          <SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="proj-1" projectName="proj" />
        </ArtifactContext.Provider>,
      );
      expect(await screen.findByText(COPY.untitled)).toBeTruthy();
    });
  });

  // ── Resume + tag/note sheet ──
  type Ok = Extract<ResolvedConversation, { status: 'ok' }>;

  function okRow(overrides: Partial<Ok> = {}): Ok {
    return {
      status: 'ok',
      id: PREVIEW.id,
      provider: 'claude',
      title: PREVIEW.title,
      projectName: 'proj',
      originalPath: '/home/u/proj',
      lastActive: '2026-08-20T00:00:00.000Z',
      createdAt: '2026-08-19T00:00:00.000Z',
      tags: [],
      complete: false,
      tombstone: false,
      projectSlug: 'proj-slug',
      projectPath: '/home/u/proj',
      missingProject: false,
      notSyncedYet: false,
      ...overrides,
    };
  }

  const TAGS = [{ id: 'tag_work', label: 'work', color: 'tag-blue', archived: false, createdAt: '' }];

  function mockWindowClaudeFor(row: ResolvedConversation | null, opts: {
    getMeta?: ReturnType<typeof vi.fn>; setTag?: ReturnType<typeof vi.fn>; setNote?: ReturnType<typeof vi.fn>;
  } = {}) {
    (window as any).claude = {
      artifacts: { get: vi.fn(), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }) },
      chatsearch: {
        read: vi.fn(async (req: { id: string }) => previewPage(req.id, [])),
        resolve: vi.fn().mockResolvedValue({ ok: true, results: row ? [row] : [] }),
      },
      session: {
        getMeta: opts.getMeta ?? vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }),
        setTag: opts.setTag ?? vi.fn().mockResolvedValue({ ok: true }),
        setNote: opts.setNote ?? vi.fn().mockResolvedValue({ ok: true }),
      },
      tags: { list: vi.fn().mockResolvedValue(TAGS), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
      // The resume card mounts ModelPicker, which asks for the model
      // lists on mount. Without these it throws on the undefined `.providers`
      // before anything renders.
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
      defaults: { get: vi.fn().mockResolvedValue({ model: 'sonnet', skipPermissions: false }) },
    };
  }

  function renderDrawerWithPreview(preview: typeof PREVIEW = PREVIEW) {
    const state = { ...stateWithPreview(), activeSessionPreviewBySession: { [SESSION]: preview } };
    return render(
      <ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
        <SessionDrawer cwd="" sessionId={SESSION} projectRoot={ROOT} projectId="proj-1" projectName="proj" />
      </ArtifactContext.Provider>,
    );
  }

  // Resume lives in a card at the foot of the preview; the top bar has tag and Complete only.
  describe('Resume card at the foot of the preview (spec A2 reasons)', () => {
    const resumeButton = () => screen.queryByRole('button', { name: 'Resume session' });

    it('offers the model picker and Resume session when the conversation resolves resumable, and nothing in the top bar', async () => {
      mockWindowClaudeFor(okRow());
      renderDrawerWithPreview();
      await waitFor(() => expect(resumeButton()).toBeTruthy());
      expect(resumeButton()).not.toBeDisabled();
      expect(screen.getByText('Model')).toBeTruthy();
      // A resume from here always opens a tab (chat search's path), so there is
      // no new-window switch.
      expect(screen.queryByRole('switch', { name: 'Launch in new window' })).toBeNull();
      // The old top-bar button is gone.
      expect(screen.queryByRole('button', { name: COPY.resume })).toBeNull();
    });

    it('says why, and offers no Resume, when the project folder is absent', async () => {
      mockWindowClaudeFor(okRow({ missingProject: true, projectSlug: '', projectPath: '' }));
      renderDrawerWithPreview();
      await waitFor(() => expect(screen.getAllByText(COPY.resumeMissingProject).length).toBeGreaterThan(0));
      expect(resumeButton()).toBeNull();
    });

    it('says why, and offers no Resume, when the transcript has not synced to this device', async () => {
      mockWindowClaudeFor(okRow({ notSyncedYet: true }));
      renderDrawerWithPreview();
      await waitFor(() => expect(screen.getAllByText(COPY.resumeNotSynced).length).toBeGreaterThan(0));
      expect(resumeButton()).toBeNull();
    });

    it('keeps Resume off on the assistant lane until a model is picked — that lane never launches without one', async () => {
      mockWindowClaudeFor(okRow({ provider: 'native' }));
      renderDrawerWithPreview({ ...PREVIEW, provider: 'native' });
      await waitFor(() => expect(resumeButton()).toBeTruthy());
      expect(resumeButton()).toBeDisabled();
      // Skip permissions is Claude-Code-only.
      expect(screen.queryByRole('switch', { name: 'Skip permissions' })).toBeNull();
    });

    it('Resume session dispatches youcoded:resume-session with the conversation and the picked options', async () => {
      mockWindowClaudeFor(okRow({ projectSlug: 'my-slug', projectPath: '/my/path' }));
      renderDrawerWithPreview();
      await waitFor(() => expect(resumeButton()).toBeTruthy());

      const heard = vi.fn();
      const listen = (e: any) => heard(e.detail);
      window.addEventListener('youcoded:resume-session', listen);
      fireEvent.click(resumeButton()!);
      window.removeEventListener('youcoded:resume-session', listen);

      // requestResume (tool-views/SessionRefActions.tsx) is reused verbatim —
      // the same shape App.tsx's listener expects. `binding` stays undefined on
      // the Claude lane.
      await waitFor(() => expect(heard).toHaveBeenCalledWith({
        claudeSessionId: PREVIEW.id,
        projectSlug: 'my-slug',
        projectPath: '/my/path',
        provider: 'claude',
        model: 'sonnet',
        dangerous: false,
        binding: undefined,
      }));
    });

    it('shows Complete in the top bar as the meta store has it, and toggling it writes the flag', async () => {
      const setFlag = vi.fn().mockResolvedValue({ ok: true });
      mockWindowClaudeFor(okRow(), { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: { complete: true } }) });
      (window as any).claude.session.setFlag = setFlag;
      renderDrawerWithPreview();
      const done = await screen.findByRole('button', { name: `Mark ${PREVIEW.title} not complete` });
      fireEvent.click(done);
      expect(setFlag).toHaveBeenCalledWith(PREVIEW.id, 'complete', false);
    });
  });

  describe('Preview header tag/note sheet (spec A1) — reads/writes through the meta store', () => {
    it('opens from the tag glyph and shows what session:get-meta answered, not the search index', async () => {
      mockWindowClaudeFor(okRow(), {
        getMeta: vi.fn().mockResolvedValue({ tags: ['tag_work'], note: 'a note', supported: true, flags: {} }),
      });
      renderDrawerWithPreview();
      await screen.findByText(PREVIEW.title);
      fireEvent.click(screen.getByRole('button', { name: `Organize ${PREVIEW.title}` }));

      expect(await screen.findByPlaceholderText('Search or create a tag…')).toBeInTheDocument();
      // An applied tag's pill carries ×, an unapplied one + (the Tags card, pick-menus-15).
      expect(screen.getByRole('button', { name: 'Remove work' })).toBeInTheDocument();
      // Session details shows the note as quoted words; clicking them edits it (session-details-2).
      expect(screen.getByText('“a note”')).toBeInTheDocument();
    });

    it('applies a tag optimistically and keeps it applied once session:set-tag confirms', async () => {
      const setTag = vi.fn().mockResolvedValue({ ok: true });
      mockWindowClaudeFor(okRow(), { setTag });
      renderDrawerWithPreview();
      await screen.findByText(PREVIEW.title);
      fireEvent.click(screen.getByRole('button', { name: `Organize ${PREVIEW.title}` }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add work' }));
      expect(screen.getByRole('button', { name: 'Remove work' })).toBeInTheDocument(); // optimistic, before the write resolves
      await waitFor(() => expect(setTag).toHaveBeenCalledWith(PREVIEW.id, 'tag_work', true));
      expect(screen.getByRole('button', { name: 'Remove work' })).toBeInTheDocument(); // still applied — the write succeeded
    });

    it('rolls back an optimistic tag apply when session:set-tag reports {ok:false} — negative case for the test above', async () => {
      const setTag = vi.fn().mockResolvedValue({ ok: false });
      mockWindowClaudeFor(okRow(), { setTag });
      renderDrawerWithPreview();
      await screen.findByText(PREVIEW.title);
      fireEvent.click(screen.getByRole('button', { name: `Organize ${PREVIEW.title}` }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add work' }));
      expect(screen.getByRole('button', { name: 'Remove work' })).toBeInTheDocument(); // optimistic
      // A failed write must not look like it succeeded (spec risk note) — the
      // chip un-applies once the refusal comes back.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add work' })).toBeInTheDocument());
    });

    it('rolls back a note edit when session:set-note reports {ok:false}', async () => {
      const setNote = vi.fn().mockResolvedValue({ ok: false });
      mockWindowClaudeFor(okRow(), {
        getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'original', supported: true, flags: {} }),
        setNote,
      });
      renderDrawerWithPreview();
      await screen.findByText(PREVIEW.title);
      fireEvent.click(screen.getByRole('button', { name: `Organize ${PREVIEW.title}` }));
      fireEvent.click(await findByHint('Edit note'));
      const noteField = screen.getByRole('textbox', { name: 'Note' });
      expect(noteField).toHaveValue('original');

      fireEvent.change(noteField, { target: { value: 'edited' } });
      fireEvent.blur(noteField);
      await waitFor(() => expect(setNote).toHaveBeenCalledWith(PREVIEW.id, 'edited'));
      // The UI must not keep a change the backend rejected.
      await waitFor(() => expect(screen.getByText('“original”')).toBeInTheDocument());
    });

    it('keeps a note edit once session:set-note confirms it — positive control for the rollback test above', async () => {
      const setNote = vi.fn().mockResolvedValue({ ok: true });
      mockWindowClaudeFor(okRow(), {
        getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'original', supported: true, flags: {} }),
        setNote,
      });
      renderDrawerWithPreview();
      await screen.findByText(PREVIEW.title);
      fireEvent.click(screen.getByRole('button', { name: `Organize ${PREVIEW.title}` }));
      fireEvent.click(await findByHint('Edit note'));
      const noteField = screen.getByRole('textbox', { name: 'Note' });

      fireEvent.change(noteField, { target: { value: 'edited' } });
      fireEvent.blur(noteField);
      await waitFor(() => expect(setNote).toHaveBeenCalledWith(PREVIEW.id, 'edited'));
      await waitFor(() => expect(screen.getByText('“edited”')).toBeInTheDocument());
    });
  });
});


// The session drawer keeps "Show deleted" (Project View does not): seeing everything done in a session is
// its purpose, so the flag is not unused.
const read = (p: string) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('showDeletedArtifacts survives the project-view merge', () => {
  it('is still consumed by SessionDrawer', () => {
    expect(read('src/renderer/components/SessionDrawer.tsx')).toContain('showDeletedArtifacts');
  });

  it('is still persisted as a synced appearance preference', () => {
    const ctx = read('src/renderer/state/theme-context.tsx');
    expect(ctx).toContain('showDeletedArtifacts');
    expect(ctx).toContain('persistAppearance({ showDeletedArtifacts');
  });

  it('is gone from project view', () => {
    expect(read('src/renderer/components/project-view/ProjectView.tsx')).not.toContain('showDeletedArtifacts');
    expect(read('src/renderer/components/project-view/tabs/FilesTab.tsx')).not.toContain('showDeletedArtifacts');
  });
});

// Escape from the chat box takes the files panel (which the app opens itself) at most once, then reaches
// the chat's stop handler. Peeling panel layers applies only with focus inside it.
describe('SessionDrawer — Escape beside the chat', () => {
  function mount() {
    const artifact: ArtifactRecord = {
      id: 'a1', path: 'notes.md', kind: 'internal', absolutePath: null,
      lastModified: new Date().toISOString(), status: 'active',
      versions: [{ id: 'v1', ts: new Date().toISOString(), sessionId: 'sess', type: 'create', author: 'agent' }],
      comments: [], tags: [],
    };
    const state = {
      ...initialArtifactState,
      sessionArtifacts: { sess: [artifact] },
      drawerOpenBySession: { sess: true },
      activeArtifactBySession: { sess: 'a1' },
    };
    (window as any).claude = {
      artifacts: {
        get: vi.fn(() => new Promise(() => {})),
        checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }),
        onChanged: undefined,
      },
    };
    const dispatch = vi.fn();
    const stop = vi.fn();
    // Stands in for App's chat passthrough: it acts only on an Escape no
    // overlay consumed (shouldForwardEscToPty keys off defaultPrevented).
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) stop(); };
    window.addEventListener('keydown', onKey);
    const utils = render(
      <EscCloseProvider>
        <input data-testid="chat-box" />
        <ArtifactContext.Provider value={{ state, dispatch }}>
          <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="proj-1" projectName="proj" />
        </ArtifactContext.Provider>
      </EscCloseProvider>,
    );
    const press = (el: Element) => fireEvent.keyDown(el, { key: 'Escape' });
    return { utils, dispatch, stop, press, off: () => window.removeEventListener('keydown', onKey) };
  }

  it('with focus in the chat box, the second Escape reaches the chat’s stop handler', () => {
    const { utils, dispatch, stop, press, off } = mount();
    const chat = utils.getByTestId('chat-box');
    chat.focus();
    press(chat);
    expect(dispatch).toHaveBeenCalledTimes(1); // the panel took one step back
    expect(stop).not.toHaveBeenCalled();
    press(chat);
    expect(stop).toHaveBeenCalledTimes(1);     // …and the next one stops the assistant
    press(chat);
    expect(stop).toHaveBeenCalledTimes(2);
    off();
  });

  it('with focus inside the panel, each Escape peels one of its layers', () => {
    const { utils, dispatch, stop, press, off } = mount();
    const inside = utils.container.querySelector('aside button') as HTMLElement;
    inside.focus();
    expect(document.activeElement).toBe(inside);
    press(inside); press(inside); press(inside);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(stop).not.toHaveBeenCalled();
    off();
  });
});

describe('SessionDrawer when every file of the chat is gone', () => {
  it('says so and offers to show them, never that none were written', async () => {
    const gone: ArtifactRecord = {
      id: 'g', path: 'out/gone.md', kind: 'internal', absolutePath: null,
      lastModified: new Date().toISOString(), status: 'deleted', versions: [], comments: [], tags: [],
    };
    const state = { ...initialArtifactState, sessionArtifacts: { sess: [gone] }, drawerOpenBySession: { sess: true }, activeArtifactBySession: {} };
    (window as any).claude = { artifacts: { get: vi.fn(), checkExistence: vi.fn().mockResolvedValue({ ok: true, missingIds: [] }) } };
    render(<ArtifactContext.Provider value={{ state, dispatch: vi.fn() }}>
      <SessionDrawer sessionId="sess" projectRoot="/home/u/proj" cwd="/home/u/proj" projectId="proj-1" projectName="proj" />
    </ArtifactContext.Provider>);
    expect(await screen.findByText('This chat’s files were moved or deleted.')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show deleted' }));
    expect(showDeleted).toHaveBeenCalledWith(true);
  });
});
