// @vitest-environment jsdom
// Opening a page reads it once. The "data changed under the page" effect used to read it all again as soon as the
// load finished (twice the bytes, and main re-lists every page per read). It must still read again when told to.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { notePageChange } from '../src/renderer/components/pages/page-change-notices';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const doc = { id: 'p:money', name: 'Money', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [], html: '<p>money</p>', data: { n: 1 } };
let get: ReturnType<typeof vi.fn>;

const host = () => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:money' }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} />
  </ArtifactProvider>
);
const changedList = () => { snapshot.current = { ...snapshot.current, pages: [...snapshot.current.pages] }; };

beforeEach(() => {
  snapshot.current = { pages: [{ ...doc, html: undefined }], loaded: true, failed: false };
  get = vi.fn(async () => ({ ok: true, page: doc }));
  (window as any).claude = { capabilities: {}, pages: { get, list: vi.fn(async () => []) } };
});
afterEach(() => { delete (window as any).claude; });

async function open() {
  const view = render(host());
  await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
  await act(async () => {});
  return view;
}

describe('opening a page', () => {
  it('reads it once, and again when the list changes afterwards', async () => {
    const view = await open();
    expect(get).toHaveBeenCalledTimes(1);
    changedList();
    view.rerender(host());
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('reads again at once when a change was announced while the page was still loading', async () => {
    get.mockImplementationOnce(async () => { notePageChange(); return { ok: true, page: doc }; });
    const view = await open();
    expect(get).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});
