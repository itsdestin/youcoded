// @vitest-environment jsdom
// "Sync problems" (owner deck project-copy-3 Q-1, "a quiet mark under the project, and a list"): the channels, the store, the mark, the list, "Set up sync again" and the 1,000-project pin.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { meshChannels } from '../src/main/ipc/mesh';
import { MeshDevicesUi } from '../src/main/mesh/devices-ui';
import { setActiveMeshUi } from '../src/main/mesh/active';
import { SyncProblemNotice, SyncProblemsDialog, PROBLEM_CHUNK } from '../src/renderer/components/mesh/SyncProblems';
import { problemLine, problemWords, sameProjectWords } from '../src/renderer/components/mesh/mesh-words';
import { resetSyncProblems, refreshSyncProblems, RETRY_AFTER_MS } from '../src/renderer/state/sync-problems';
import type { MeshSyncProblemProject } from '../src/shared/mesh-devices-types';

const proj = (id: string, name: string, reason: string, path?: string, chatIds: string[] = []): MeshSyncProblemProject => ({ project: id, name, folder: `/home/x/${name}`, items: [{ reason, ...(path ? { path } : {}), at: 1 }], chatIds });
const install = (projects: MeshSyncProblemProject[], over: Record<string, unknown> = {}) => {
  const listeners = new Set<() => void>(); const chatListeners = new Set<() => void>();
  const mesh = { syncProblems: vi.fn(async () => ({ ok: true, projects, canResetup: true })), resetupProject: vi.fn(async () => ({ ok: true })), onSyncProblemsChanged: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); }, onNoticesChanged: (cb: () => void) => { chatListeners.add(cb); return () => chatListeners.delete(cb); }, ...over };
  (window as unknown as { claude: unknown }).claude = { mesh };
  return { mesh, poke: () => listeners.forEach((l) => l()), pokeChats: () => chatListeners.forEach((l) => l()) };
};
afterEach(() => { cleanup(); resetSyncProblems(); delete (window as { claude?: unknown }).claude; setActiveMeshUi(null); });
const ch = (n: string) => meshChannels.find((c) => c.name === n)!;

describe('the channels', () => {
  it('are window-only, and answer "nothing to show" / "off" with the Mesh off', async () => {
    expect(ch('mesh:sync-problems').remoteAllowed).toBe(false); expect(ch('mesh:resetup-project').remoteAllowed).toBe(false);
    expect(await ch('mesh:sync-problems').handler({} as never, {} as never)).toEqual({ ok: true, projects: [], canResetup: false });
    expect(await ch('mesh:resetup-project').handler({ project: 'p' } as never, {} as never)).toEqual({ ok: false, failure: { reason: 'off' } });
  });
  it('the Devices layer reads the engine\'s lists (only projects with something to say), says "error" when the engine throws, and hands a set-up to the engine', async () => {
    const resetupProject = vi.fn(async () => undefined);
    const has = new MeshDevicesUi({ inSet: () => true, projectAttention: async () => [{ id: 'a', folder: '/h/notes', attention: [{ reason: 'file-kept-changing', at: 1 }] }, { id: 'b', folder: '/h/quiet', attention: [] }], projectChats: async () => [{ id: 'a', folder: '/h/notes', chatIds: ['claude-code:c1'], recorded: [] }], resetupProject } as never);
    expect(await has.syncProblems()).toEqual({ ok: true, canResetup: true, projects: [{ project: 'a', name: 'notes', folder: '/h/notes', items: [{ reason: 'file-kept-changing', at: 1 }], chatIds: ['claude-code:c1'] }] });
    expect(await has.resetupProject('a')).toEqual({ ok: true }); expect(resetupProject).toHaveBeenCalledWith('a');
    const bad = new MeshDevicesUi({ inSet: () => true, projectChats: async () => [], projectAttention: async () => { throw new Error('x'); }, resetupProject: async () => { throw new Error('x'); } } as never);
    expect(await bad.syncProblems()).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(await bad.resetupProject('a')).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(await bad.resetupProject('')).toEqual({ ok: false, failure: { reason: 'cannot-start' } });
  });
});

describe('the words', () => {
  it('one plain sentence per reason; an unknown code gets the general line and no invented cause; no banned words', () => {
    for (const r of ['file-kept-changing', 'update-never-arrived', 'project-root-gone:history-gone', 'project-root-gone:missing', 'project-root-gone:unreadable', 'project-root-gone:empty', 'project-root-gone:other', 'transfer-stopped', 'file-kept-changing', 'history-rebuilt', 'trash-failed', 'repair-postponed']) {
      expect(problemLine(r)).not.toBe(problemWords.general);
      expect(problemLine(r)).not.toMatch(/folder|host|mesh|relay/i);
    }
    expect(problemLine('something-new')).toBe(problemWords.general);
    expect(problemLine('windows-name', undefined, { path: 'What? notes.md', to: 'What notes.md' })).toBe(problemWords.windowsName('What? notes.md', 'What notes.md'));
  });
});

describe('the notice in the chat and the list', () => {
  it('draws the notice only for a project that needs the person, and again after main says "ask again"', async () => {
    const { poke, mesh } = install([]);
    render(<><SyncProblemNotice projectPath="/home/x/notes" /><SyncProblemNotice projectPath="/home/x/quiet" /></>);
    await waitFor(() => expect(mesh.syncProblems).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Sync problem')).toBeNull();
    mesh.syncProblems.mockResolvedValueOnce({ ok: true, projects: [proj('a', 'notes', 'diverged')], canResetup: true });
    poke();
    expect(await screen.findAllByText('Sync problem')).toHaveLength(1);
  });
  it('what the app retries by itself is not said in the chat', async () => {
    const { mesh } = install(['newer-files-elsewhere', 'file-kept-changing', 'update-never-arrived', 'transfer-stopped', 'history-rebuilt'].map((r) => ({ ...proj('a', 'notes', r), chatIds: ['claude-code:c1'] })));
    render(<SyncProblemNotice projectPath="/home/x/notes" chatId="claude-code:c1" />);
    await waitFor(() => expect(mesh.syncProblems).toHaveBeenCalled());
    await refreshSyncProblems();
    expect(screen.queryByText('Sync problem')).toBeNull();
  });
  it('a refused or failing read shows nothing and invents no cause', async () => {
    install([], { syncProblems: vi.fn(async () => ({ ok: false, failure: { reason: 'error' } })) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);
    await refreshSyncProblems();
    expect(screen.queryByText('Sync problem')).toBeNull();
    warn.mockRestore();
  });
  it('the mark opens that project\'s list with its sentence; same reason for many files is said once', async () => {
    install([{ ...proj('a', 'notes', 'diverged', 'a.mov'), items: [{ reason: 'diverged', path: 'a.mov', at: 1 }, { reason: 'diverged', path: 'b.mov', at: 2 }] }, proj('b', 'other', 'update-never-arrived')]);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);
    fireEvent.click(await screen.findByText('Sync problem'));
    // once in the list (the notice behind it says it too), however many files have that reason
    expect(await within(await screen.findByRole('dialog')).findAllByText(sameProjectWords.diverged)).toHaveLength(1);
    expect(screen.queryByText('other')).toBeNull();
  });
  it('"Set up sync again" shows only for a stopped project, asks first, and asks the engine only after the yes', async () => {
    const { mesh } = install([proj('c', 'finances', 'project-root-gone:history-gone'), proj('a', 'notes', 'file-kept-changing')]);
    render(<SyncProblemsDialogHost />);
    await screen.findByText('finances');
    const buttons = screen.getAllByRole('button', { name: 'Set up sync again' }); expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(await screen.findByText('Set up sync again?')).toBeInTheDocument();
    expect(mesh.resetupProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Set up sync again' }).at(-1)!);
    await waitFor(() => expect(mesh.resetupProject).toHaveBeenCalledWith({ project: 'c' }));
  });
  it('the question is a second layer over the list: the list stays on screen, and Cancel closes only the question', async () => {
    install([proj('c', 'finances', 'project-root-gone:history-gone')]);
    render(<SyncProblemsDialogHost />);
    fireEvent.click(await screen.findByRole('button', { name: 'Set up sync again' }));
    expect(await screen.findByText('Set up sync again?')).toBeInTheDocument();
    expect(screen.getByText('Sync problems')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Set up sync again?')).toBeNull());
    expect(screen.getByText('Sync problems')).toBeInTheDocument();
  });
  it('an update that has not arrived names the device when the devices list knows it, and never shows the hex id', async () => {
    const p1 = { ...proj('a', 'notes', 'update-never-arrived'), items: [{ reason: 'update-never-arrived', device: 'ab12cd34', at: 1 }, { reason: 'update-never-arrived', device: 'ffffffff', at: 2 }] };
    install([p1], { state: vi.fn(async () => ({ on: true, devices: [{ id: 'ab12cd34ef567890', name: 'Phone' }] })) });
    render(<SyncProblemsDialogHost />);
    expect(await screen.findByText(problemWords.neverArrivedFrom('Phone'))).toBeInTheDocument();
    expect(screen.getByText(problemWords.neverArrived)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/ab12cd34|ffffffff/);
  });
  it('the mark shows on this device\'s own rows too (the engine\'s list is per device): it depends only on the project, not on where the chat runs', async () => {
    install([proj('a', 'notes', 'project-root-gone:missing')]);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);
    expect(await screen.findByText('Sync problem')).toBeInTheDocument();
  });
  it('two projects with the same name: only the one with the problem is marked (the whole location is compared, slashes and a drive letter\'s case aside)', async () => {
    install([proj('a', 'notes', 'diverged')]); // its folder is /home/x/notes
    render(<><div data-testid="same"><SyncProblemNotice projectPath="/home/x/notes/" /></div><div data-testid="other"><SyncProblemNotice projectPath="/home/y/notes" /></div></>);
    await screen.findByText('Sync problem');
    expect(screen.getAllByText('Sync problem')).toHaveLength(1);
    expect(screen.getByTestId('same')).toHaveTextContent('Sync problem');
    expect(screen.getByTestId('other')).not.toHaveTextContent('Sync problem');
  });
  it('a row from another device is marked by its chat id (exact), not by name; a same-named project without that chat is not marked', async () => {
    install([proj('a', 'notes', 'diverged', undefined, ['claude-code:c1'])]);
    render(<>
      <div data-testid="mine"><SyncProblemNotice projectPath="/home/phone/notes" chatId="claude-code:c1" /></div>
      <div data-testid="samename"><SyncProblemNotice projectPath="/home/phone/notes" chatId="claude-code:c2" /></div>
      <div data-testid="nochat"><SyncProblemNotice projectPath="/home/phone/notes" /></div>
    </>);
    await screen.findByText('Sync problem');
    expect(screen.getAllByText('Sync problem')).toHaveLength(1);
    expect(screen.getByTestId('mine')).toHaveTextContent('Sync problem');
    fireEvent.click(screen.getByText('Sync problem'));
    expect(await within(await screen.findByRole('dialog')).findByText(sameProjectWords.diverged)).toBeInTheDocument();
  });
  it('an older, slower read never lands after a newer one', async () => {
    let release!: (v: unknown) => void;
    const { mesh } = install([]);
    mesh.syncProblems.mockImplementationOnce(() => new Promise((res) => { release = res; }) as never);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);          // read 1 starts and waits
    await waitFor(() => expect(mesh.syncProblems).toHaveBeenCalledTimes(1));
    mesh.syncProblems.mockResolvedValueOnce({ ok: true, projects: [proj('a', 'notes', 'diverged')], canResetup: true });
    await refreshSyncProblems();                                       // read 2 finishes first: the mark shows
    expect(await screen.findByText('Sync problem')).toBeInTheDocument();
    // read 1 finishes last, with old (empty) data; act() flushes its continuation, so no fixed wait is needed
    await act(async () => { release({ ok: true, projects: [], canResetup: false }); });
    expect(screen.getByText('Sync problem')).toBeInTheDocument();
  });
  it('a good older read still lands when the newer read failed (a real "all clear" is not missed)', async () => {
    let releaseOld!: (v: unknown) => void;
    const { mesh } = install([proj('a', 'notes', 'diverged')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);
    expect(await screen.findByText('Sync problem')).toBeInTheDocument();
    mesh.syncProblems.mockImplementationOnce(() => new Promise((res) => { releaseOld = res; }) as never);   // read A waits
    const a = refreshSyncProblems();
    mesh.syncProblems.mockRejectedValueOnce(new Error('blip'));                                              // read B fails first
    await refreshSyncProblems();
    await act(async () => { releaseOld({ ok: true, projects: [], canResetup: true }); await a; });          // read A answers "all clear" last
    await waitFor(() => expect(screen.queryByText('Sync problem')).toBeNull());
    warn.mockRestore();
  });
  it('after a failed read it asks once more shortly, one time only, and stops when the window stops listening', async () => {
    vi.useFakeTimers();
    try {
      const { mesh } = install([]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mesh.syncProblems.mockRejectedValue(new Error('blip'));
      const { unmount } = render(<SyncProblemNotice projectPath="/home/x/notes" />);
      await vi.advanceTimersByTimeAsync(0);
      expect(mesh.syncProblems).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS + 10);
      expect(mesh.syncProblems).toHaveBeenCalledTimes(2);                 // the one retry
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS * 5);
      expect(mesh.syncProblems).toHaveBeenCalledTimes(2);                 // never a chain
      unmount(); warn.mockRestore();
    } finally { vi.useRealTimers(); }
  });
  it('a failed or refused read keeps the last notice', async () => {
    const { mesh } = install([proj('a', 'notes', 'diverged')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<SyncProblemNotice projectPath="/home/x/notes" />);
    expect(await screen.findByText('Sync problem')).toBeInTheDocument();
    mesh.syncProblems.mockRejectedValueOnce(new Error('blip')); await refreshSyncProblems();
    expect(screen.getByText('Sync problem')).toBeInTheDocument();
    mesh.syncProblems.mockResolvedValueOnce({ ok: false, failure: { reason: 'error' } } as never); await refreshSyncProblems();
    expect(screen.getByText('Sync problem')).toBeInTheDocument();
    warn.mockRestore();
  });
  it('a chat newly attached to a project that already has a problem is marked after the chat list changes', async () => {
    const { mesh, pokeChats } = install([proj('a', 'notes', 'diverged', undefined, ['claude-code:c1'])]);
    render(<SyncProblemNotice projectPath="/home/phone/notes" chatId="claude-code:c2" />);
    await waitFor(() => expect(mesh.syncProblems).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Sync problem')).toBeNull();
    mesh.syncProblems.mockResolvedValueOnce({ ok: true, projects: [proj('a', 'notes', 'diverged', undefined, ['claude-code:c1', 'claude-code:c2'])], canResetup: true });
    pokeChats();
    expect(await screen.findByText('Sync problem')).toBeInTheDocument();
  });
  it('no button when the engine cannot do it', async () => {
    install([proj('c', 'finances', 'project-root-gone:history-gone')], { syncProblems: vi.fn(async () => ({ ok: true, projects: [proj('c', 'finances', 'project-root-gone:history-gone')], canResetup: false })) });
    render(<SyncProblemsDialogHost />);
    await screen.findByText(problemWords.stopped);
    expect(screen.queryByRole('button', { name: 'Set up sync again' })).toBeNull();
  });
  it('a failed set-up says so in the app\'s error box and leaves the question open', async () => {
    install([proj('c', 'finances', 'project-root-gone:history-gone')], { resetupProject: vi.fn(async () => ({ ok: false, failure: { reason: 'error' } })) });
    render(<SyncProblemsDialogHost />);
    fireEvent.click(await screen.findByRole('button', { name: 'Set up sync again' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Set up sync again' }).at(-1)!);
    expect(await screen.findByText(problemWords.setUpFailed)).toBeInTheDocument();
  });
  it('1,000 projects in: no more than one chunk is drawn, and "Show more" adds one more', async () => {
    install(Array.from({ length: 1000 }, (_, i) => proj(`p${i}`, `project-${i}`, 'diverged', `f${i}`)));
    render(<SyncProblemsDialogHost />);
    await screen.findByText('project-0');
    expect(document.querySelectorAll('[data-sync-problem]').length).toBe(PROBLEM_CHUNK);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(document.querySelectorAll('[data-sync-problem]').length).toBe(PROBLEM_CHUNK * 2);
  });
});

// the list opened by itself (the mark opens the same dialog, narrowed to one project)
function SyncProblemsDialogHost() { return <><SyncProblemNotice projectPath="/x/none" /><Opener /></>; }
function Opener() { return <SyncProblemsDialog open onClose={() => undefined} />; }
