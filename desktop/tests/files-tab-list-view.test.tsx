// @vitest-environment jsdom
// The Files tab's LIST view draws the same data as the grid, so a grid-only fix can break it. Pinned:
//   1. A file row carries name, kind and relative modified time.
//   2. A folder row carries its item COUNT (one level) and no date: a folder has no modified time of its own.
//   3. Loose files before folders, as in the grid.
//   4. The view choice is per app (localStorage).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import type { FileTypeGroup } from '../src/shared/artifacts/categorization';
import { folderPageFromRecords, FOLDER_PAGE_SIZE } from '../src/shared/artifacts/folder-page';
import { findByHint } from './helpers/hint-queries';

const listAllFiles = vi.fn();
// Folder browsing: one folder from disk, a page at a time. Answered from the
// same flat fixture by the helper the workbench uses, so both agree on order.
const listFolder = vi.fn();

// Two loose files and two files nested one folder deep, so listDir has both a
// file list and a folder to roll up.
const FILES = [
  { id: 'f1', kind: 'internal', path: 'notes.md', lastModified: new Date(Date.now() - 3 * 3600_000).toISOString() },
  { id: 'f2', kind: 'internal', path: 'chart.png', lastModified: new Date(Date.now() - 2 * 3600_000).toISOString() },
  { id: 'f3', kind: 'internal', path: 'docs/spec.md', lastModified: new Date().toISOString() },
  { id: 'f4', kind: 'internal', path: 'docs/plan.md', lastModified: new Date().toISOString() },
];

const project = { id: 'p1', path: '/proj', name: 'Proj' } as any;

function renderTab(view: 'grid' | 'list', search = '') {
  return render(
    <FilesTab
      project={project}
      search={search}
      types={new Set()}
      sortBy="name"
      view={view}
      onViewChange={vi.fn()}
      refreshKey={0}
      pvActiveId={null}
      artifactDispatch={vi.fn()}
    />,
  );
}

let io: ReturnType<typeof installFiringIntersectionObserver>;
beforeEach(() => {
  // jsdom lacks IntersectionObserver and grid thumbnails need it. It must FIRE: results draw in chunks, and a
  // no-op would strand them at the first one.
  io = installFiringIntersectionObserver();
  listAllFiles.mockResolvedValue({ ok: true, files: FILES });
  listFolder.mockImplementation((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(FILES as any, dir, opts)));
  (window as any).claude = {
    artifacts: {
      listAllFiles,
      listFolder,
      // The tab subscribes to file-change events and renders thumbnails; both
      // are irrelevant here, and both tolerate a rejected/absent channel.
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      get: () => Promise.resolve({ ok: false }),
      readBinary: () => Promise.resolve({ ok: false }),
      searchContent: () => Promise.resolve({ ok: true, hits: [] }),
    },
  };
});
afterEach(() => { cleanup(); io.restore(); vi.clearAllMocks(); });

describe('FilesTab list view', () => {
  it('gives each file a name, a kind and a relative time', async () => {
    const { container } = renderTab('list');
    const row = await findByHint(container, 'notes.md');
    expect(row.textContent).toContain('notes.md');
    expect(row.textContent).toContain('Document');
    expect(row.textContent).toMatch(/ago|just now/);
  });

  it('gives a folder its item count and no date', async () => {
    const { container } = renderTab('list');
    const row = await findByHint(container, 'docs');
    expect(row.textContent).toContain('2 items');
    expect(row.textContent).not.toMatch(/ago|just now/);
  });

  it('lists loose files before folders, as the grid does', async () => {
    const { container } = renderTab('list');
    await findByHint(container, 'docs');
    const titles = [...container.querySelectorAll('button[data-hint]')].map((b) => b.getAttribute('data-hint'));
    expect(titles.indexOf('chart.png')).toBeLessThan(titles.indexOf('docs'));
    expect(titles.indexOf('notes.md')).toBeLessThan(titles.indexOf('docs'));
  });

  // Which element scrolls: browsing, the box scrolls itself (bar inside the border; letting it just take the
  // column's height clips rows). Searching, the box is natural height and the column scrolls. jsdom has no
  // layout, so classes are the pin.
  const rowParent = (container: HTMLElement) =>
    container.querySelector('button[data-hint="notes.md"]')!.parentElement!;

  it('scrolls inside its own border while browsing folders', async () => {
    const { container } = renderTab('list');
    await findByHint(container, 'docs');
    const scroller = rowParent(container);
    expect(scroller.className).toContain('overflow-y-auto');
    // shrink-0 here would stop it taking the available height, so the COLUMN
    // would scroll again and the bar would leave the border.
    expect(scroller.className).not.toContain('shrink-0');
  });

  it('wraps the scroller in the rounded clip, so the bar cannot cross the corners', async () => {
    // Chromium does not clip a scrollbar by the element's own border-radius; an ancestor's does, hence two
    // elements.
    const { container } = renderTab('list');
    await findByHint(container, 'docs');
    const wrap = rowParent(container).parentElement!;
    expect(wrap.className).toContain('rounded-lg');
    expect(wrap.className).toContain('overflow-hidden');
    expect(wrap.className).toContain('border');
  });

  it('hands scrolling back to the column when searching', async () => {
    const { container } = renderTab('list', 'notes');
    await findByHint(container, 'notes.md');
    const box = rowParent(container);
    // Natural height: the name matches, their header and the content matches
    // below have to scroll together, not each in their own little window.
    expect(box.className).toContain('shrink-0');
    expect(box.className).not.toContain('overflow-y-auto');
  });

  it('draws cards, not rows, in grid view', async () => {
    const { container } = renderTab('grid');
    await findByHint(container, 'notes.md');
    // The thumbnail is the card's defining part and the list has none.
    expect(container.querySelector('.h-44')).not.toBeNull();
  });
});

describe('flat search results', () => {
  // Both views are separate draw sites: pinned on list alone, the default grid could draw every match.
  it.each(['list', 'grid'] as const)('draw a chunk at a time and the rest as you scroll (%s view)', async (view) => {
    // A search over a big project is the 2,000-card case; drawing every match
    // at once is what made typing in the search box stall.
    const many = Array.from({ length: REVEAL_CHUNK * 2 + 20 }, (_, i) => ({
      id: `m${i}`, kind: 'internal', path: `match-${String(i).padStart(3, '0')}.md`,
      lastModified: new Date().toISOString(),
    }));
    listAllFiles.mockResolvedValue({ ok: true, files: many });
    const { container } = renderTab(view, 'match');
    await findByHint(container, 'match-000.md');
    const rows = () => container.querySelectorAll('button[data-hint^="match-"]').length;
    expect(rows()).toBe(REVEAL_CHUNK);
    act(() => io.fireAll());
    await waitFor(() => expect(rows()).toBe(REVEAL_CHUNK * 2));
    act(() => io.fireAll());
    await waitFor(() => expect(rows()).toBe(many.length));
  });
});

describe('folder browsing', () => {
  it('keeps its scroll position when the sort changes', async () => {
    // The folder grid scrolls in the same box the flat results' reveal resets,
    // so a reset key that held the sort threw the reader back to the top here.
    const props = {
      project, search: '', types: new Set<FileTypeGroup>(), view: 'grid' as const, onViewChange: vi.fn(),
      refreshKey: 0, pvActiveId: null, artifactDispatch: vi.fn(),
    };
    const { container, rerender } = render(<FilesTab {...props} sortBy="name" />);
    await findByHint(container, 'notes.md');
    const box = container.querySelector('button[data-hint="notes.md"]')!.closest('.grid') as HTMLElement;
    box.scrollTop = 300;
    rerender(<FilesTab {...props} sortBy="recent" />);
    expect(box.scrollTop).toBe(300);
  });
});

// Folders are read one at a time from disk, paged, with no depth cap or size gate.
describe('folder browsing at any size', () => {
  const bigFolder = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `big/f-${String(i).padStart(5, '0')}.md`, kind: 'internal',
    path: `big/f-${String(i).padStart(5, '0')}.md`, lastModified: new Date().toISOString(),
  }));

  // WHY both views: grid and list are separate draw sites, and list view
  // scrolls inside its own box — a bound on one proves nothing about the other.
  it.each(['list', 'grid'] as const)('draws one chunk of a huge folder and pages the rest from disk (%s view)', async (view) => {
    const files = bigFolder(1200);
    listFolder.mockImplementation((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(files as any, dir, opts)));
    const { container } = render(
      <FilesTab project={project} search="" types={new Set()} sortBy="name" view={view}
        onViewChange={vi.fn()} refreshKey={0} pvActiveId={null} artifactDispatch={vi.fn()} />,
    );
    fireEvent.click(await findByHint(container, 'big'));
    await findByHint(container, 'big/f-00000.md');
    const rows = () => container.querySelectorAll('button[data-hint^="big/f-"]').length;
    // One chunk drawn, one page asked for — not 1,200 of either.
    expect(rows()).toBe(REVEAL_CHUNK);
    expect(listFolder).toHaveBeenLastCalledWith('p1', 'big', expect.objectContaining({ offset: 0 }));
    // Scroll to the end of what arrived: the next page is asked for from disk.
    for (let i = 0; i < FOLDER_PAGE_SIZE / REVEAL_CHUNK + 1; i++) act(() => io.fireAll());
    await waitFor(() => expect(listFolder).toHaveBeenCalledWith('p1', 'big', expect.objectContaining({ offset: FOLDER_PAGE_SIZE })));
    expect(rows()).toBeLessThanOrEqual(FOLDER_PAGE_SIZE + REVEAL_CHUNK);
  });

  it('opens a folder deeper than the old six-level limit', async () => {
    const deep = [{ id: 'a/b/c/d/e/f/g/h/deep.md', kind: 'internal', path: 'a/b/c/d/e/f/g/h/deep.md', lastModified: '' }];
    listFolder.mockImplementation((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(deep as any, dir, opts)));
    const { container } = renderTab('list');
    for (const seg of ['a', 'a/b', 'a/b/c', 'a/b/c/d', 'a/b/c/d/e', 'a/b/c/d/e/f', 'a/b/c/d/e/f/g', 'a/b/c/d/e/f/g/h']) {
      fireEvent.click(await findByHint(container, seg));
    }
    expect(await findByHint(container, 'a/b/c/d/e/f/g/h/deep.md')).toBeTruthy();
  });

  it('never fetches the whole-project list just to browse', async () => {
    const { container } = renderTab('list');
    await findByHint(container, 'notes.md');
    expect(listAllFiles).not.toHaveBeenCalled();
  });

  it('asks for the whole-project list once a search needs it, with no home-folder gate', async () => {
    const { container } = renderTab('list', 'notes');
    await findByHint(container, 'notes.md');
    expect(listAllFiles).toHaveBeenCalledWith('p1', { force: true });
  });

  it('shows the real reason and a Retry when the system refuses a folder — never an empty folder', async () => {
    listFolder.mockResolvedValue({ ok: false, error: 'permission-denied' });
    const { findByText, queryByText, getByRole } = renderTab('list');
    expect(await findByText(/permission denied/)).toBeTruthy();
    expect(getByRole('button', { name: /try again/i })).toBeTruthy();
    expect(queryByText('No files found in this project folder.')).toBeNull();
    expect(queryByText('This folder is empty.')).toBeNull();
  });

  it('says why a huge folder stopped when a later page fails, and Retry carries on', async () => {
    const files = bigFolder(400);
    let failNext = true;
    listFolder.mockImplementation((_id: string, dir: string, opts: any) => {
      if ((opts?.offset ?? 0) > 0 && failNext) { failNext = false; return Promise.resolve({ ok: false, error: 'permission-denied' }); }
      return Promise.resolve(folderPageFromRecords(files as any, dir, opts));
    });
    const { container, findByText, getByRole } = render(
      <FilesTab project={project} search="" types={new Set()} sortBy="name" view="list"
        onViewChange={vi.fn()} refreshKey={0} pvActiveId={null} artifactDispatch={vi.fn()} />,
    );
    fireEvent.click(await findByHint(container, 'big'));
    await findByHint(container, 'big/f-00000.md');
    for (let i = 0; i < FOLDER_PAGE_SIZE / REVEAL_CHUNK + 1; i++) act(() => io.fireAll());
    expect(await findByText(/Some of this folder isn’t shown/)).toBeTruthy();
    fireEvent.click(getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(listFolder.mock.calls.filter((c: any[]) => c[2]?.offset === FOLDER_PAGE_SIZE)).toHaveLength(2));
    for (let i = 0; i < 6; i++) act(() => io.fireAll());
    await waitFor(() => expect(container.querySelectorAll('button[data-hint^="big/f-"]').length).toBeGreaterThan(FOLDER_PAGE_SIZE));
  });

  it("keeps a failed search's error to search results", async () => {
    listAllFiles.mockRejectedValue(new Error('host refused'));
    const props = {
      project, types: new Set<FileTypeGroup>(), sortBy: 'name' as const, view: 'list' as const, onViewChange: vi.fn(),
      refreshKey: 0, pvActiveId: null, artifactDispatch: vi.fn(),
    };
    const { container, findByText, queryByText, rerender } = render(<FilesTab {...props} search="notes" />);
    expect(await findByText(/host refused/)).toBeTruthy();
    // Clearing the search returns to the folder, which loaded fine.
    rerender(<FilesTab {...props} search="" />);
    await findByHint(container, 'notes.md');
    expect(queryByText(/host refused/)).toBeNull();
  });

  it('keeps the "first batch" note to search results', async () => {
    listAllFiles.mockResolvedValue({ ok: true, files: FILES, truncated: true });
    const browsing = renderTab('list');
    await findByHint(browsing.container, 'notes.md');
    expect(browsing.queryByText(/showing the first batch/)).toBeNull();
    cleanup();
    const searching = renderTab('list', 'notes');
    expect(await searching.findByText(/showing the first batch/)).toBeTruthy();
  });
});

describe('the view preference', () => {
  it('is stored app-wide, not against a project id', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src/renderer/components/project-view/ProjectView.tsx'), 'utf8');
    // The key must not be interpolated with a project id — Q-4a chose ONE
    // answer to "what view am I in", not one per project.
    expect(src).toContain("const FILE_VIEW_KEY = 'youcoded.projectView.fileView'");
    expect(src).toMatch(/localStorage\.setItem\(FILE_VIEW_KEY, fileView\)/);
  });
});
