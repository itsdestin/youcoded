// @vitest-environment jsdom
// Projects kept on the person's other devices, on the Projects screen: listed among this device's, opened by a press, shown as a page on a device that has none.
import '@testing-library/jest-dom/vitest';
import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent, screen, within } from '@testing-library/react';
import { ProjectView } from '../src/renderer/components/project-view/ProjectView';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { resetProjectCopyForTests } from '../src/renderer/state/project-copy';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('../src/renderer/components/ScreenBand', () => ({ ScreenBand: () => null }));

const here = { id: 'p1', path: '/proj', name: 'Proj', stats: { artifactCount: 0 }, conversationCount: 0 } as any;
const TAX = { chatId: 'project:tax', name: 'Tax return', devices: [{ name: 'Laptop', online: true }], bytes: 100, available: true };
const PHOTOS = { chatId: 'project:photos', name: 'Photo book', devices: [{ name: 'Mac', online: false }], bytes: null, available: false };

let emit: (e: any) => void = () => undefined;
function setup({ local = [] as any[], away = [TAX] as any[], facts = undefined as any } = {}) {
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  const projects = [...local];
  const mesh = {
    state: () => Promise.resolve({ on: true, inSet: true, devices: [{ id: 'me', isThis: true }, { id: 'lap', isThis: false, pending: false }] }),
    otherProjects: vi.fn(async () => away),
    fetchProjectFacts: vi.fn(facts ?? (async () => ({ ok: true, facts: { chat: 'project:tax', name: 'Tax return', holderName: 'Laptop', needBytes: 2 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, enough: true, approx: false } }))),
    fetchProject: vi.fn(async () => ({ ok: true, job: 'j1' })),
    cancelFetchProject: vi.fn(async () => { emit({ type: 'failed', job: 'j1', chat: 'project:tax', failure: { reason: 'cancelled' } }); return { ok: true }; }),
    onFetchProjectEvent: (cb: (e: any) => void) => { emit = cb; return () => {}; },
    fetchProjectActive: async () => ({ jobs: [] }),
  };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    mesh,
    artifacts: {
      listAllFiles: () => Promise.resolve({ ok: true, files: [] }),
      listFolder: () => Promise.resolve({ ok: true, entries: [] }),
      listProjectsIndex: () => Promise.resolve({ ok: true, projects: [...projects] }),
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      get: () => Promise.resolve({ ok: false }),
      readBinary: () => Promise.resolve({ ok: false }),
      searchContent: () => Promise.resolve({ ok: true, hits: [] }),
    },
    project: { listConversations: () => Promise.resolve({ ok: true, conversations: [] }), listContext: () => Promise.resolve({ ok: true, groups: [] }), repoInfo: () => Promise.resolve(null) },
    syncSpaces: { status: () => Promise.reject(new Error('no sync in tests')), onEvent: () => () => {} },
    tags: { list: () => Promise.resolve([]) },
    on: {},
  };
  return { mesh, projects };
}

function Harness() {
  const [state] = useState<any>({ projectViewOpen: true, activeArtifactBySession: {} });
  const [dispatch] = useState(() => vi.fn());
  const value = React.useMemo(() => ({ state, dispatch }), [state, dispatch]);
  return (
    <ArtifactProvider value={value}>
      <ProjectView onNewConversation={vi.fn()} onResumeConversation={vi.fn() as any} settingsOpen={false} onToggleSettings={vi.fn()} />
    </ArtifactProvider>
  );
}

afterEach(() => { cleanup(); resetProjectCopyForTests(); vi.clearAllMocks(); });

const PAGE_WORDS = 'This project is not synced to this device. Enable sync, or create a new project.';

describe('projects that are only on other devices', () => {
  it('on a device that cannot hold project files they are named, with one sentence and nothing to turn on', async () => {
    const { mesh } = setup({ away: [{ ...TAX, available: false, filesNotHere: true }] });
    render(<Harness />);
    expect(await screen.findByText('Project files aren’t on iPhone yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tax return, switch project/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enable sync' })).toBeNull();
    expect(mesh.fetchProject).not.toHaveBeenCalled();
  });

  it('a device with none of its own shows the first one; turning it on downloads it with a ring, Stop puts it back, and when done it is an ordinary project', async () => {
    const { mesh, projects } = setup();
    render(<Harness />);
    expect(await screen.findByText(PAGE_WORDS)).toBeInTheDocument();
    expect(screen.getByText('Only on Laptop')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Enable sync' }));
    const go = await screen.findByRole('button', { name: 'Enable sync and download' });
    await vi.waitFor(() => expect(go).toBeEnabled());
    await act(async () => { fireEvent.click(go); });
    expect(mesh.fetchProject).toHaveBeenCalledWith({ chatId: 'project:tax' });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(mesh.cancelFetchProject).toHaveBeenCalledWith({ job: 'j1' });
    expect(await screen.findByText(PAGE_WORDS)).toBeInTheDocument();
    // again, to the end
    fireEvent.click(screen.getByRole('button', { name: 'Enable sync' }));
    const again = await screen.findByRole('button', { name: 'Enable sync and download' });
    await vi.waitFor(() => expect(again).toBeEnabled());
    await act(async () => { fireEvent.click(again); });
    projects.push({ ...here, name: 'Tax return' });
    mesh.otherProjects.mockResolvedValue([]);
    await act(async () => { emit({ type: 'done', job: 'j1', chat: 'project:tax', folder: '/proj', held: [] }); });
    await vi.waitFor(() => expect(screen.queryByText(PAGE_WORDS)).toBeNull());
    expect(screen.getAllByText('Tax return').length).toBeGreaterThan(0);
  });

  it('the window opens at once with no size until the answer is in, and a device that is off greys the button', async () => {
    setup({ away: [PHOTOS], facts: async () => ({ ok: false, failure: { reason: 'holder-offline', holderName: 'Mac' } }) });
    render(<Harness />);
    expect(await screen.findByRole('button', { name: 'Enable sync' })).toBeDisabled();
  });

  it('are listed among the ones here, found by searching, and a press opens the window', async () => {
    const { mesh } = setup({ local: [here], away: [TAX, PHOTOS], facts: () => new Promise(() => {}) });
    render(<Harness />);
    await vi.waitFor(() => expect(mesh.otherProjects).toHaveBeenCalled());
    fireEvent.click((await screen.findAllByText('Proj'))[0]);
    const list = await screen.findByRole('dialog', { name: 'Switch project' });
    expect(within(list).getByRole('button', { name: 'Photo book, Only on Mac, Offline' })).toBeInTheDocument();
    fireEvent.change(within(list).getByPlaceholderText('Jump to project…'), { target: { value: 'tax' } });
    expect(within(list).queryByText('Photo book')).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: 'Tax return, Only on Laptop' }));
    expect(await screen.findByText(/stored only on Laptop/)).toBeInTheDocument();
    expect(screen.queryByText(/needed/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Enable sync and download' })).toBeDisabled();
  });

  it('the download window never comes back by itself once its project has arrived, even when the start was never answered', async () => {
    const { mesh } = setup({ local: [here] });
    mesh.fetchProject.mockImplementation(() => new Promise(() => {}));
    render(<Harness />);
    await vi.waitFor(() => expect(mesh.otherProjects).toHaveBeenCalled());
    const openList = async () => { fireEvent.click((await screen.findAllByText('Proj'))[0]); return screen.findByRole('dialog', { name: 'Switch project' }); };
    fireEvent.click(within(await openList()).getByRole('button', { name: 'Tax return, Only on Laptop' }));
    const go = await screen.findByRole('button', { name: 'Enable sync and download' });
    await vi.waitFor(() => expect(go).toBeEnabled());
    await act(async () => { fireEvent.click(go); });
    mesh.otherProjects.mockResolvedValue([]);
    await act(async () => { emit({ type: 'done', job: 'j1', chat: 'project:tax', folder: '/tax', held: [] }); });
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Enable sync and download' })).toBeNull());
    // the folder is lost later: the project is elsewhere again
    mesh.otherProjects.mockResolvedValue([TAX]);
    const asked = mesh.otherProjects.mock.calls.length;
    const list = await openList();
    await vi.waitFor(() => expect(mesh.otherProjects.mock.calls.length).toBeGreaterThan(asked));
    await within(list).findByRole('button', { name: 'Tax return, Only on Laptop' });
    expect(screen.queryByRole('button', { name: 'Enable sync and download' })).toBeNull();
  });

  it('are sorted with the ones here by last use, unknown last, and no row moves while the list is open', async () => {
    const local = [{ ...here, id: 'o', path: '/old', name: 'Old', usedAt: 100 }, { ...here, id: 'n', path: '/new', name: 'New', usedAt: 300 }];
    const { mesh } = setup({ local, away: [{ ...PHOTOS, usedAt: null }, { ...TAX, usedAt: 200 }] });
    render(<Harness />);
    await vi.waitFor(() => expect(mesh.otherProjects).toHaveBeenCalled());
    fireEvent.click((await screen.findAllByText('Old'))[0]);
    const list = await screen.findByRole('dialog', { name: 'Switch project' });
    const rows = () => Array.from(list.querySelectorAll('[data-project-row]')).map((r) => r.getAttribute('aria-label')!.split(',')[0]);
    await vi.waitFor(() => expect(rows()).toEqual(['New', 'Tax return', 'Old', 'Photo book']));
    // the other device's copy was used since: the row stays where it was
    mesh.otherProjects.mockResolvedValue([{ ...PHOTOS, usedAt: 999 }, { ...TAX, usedAt: 200 }]);
    await act(async () => { emit({ type: 'progress', job: 'j1', chat: 'project:tax', phase: 'downloading', bytesDone: 1, bytesTotal: 2, holderName: 'Laptop' }); });
    expect(rows()).toEqual(['New', 'Tax return', 'Old', 'Photo book']);
  });

  it('a copy waiting its turn says Waiting, in the list and on the page', async () => {
    setup();
    render(<Harness />);
    await screen.findByText(PAGE_WORDS);
    await act(async () => { emit({ type: 'progress', job: 'j2', chat: 'project:tax', phase: 'preparing', bytesDone: 0, bytesTotal: 0, holderName: 'Laptop', queued: true }); });
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tax return, switch project' }));
    const list = await screen.findByRole('dialog', { name: 'Switch project' });
    expect(within(list).getByText('Waiting')).toBeInTheDocument();
  });

  it('on two devices the chip names one: the one that is on', async () => {
    setup({ away: [{ ...TAX, devices: [{ name: 'Mac', online: false }, { name: 'Laptop', online: true }] }] });
    render(<Harness />);
    expect(await screen.findByText('Only on Laptop')).toBeInTheDocument();
  });

  it('show under the chip the other device\'s file and chat counts, its size when it sends none, and "Offline" when it is off', async () => {
    const counted = { ...TAX, files: 12, chats: 1 };
    const older = { ...TAX, chatId: 'project:old', name: 'Old laptop', bytes: 2 * 1024 ** 2 };
    const { mesh } = setup({ local: [here], away: [counted, older, { ...PHOTOS, files: 3, chats: 0 }], facts: () => new Promise(() => {}) });
    render(<Harness />);
    await vi.waitFor(() => expect(mesh.otherProjects).toHaveBeenCalled());
    fireEvent.click((await screen.findAllByText('Proj'))[0]);
    const list = await screen.findByRole('dialog', { name: 'Switch project' });
    const row = (name: string) => within(list).getByText(name).closest('button')!;
    expect(row('Tax return').textContent).toContain('12 files · 1 chat');
    expect(row('Old laptop').textContent).toContain('2.1 MB');
    expect(row('Photo book').textContent).toContain('Offline');
    expect(row('Photo book').textContent).not.toContain('3 files');
  });
});
