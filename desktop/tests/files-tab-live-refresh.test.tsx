// @vitest-environment jsdom
// The Files tab follows the folder on screen, and a search follows the whole project at the moments it can.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { folderPageFromRecords } from '../src/shared/artifacts/folder-page';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const record = (path: string) => ({ id: path, kind: 'internal', path, lastModified: new Date().toISOString() });
let files: ReturnType<typeof record>[];
let tell: (evt: object) => void;
const watch = vi.fn(async () => ({ ok: true }));
const unwatch = vi.fn(async () => ({ ok: true }));
const listAllFiles = vi.fn(async () => ({ ok: true, files }));
const listFolder = vi.fn(async (_id: string, dir: string, opts: any) => folderPageFromRecords(files as any, dir, opts));

beforeEach(() => {
  files = [record('notes.md'), record('docs/plan.md')];
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    artifacts: {
      listAllFiles, listFolder, watch, unwatch,
      onChanged: (cb: (evt: object) => void) => { tell = cb; return () => {}; },
      get: async () => ({ ok: false }), readBinary: async () => ({ ok: false }), searchContent: async () => ({ ok: true, hits: [] }),
    },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const tab = (over: object = {}) => (
  <ArtifactProvider value={{ state: { projectViewOpen: true, activeArtifactBySession: {} }, dispatch: vi.fn() } as any}>
    <FilesTab project={{ id: 'p1', path: '/proj', name: 'Proj' } as any} search="" types={new Set()} sortBy="name" view="list"
      onViewChange={() => {}} refreshKey={0} hidden={false} pvActiveId={null} artifactDispatch={vi.fn()} {...over} />
  </ArtifactProvider>
);
const inFolder = (relDir: string) => ({ projectRoot: '/proj', relDir, kind: 'list', by: 'external' });

it('watches the folder on screen, moves with the reader, and shows a new file in it', async () => {
  render(tab());
  await screen.findByText('notes.md');
  expect(watch).toHaveBeenLastCalledWith('/proj', { relDir: '' });
  files = [...files, record('new.md')];
  act(() => tell(inFolder('')));
  await screen.findByText('new.md');
  fireEvent.click(screen.getByText('docs'));
  await screen.findByText('plan.md');
  expect(watch).toHaveBeenLastCalledWith('/proj', { relDir: 'docs' });
  await waitFor(() => expect(unwatch).toHaveBeenCalledWith('/proj', { relDir: '' }));
  files = [...files, record('docs/second.md')];
  act(() => tell(inFolder('docs')));
  await screen.findByText('second.md');
});

it('while hidden it only remembers, then reads once on return', async () => {
  const view = render(tab());
  await screen.findByText('notes.md');
  view.rerender(tab({ hidden: true }));
  listFolder.mockClear();
  files = [...files, record('new.md')];
  act(() => { tell(inFolder('')); tell(inFolder('')); });
  // settle (negative assertion): longer than the tab's own 500 ms wait.
  await new Promise((r) => setTimeout(r, 700));
  expect(listFolder).not.toHaveBeenCalled();
  view.rerender(tab({ hidden: false }));
  await screen.findByText('new.md');
  expect(listFolder).toHaveBeenCalledTimes(1);
});

it('a search reads the whole project when it starts, on coming back to the window, and after the app itself adds a file', async () => {
  const view = render(tab());
  await screen.findByText('notes.md');
  expect(listAllFiles).not.toHaveBeenCalled();
  view.rerender(tab({ search: 'm' }));
  await screen.findByText('plan.md');
  files = [...files, record('far/away-memo.md')];
  fireEvent.focus(window);
  await screen.findByText('away-memo.md');
  files = [...files, record('far/made-by-app.md')];
  act(() => tell({ projectRoot: '/proj', artifactId: 'x', kind: 'create', by: 'agent' }));
  await screen.findByText('made-by-app.md');
  view.rerender(tab());
  files = [...files, record('far/later-memo.md')];
  view.rerender(tab({ search: 'memo' }));
  await screen.findByText('later-memo.md');
});
