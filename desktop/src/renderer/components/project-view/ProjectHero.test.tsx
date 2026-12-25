// @vitest-environment jsdom
// The hero's management actions collapse into a cog menu; only "New conversation" stays visible. These
// keep every action reachable. The path/repo links show at every width and are covered separately.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { ProjectHero } from './ProjectHero';
import { resetSyncProblems } from '../../state/sync-problems';
import { getByHint, queryByHint } from '../../../../tests/helpers/hint-queries';

// The card asks the screen's capabilities whether it can open a folder in the file manager.
vi.mock('../../platform', () => ({ getPlatform: () => 'electron', getCapabilities: () => ({ openInOs: true }) }));

// The collapse is narrow-ONLY, so every test has to state which width it's
// describing. jsdom has no matchMedia at all, so useNarrowViewport would throw
// on the optional-call fallback path without this.
function setViewport(narrow: boolean) {
  (window as any).matchMedia = (query: string) => ({
    matches: narrow,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

const baseProject = { path: '/home/d/proj', name: 'proj' } as any;
const baseStats = {
  files: 2, conversations: 3, contextFiles: 4, activeLabel: 'today',
};

function renderHero(over: Record<string, any> = {}) {
  const props = {
    project: baseProject,
    displayName: null,
    stats: baseStats,
    repo: null,
    onOpenSwitcher: vi.fn(),
    onNewConversation: vi.fn(),
    sync: null,
    onTurnOnSync: vi.fn(),
    onSyncNow: vi.fn(),
    onRenamed: vi.fn(),
    canRemove: true,
    onRemove: vi.fn(),
    ...over,
  };
  return { props, ...render(<ProjectHero {...(props as any)} />) };
}

const openCog = () => fireEvent.click(screen.getByLabelText('Project settings'));
const menuLabels = () =>
  within(screen.getByRole('menu')).getAllByRole('menuitem').map(b => b.textContent ?? '');

beforeEach(() => {
  cleanup();
  setViewport(true); // narrow by default; the desktop block opts out
  (window as any).claude = {
    shell: { openPath: vi.fn(), openExternal: vi.fn() },
    // The description commit picks between these two channels, so BOTH must be stubbed or the routing test
    // cannot tell a wrong branch from a missing mock.
    folders: {
      rename: vi.fn().mockResolvedValue(undefined),
      setDescription: vi.fn().mockResolvedValue(true),
    },
    syncSpaces: { setProjectDescription: vi.fn().mockResolvedValue(undefined) },
  };
});

// The description commit picks its storage channel by whether the project syncs, and a wrong branch
// fails silently: the folders channel returns false for a synced project and the typed text is lost.
describe('ProjectHero description', () => {
  beforeEach(() => setViewport(false));

  const syncedProps = {
    canRemove: false,
    // syncedFolderName is recovered from the `project:` space id — that prefix
    // is what marks a project as synced, so the routing hinges on it.
    sync: { dot: { color: 'green' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: false },
  };

  const editDescription = (text: string) => {
    const field = screen.getByLabelText('Project description') as HTMLInputElement;
    fireEvent.change(field, { target: { value: text } });
    fireEvent.keyDown(field, { key: 'Enter' });
  };

  it('renders the description on the card', () => {
    renderHero({ description: 'notes about this project' });
    expect(screen.getByText(/notes about this project/)).toBeTruthy();
    // The "add" affordance must be gone once there IS one, or the card offers
    // two entry points for the same field.
    expect(screen.queryByText('Add a description')).toBeNull();
  });

  it('offers the add affordance when there is no description', () => {
    renderHero({ description: null });
    expect(screen.getByText('Add a description')).toBeTruthy();
  });

  it('opens the editor from the add affordance', () => {
    renderHero({ description: null });
    expect(screen.queryByLabelText('Project description')).toBeNull();
    fireEvent.click(screen.getByText('Add a description'));
    expect(screen.getByLabelText('Project description')).toBeTruthy();
  });

  // THE routing branch, synced side. Must go to the registry channel keyed by
  // the FOLDER NAME (the immutable sync identity), never the local path.
  it('routes a synced project through syncSpaces.setProjectDescription', async () => {
    renderHero({ ...syncedProps, description: null });
    fireEvent.click(screen.getByText('Add a description'));
    editDescription('synced words');
    const c = (window as any).claude;
    expect(c.syncSpaces.setProjectDescription).toHaveBeenCalledWith('proj', 'synced words');
    expect(c.folders.setDescription).not.toHaveBeenCalled();
  });

  // THE routing branch, local side. Must go to the saved-folders channel keyed
  // by PATH — there is no registry record to write for an unsynced folder.
  it('routes a plain local folder through folders.setDescription', async () => {
    renderHero({ description: null }); // sync: null → not a synced project
    fireEvent.click(screen.getByText('Add a description'));
    editDescription('local words');
    const c = (window as any).claude;
    expect(c.folders.setDescription).toHaveBeenCalledWith('/home/d/proj', 'local words');
    expect(c.syncSpaces.setProjectDescription).not.toHaveBeenCalled();
  });

  // An unchanged value must write nothing — the setters skip no-op writes to
  // avoid watcher churn, and the UI shouldn't undo that by always calling.
  it('writes nothing when the text is unchanged', () => {
    renderHero({ ...syncedProps, description: 'same' });
    fireEvent.click(getByHint(document.body, 'Edit description'));
    editDescription('same');
    expect((window as any).claude.syncSpaces.setProjectDescription).not.toHaveBeenCalled();
  });
});

// The collapse is a narrow-viewport accommodation, NOT a redesign. Desktop has
// the room for every action and must keep them one click away.
describe('ProjectHero on desktop', () => {
  beforeEach(() => setViewport(false));

  it('shows the management actions inline, with no cog', () => {
    renderHero();
    expect(screen.queryByLabelText('Project settings')).toBeNull();
    expect(screen.getByText('Rename')).toBeTruthy();
    expect(screen.getByText('Remove from YouCoded')).toBeTruthy();
    expect(screen.getByText('New conversation')).toBeTruthy();
  });

  it('keeps the sync action inline on the card', () => {
    renderHero({
      canRemove: false,
      sync: { dot: { color: 'green' }, spaceId: 'project:x', lastSynced: null, errorMessage: null, stopped: false },
    });
    // The sync action is reachable from the card itself (pill, then popover), never only from the cog.
    const pill = screen.getByLabelText('Sync status: Synced');
    expect(pill).toBeTruthy();
    fireEvent.click(pill);
    expect(screen.getByText('Sync now')).toBeTruthy();
  });

  // The state whose action had no home in the refresh-icon shape. Pinned so a
  // later trim can't strand "Turn on sync" behind the narrow cog again.
  it('offers Turn on sync for an unsynced project, without saying "Only on this device" twice', () => {
    renderHero({
      canRemove: false,
      sync: { dot: { color: 'gray' }, spaceId: null, lastSynced: null, errorMessage: null, stopped: false },
    });
    fireEvent.click(screen.getByLabelText('Sync status: Only on this device'));
    expect(screen.getByText('Turn on sync')).toBeTruthy();
    expect(screen.getAllByText(/Only on this device/)).toHaveLength(1);
  });

  // Stop syncing asks in a confirm window rather than acting at once: stopping is permanent.
  it('opens the stop-syncing confirm from the sync popover', () => {
    renderHero({
      canRemove: false,
      sync: { dot: { color: 'green' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: false },
    });
    // Not on the actions row any more — the popover is the only entry point.
    expect(screen.queryByText('Stop syncing')).toBeNull();
    fireEvent.click(screen.getByLabelText('Sync status: Synced'));
    fireEvent.click(screen.getByText('Stop syncing'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('Cancel')).toBeTruthy();
  });

  it("shows the computer's own reason when stopping is refused", async () => {
    const said: string[] = []; const hear = (e: Event) => said.push((e as CustomEvent).detail.message);
    window.addEventListener('youcoded:notice', hear);
    (window as any).claude.syncSpaces = { ...(window as any).claude.syncSpaces, stopProject: async () => ({ ok: false, error: 'Not now. Try again.' }) };
    renderHero({
      canRemove: false, syncedFolderName: 'proj',
      sync: { dot: { color: 'green' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: false },
    } as any);
    fireEvent.click(screen.getByLabelText('Sync status: Synced'));
    fireEvent.click(screen.getByText('Stop syncing'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Stop syncing/ }));
    await vi.waitFor(() => expect(said).toEqual(['Not now. Try again.']));
    window.removeEventListener('youcoded:notice', hear);
  });

  it('a folder outside YouCoded Projects has the same Stop syncing box, named to device sync', async () => {
    const stopProject = vi.fn(async () => ({ ok: true }));
    (window as any).claude.syncSpaces = { stopProject };
    renderHero({ canRemove: false, sync: { dot: { color: 'green' }, spaceId: 'mesh:/home/d/proj', lastSynced: null, errorMessage: null, stopped: false } });
    fireEvent.click(screen.getByLabelText('Sync status: Synced'));
    fireEvent.click(screen.getByText('Stop syncing'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Stop syncing/ }));
    await vi.waitFor(() => expect(stopProject).toHaveBeenCalledWith('mesh:/home/d/proj'));
  });

  // Copies stay on the other devices, so it never claims "Only on this device".
  it('once stopped it reads Not synced, offers Turn on sync, and never Stop syncing', () => {
    const { props } = renderHero({
      canRemove: false,
      sync: { dot: { color: 'gray' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: true },
    });
    fireEvent.click(screen.getByLabelText('Sync status: Not synced'));
    expect(screen.queryByText('Stop syncing')).toBeNull();
    expect(screen.getByText('Sync stopped. Each device keeps its copy.')).toBeTruthy();
    fireEvent.click(screen.getByText('Turn on sync'));
    expect(props.onTurnOnSync).toHaveBeenCalled();
  });

  // The red state must surface the ENGINE's message, never a hardcoded guess
  // (error-message-standards.md).
  it('surfaces the real sync error message in the popover', () => {
    renderHero({
      canRemove: false,
      sync: {
        dot: { color: 'red' }, spaceId: 'project:x', lastSynced: null,
        errorMessage: 'remote contains work you do not have locally', stopped: false,
      },
    });
    fireEvent.click(screen.getByLabelText('Sync status: Sync problem'));
    expect(screen.getByText(/remote contains work you do not have locally/)).toBeTruthy();
  });
});

describe('ProjectHero sync box, when sync cannot act', () => {
  const failing = { dot: { color: 'red' }, spaceId: 'project:x', lastSynced: null, errorMessage: null, stopped: false };
  const openPill = () => fireEvent.click(screen.getByLabelText(/^Sync status:/));

  it('offers only Try again first, and reporting once that has failed too', () => {
    const onSyncNow = vi.fn();
    renderHero({ canRemove: false, sync: failing, onSyncNow });
    openPill();
    expect(screen.queryByText('Report bug')).toBeNull();
    fireEvent.click(screen.getByText('Try again'));
    expect(onSyncNow).toHaveBeenCalledWith('project:x');
    openPill();
    expect(screen.getByText('Report bug')).toBeTruthy();
    expect(screen.getByText(/Diagnose/)).toBeTruthy();
  });

  it('with sync off in Settings, opens Settings and offers no Stop syncing', () => {
    const asked = vi.fn();
    window.addEventListener('youcoded:open-sync', asked);
    renderHero({ canRemove: false, sync: { dot: { color: 'gray' }, spaceId: 'project:x', lastSynced: null, errorMessage: null, stopped: false } });
    openPill();
    expect(screen.queryByText('Stop syncing')).toBeNull();
    fireEvent.click(screen.getByText('Open Settings'));
    expect(asked).toHaveBeenCalled();
    window.removeEventListener('youcoded:open-sync', asked);
  });
});

describe('ProjectHero action collapse (narrow)', () => {
  it('keeps New conversation on the card and nothing else', () => {
    renderHero();
    expect(screen.getByText('New conversation')).toBeTruthy();
    // The old always-visible management buttons are gone from the card body.
    expect(screen.queryByText('Rename')).toBeNull();
    expect(screen.queryByText('Remove from YouCoded')).toBeNull();
  });

  it('collapses rename and remove into the cog menu', () => {
    renderHero();
    openCog();
    const labels = menuLabels();
    expect(labels).toContain('Rename');
    expect(labels).toContain('Remove from YouCoded');
  });

  // The path/repo row covers these at every width, so the cog does not repeat them.
  it('does not duplicate the path/repo links in the cog menu', () => {
    renderHero({ repo: { webUrl: 'https://github.com/a/b', owner: 'a', name: 'b' } });
    openCog();
    const labels = menuLabels();
    expect(labels.some(l => /File Explorer/.test(l))).toBe(false);
    expect(labels.some(l => /GitHub|repository/.test(l))).toBe(false);
  });

  // Each sync state's one action lives in the pill popover, not the cog, and survives the narrow collapse.
  // The cog label and popover label differ for the red state, so both are asserted.
  it.each([
    ['green', 'sp', 'Sync now', 'Sync now'],
    ['red', 'sp', 'Try syncing again', 'Try again'],
    ['gray', null, 'Turn on sync for this project', 'Turn on sync'],
  ])('does not offer the %s-state sync action from the cog, but the pill popover does', (color, spaceId, cogLabel, popoverLabel) => {
    renderHero({
      canRemove: false,
      sync: { dot: { color }, spaceId, lastSynced: null, errorMessage: null, stopped: false },
    });
    openCog();
    expect(menuLabels()).not.toContain(cogLabel);
    // fireEvent bypasses visual hit-testing, so the still-open cog portal
    // doesn't block this click — no need to close it first.
    fireEvent.click(screen.getByLabelText(/^Sync status:/));
    expect(screen.getByText(popoverLabel)).toBeTruthy();
  });

  // The pill popover is the only entry point; checked at narrow width.
  it('routes the sync action to onSyncNow with the space id, via the pill popover', () => {
    const onSyncNow = vi.fn();
    renderHero({
      onSyncNow, canRemove: false,
      sync: { dot: { color: 'green' }, spaceId: 'project:x', lastSynced: null, errorMessage: null, stopped: false },
    });
    fireEvent.click(screen.getByLabelText('Sync status: Synced'));
    fireEvent.click(screen.getByText('Sync now'));
    expect(onSyncNow).toHaveBeenCalledWith('project:x');
  });

  it('swaps the name heading for a field when renaming', () => {
    renderHero();
    expect(screen.queryByLabelText('Project nickname')).toBeNull();
    openCog();
    fireEvent.click(screen.getByText('Rename'));
    expect(screen.getByLabelText('Project nickname')).toBeTruthy();
  });

  // The cog is management-only; Rename proves it still works.
  it('leaves sync actions to the pill popover, not the cog', () => {
    renderHero({
      canRemove: false,
      sync: { dot: { color: 'green' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: false },
    });
    openCog();
    expect(screen.queryByText('Stop syncing')).toBeNull();
    expect(screen.queryByText('Sync now')).toBeNull();
    expect(screen.getByText('Rename')).toBeTruthy();
  });

  it('closes the menu after choosing an item', () => {
    renderHero();
    openCog();
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByText('Rename'));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

// The path/repo links are not gated by useNarrowViewport, so both widths are covered.
describe.each([
  ['desktop', false],
  ['narrow', true],
])('ProjectHero path/repo links (%s)', (_label, narrow) => {
  beforeEach(() => setViewport(narrow));

  it('opens the file explorer when the path is clicked', () => {
    renderHero();
    fireEvent.click(getByHint(document.body, 'Open in File Explorer'));
    expect((window as any).claude.shell.openPath).toHaveBeenCalledWith('/home/d/proj');
  });

  it('renders no repo link when the project has no web URL', () => {
    renderHero();
    expect(queryByHint(document.body, /on GitHub$/)).toBeNull();
  });

  it('opens the repo on GitHub when the repo slug is clicked', () => {
    renderHero({ repo: { webUrl: 'https://github.com/a/b', owner: 'a', name: 'b' } });
    fireEvent.click(getByHint(document.body, 'Open a/b on GitHub'));
    expect((window as any).claude.shell.openExternal).toHaveBeenCalledWith('https://github.com/a/b');
  });
});

// Card #134 (error inventory Projects row 8): a failed read is "—", never "0 conversations" beside the notice.
describe('ProjectHero counts that could not be read', () => {
  beforeEach(() => { cleanup(); setViewport(false); });
  it('shows a dash, not a zero, for conversations and context files when their read failed', () => {
    renderHero({ stats: { ...baseStats, conversations: null, contextFiles: null, activeLabel: '—' } });
    const line = screen.getByText('conversations');
    expect(line.textContent).toBe('— conversations');
    expect(screen.getByText('context files').textContent).toBe('— context files');
    expect(screen.queryByText('0')).toBeNull();
  });
  it('still shows real zeros when a read succeeded and found nothing', () => {
    renderHero({ stats: { ...baseStats, conversations: 0, contextFiles: 0 } });
    expect(screen.getByText('conversations').textContent).toBe('0 conversations');
  });
});

// A refused description save says so in the toast.
describe('ProjectHero when a save is refused', () => {
  beforeEach(() => setViewport(false));
  const toasts = () => { const got: string[] = []; const on = (e: Event) => got.push((e as CustomEvent).detail.message); window.addEventListener('youcoded:notice', on); return { got, off: () => window.removeEventListener('youcoded:notice', on) }; };
  const commit = (text: string) => {
    fireEvent.click(screen.getByText('Add a description'));
    const field = screen.getByLabelText('Project description') as HTMLInputElement;
    fireEvent.change(field, { target: { value: text } });
    fireEvent.keyDown(field, { key: 'Enter' });
  };
  it('says "Couldn\'t save the description." when the folder save answers false, and still refreshes the card', async () => {
    const t = toasts(); vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude.folders.setDescription = vi.fn().mockResolvedValue(false);
    const { props } = renderHero({ description: '' });
    commit('hello');
    await vi.waitFor(() => expect(t.got).toEqual(["Couldn't save the description."]));
    expect(props.onRenamed).toHaveBeenCalled();
    t.off();
  });
  it('says nothing when the save worked, or when a synced save rejects after writing locally', async () => {
    const t = toasts(); vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { props } = renderHero({ description: '' });
    commit('hello');
    await vi.waitFor(() => expect(props.onRenamed).toHaveBeenCalledTimes(1));
    cleanup();
    (window as any).claude.syncSpaces.setProjectDescription = vi.fn().mockRejectedValue(new Error('push failed'));
    const synced = renderHero({ description: '', sync: { dot: { color: 'green' }, spaceId: 'project:proj', lastSynced: null, errorMessage: null, stopped: false }, canRemove: false });
    commit('again');
    await vi.waitFor(() => expect(synced.props.onRenamed).toHaveBeenCalledTimes(1));
    expect(t.got).toEqual([]);
    t.off();
  });
});

// A project with no chats has no Resume row, so its "Sync problem" mark is shown here too.
describe('ProjectHero sync problem mark', () => {
  it('marks a project whose sync needs a person, and opens the list; no mark otherwise', async () => {
    resetSyncProblems();
    (window as any).claude.mesh = { syncProblems: async () => ({ ok: true, canResetup: false, projects: [{ project: 'p', name: 'proj', folder: '/home/d/proj', items: [{ reason: 'not-started', at: 1 }], chatIds: [] }] }) };
    const first = renderHero({ project: { path: '/home/d/other', name: 'other' } });
    await act(async () => {});
    expect(screen.queryByText('Sync problem')).toBeNull();
    first.unmount();
    renderHero();
    fireEvent.click(await screen.findByText('Sync problem'));
    expect(screen.getByText("This project's sync needs a look.")).toBeTruthy();
    resetSyncProblems();
  });
});
