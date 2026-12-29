// @vitest-environment jsdom
// A file edited outside this screen (by another device, or another program): its card reads it again.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { folderPageFromRecords } from '../src/shared/artifacts/folder-page';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';

const FILES = [{ id: 'notes.txt', kind: 'internal', path: 'notes.txt', lastModified: '2026-01-01T00:00:00.000Z', versions: [] }];
const project = { id: 'p1', path: '/proj', name: 'Proj' } as any;
afterEach(() => { cleanup(); delete (window as any).claude; vi.restoreAllMocks(); });

describe('Files tab: a card follows an edit', () => {
  it('shows the new lines after the file is changed elsewhere, without listing the folder again', async () => {
    const seen = installFiringIntersectionObserver();
    (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    let text = 'the old line';
    let changed: (e: unknown) => void = () => {};
    const listFolder = vi.fn((_id: string, dir: string, opts: any) => Promise.resolve(folderPageFromRecords(FILES as any, dir, opts)));
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      artifacts: {
        listAllFiles: () => Promise.resolve({ ok: true, files: FILES }),
        listFolder,
        onChanged: (cb: (e: unknown) => void) => { changed = cb; return () => {}; },
        watchProject: () => Promise.resolve(),
        unwatchProject: () => Promise.resolve(),
        get: () => Promise.resolve({ ok: true, content: text }),
      },
      project: { repoInfo: () => Promise.resolve(null) },
      syncSpaces: { status: () => Promise.reject(new Error('no sync in tests')), onEvent: () => () => {} },
      tags: { list: () => Promise.resolve([]) },
      on: {},
    };
    const view = render(<FilesTab project={project} search="" types={new Set()} sortBy="name" view="grid" onViewChange={vi.fn()} refreshKey={0} hidden={false} pvActiveId={null} artifactDispatch={vi.fn()} />);
    await vi.waitFor(() => { act(() => seen.fireAll()); expect(view.container).toHaveTextContent('the old line'); });
    const listed = listFolder.mock.calls.length;
    text = 'the new line';
    await act(async () => { changed({ projectRoot: '/proj', artifactId: 'notes.txt', kind: 'edit', by: 'external' }); });
    await vi.waitFor(() => expect(view.container).toHaveTextContent('the new line'));
    expect(listFolder.mock.calls.length).toBe(listed);
    // a project whose folder was gone and is back (Restore) is listed again, so an old "this folder isn't at" goes
    const tab = (p: object) => <FilesTab project={p as any} search="" types={new Set()} sortBy="name" view="grid" onViewChange={vi.fn()} refreshKey={0} hidden={false} pvActiveId={null} artifactDispatch={vi.fn()} />;
    view.rerender(tab({ ...project, missing: true }));
    const gone = listFolder.mock.calls.length;
    view.rerender(tab({ ...project, missing: false }));
    await vi.waitFor(() => expect(listFolder.mock.calls.length).toBeGreaterThan(gone));
  });
});
