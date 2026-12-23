// @vitest-environment jsdom
// A large file of a synced project that is not on this device: it is still listed, one control downloads
// and stops it without opening it, and opening it starts the download once.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor, fireEvent, renderHook } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { useGetOnOpen, useProjectFile, inFolder } from '../src/renderer/components/mesh/project-files';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { folderPageFromRecords } from '../src/shared/artifacts/folder-page';
import type { MeshProjectFile } from '../src/shared/mesh-devices-types';

const row = (more: Partial<MeshProjectFile>): MeshProjectFile => ({ path: 'scans.pdf', size: 48_000_000, state: 'not-here', done: 0, hasOld: false, ...more });
const away = (more: Partial<MeshProjectFile>) => ({ ...row(more), root: '/proj' });
let files: MeshProjectFile[] = [];
const getProjectFile = vi.fn(async () => ({ ok: true }));
const stopProjectFile = vi.fn(async () => ({ ok: true }));
const dispatch = vi.fn();
let io: ReturnType<typeof installFiringIntersectionObserver>;

beforeEach(() => {
  io = installFiringIntersectionObserver();
  (window as any).claude = {
    mesh: { projectFiles: async () => ({ ok: true, root: '/proj', files }), getProjectFile, stopProjectFile },
    artifacts: {
      listAllFiles: async () => ({ ok: true, files: [] }),
      listFolder: async (_id: string, dir: string, opts: any) => folderPageFromRecords([], dir, opts),
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      searchContent: async () => ({ ok: true, hits: [] }),
    },
  };
});
afterEach(() => { cleanup(); io.restore(); vi.clearAllMocks(); });

const tab = () => render(
  <FilesTab project={{ id: 'p1', path: '/proj', name: 'Proj' } as any} search="" types={new Set()} sortBy="name" view="list"
    onViewChange={vi.fn()} refreshKey={0} pvActiveId={null} artifactDispatch={dispatch} />,
);

describe('a large file that is not on this device', () => {
  it('is listed, and its control downloads it without opening it', async () => {
    files = [row({})];
    const { findByRole, container } = tab();
    fireEvent.click(await findByRole('button', { name: 'Download' }));
    expect(container.textContent).toContain('scans.pdf');
    await waitFor(() => expect(getProjectFile).toHaveBeenCalledWith({ folder: '/proj', path: 'scans.pdf' }));
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ACTIVE_ARTIFACT_SET' }));
  });

  it('can be stopped while it comes', async () => {
    files = [row({ state: 'downloading', done: 1_000_000 })];
    const { findByRole } = tab();
    fireEvent.click(await findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(stopProjectFile).toHaveBeenCalledWith({ folder: '/proj', path: 'scans.pdf' }));
  });

  it('offers no control while it cannot come', async () => {
    files = [row({ state: 'cant-now', from: 'Desktop' })];
    const { findByText, queryByRole } = tab();
    await findByText(/Desktop/);
    expect(queryByRole('button', { name: /Download|Stop/ })).toBeNull();
  });

  it('comes alive by itself once a waiting one can come', async () => {
    files = [row({ state: 'cant-now' })];
    const { findByRole, findByText } = tab();
    await findByText(/Waiting/);
    files = [row({ state: 'downloading' })];
    await findByRole('button', { name: 'Stop' }, { timeout: 8000 });
  }, 12_000);

  it('is found from a folder inside the project, or beside it', async () => {
    files = [row({ path: 'sub/a.pdf' }), row({ path: 'b.pdf' })];
    const { result } = renderHook(() => [useProjectFile('/proj/sub', 'a.pdf'), useProjectFile('/proj/sub', '../b.pdf'), useProjectFile('/proj/sub', 'b.pdf')]);
    await waitFor(() => expect(result.current.map((f) => f?.path)).toEqual(['sub/a.pdf', 'b.pdf', undefined]));
  });

  it('starts once when opened, and stays stopped after that', () => {
    const { rerender } = renderHook(({ f }) => useGetOnOpen(f, 'one'), { initialProps: { f: away({}) } });
    rerender({ f: away({ state: 'downloading' }) });
    rerender({ f: away({ state: 'not-here' }) });
    expect(getProjectFile).toHaveBeenCalledTimes(1);
  });

  it('is matched by a path inside the folder, never one outside it', () => {
    expect(inFolder('/proj', '/proj/a/b.pdf')).toBe('a/b.pdf');
    expect(inFolder('/proj', './a.pdf')).toBe('a.pdf');
    expect(inFolder('/proj', '/elsewhere/a.pdf')).toBeNull();
  });
});
