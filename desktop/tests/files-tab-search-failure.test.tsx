// @vitest-environment jsdom
// A search inside files that timed out, failed or could not run must never read as "No files match".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';

const searchContent = vi.fn();
beforeEach(() => {
  (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  (window as any).claude = {
    capabilities: { contentSearch: true },
    artifacts: {
      listAllFiles: vi.fn().mockResolvedValue({ ok: true, files: [] }),
      listFolder: vi.fn().mockResolvedValue({ ok: true, files: [], dirs: [], hasMore: false }),
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      searchContent,
    },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); delete (globalThis as any).IntersectionObserver; });

const tab = () => render(
  <FilesTab
    project={{ id: 'p1', path: '/proj', name: 'Proj' } as any} search="needle" types={new Set()} sortBy="name"
    view="list" onViewChange={vi.fn()} refreshKey={0} pvActiveId={null} artifactDispatch={vi.fn()}
  />,
);

describe('FilesTab content search that did not finish', () => {
  it.each([
    ['timed out', () => searchContent.mockResolvedValue({ ok: true, hits: [], truncated: true }), /didn’t finish/],
    ['could not run', () => searchContent.mockResolvedValue({ ok: false, hits: [], error: 'the search tool could not start' }), /Couldn’t search inside files: the search tool could not start/],
    ['was rejected', () => searchContent.mockRejectedValue(new Error('gone')), /Couldn’t search inside files/],
  ])('says so, with Try again, when it %s', async (_name, arrange, words) => {
    arrange();
    tab();
    expect((await screen.findByRole('alert', {}, { timeout: 3000 })).textContent).toMatch(words);
    expect(screen.queryByText(/No files match/)).toBeNull();
    searchContent.mockResolvedValue({ ok: true, hits: [], truncated: false });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(/No files match/, {}, { timeout: 3000 });
    expect(searchContent).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('FilesTab search that passed over a very long line', () => {
  it('says so, with no Try again that could never succeed', async () => {
    searchContent.mockResolvedValue({ ok: true, hits: [], truncated: false, skippedLongLines: true });
    tab();
    await screen.findByText(/very long lines weren’t searched/, {}, { timeout: 3000 });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('FilesTab matches inside files', () => {
  it('follow the file-type filter and "Show hidden files"', async () => {
    searchContent.mockResolvedValue({ ok: true, truncated: false, hits: [
      { path: 'notes.md', line: 1, text: 'needle' },
      { path: '.private/key.md', line: 1, text: 'needle' },
      { path: 'table.csv', line: 1, text: 'needle' },
    ] });
    render(
      <FilesTab
        project={{ id: 'p1', path: '/proj', name: 'Proj' } as any} search="needle" types={new Set(['document'])} sortBy="name"
        view="list" onViewChange={vi.fn()} refreshKey={0} pvActiveId={null} artifactDispatch={vi.fn()}
      />,
    );
    await screen.findByText('notes.md', {}, { timeout: 3000 });
    expect(screen.queryByText('key.md')).toBeNull();
    expect(screen.queryByText('table.csv')).toBeNull();
  });
});

describe('FilesTab whole-project list the computer refused', () => {
  it('says it could not load, never that there are no files', async () => {
    searchContent.mockResolvedValue({ ok: true, hits: [], truncated: false });
    (window as any).claude.artifacts.listAllFiles.mockResolvedValue({ ok: false, error: 'bad-request' });
    tab();
    expect((await screen.findByRole('alert', {}, { timeout: 3000 })).textContent).toMatch(/Couldn’t load your files: bad-request/);
    expect(screen.queryByText(/No files match/)).toBeNull();
  });
});
