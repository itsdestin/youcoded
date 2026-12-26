// @vitest-environment jsdom
// Settings -> Backup & sync: the real SyncPanel (default export SyncSection) against a hand-built window.claude.
// Never reports a success the backend did not confirm; a partial or odd status never takes the app down.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import SyncSection from '../src/renderer/components/SyncPanel';

const DRIVE = { id: 'drive-1', type: 'drive', label: 'My Drive', syncEnabled: true, config: {}, connected: true, lastPushEpoch: null, lastError: null };
const ICLOUD = { id: 'icloud-1', type: 'icloud', label: 'My iCloud', syncEnabled: true, config: {}, connected: false, lastPushEpoch: null, lastError: null };
const GITHUB = { id: 'github-1', type: 'github', label: 'GitHub', syncEnabled: true, config: { PERSONAL_SYNC_REPO: 'https://github.com/me/x' }, connected: true, lastPushEpoch: 1, lastError: null };

const RETRY_WARNING = {
  code: 'PUSH_FAILED', level: 'danger', backendId: 'drive-1', title: 'Backup failed', body: 'The last upload did not finish.',
  fixAction: { label: 'Try again', kind: 'retry', payload: { backendId: 'drive-1' } }, dismissible: false, createdEpoch: 0,
};
// iCloud has no sign-in step, so "Fix it" lands on the prerequisite check, then straight to Start backup.
const SETUP_WARNING = {
  code: 'ICLOUD_MISSING', level: 'warn', backendId: 'icloud-1', title: 'iCloud needs attention', body: 'Set it up again.',
  fixAction: { label: 'Fix it', kind: 'open-sync-setup', payload: { backendId: 'icloud-1' } }, dismissible: false, createdEpoch: 0,
};
const DISMISSABLE = { ...RETRY_WARNING, dismissible: true, fixAction: undefined };

const statusOf = (warnings: unknown[], backends: any[] = [DRIVE, ICLOUD]) => ({
  backends, lastSyncEpoch: null, backupMeta: null, warnings, syncInProgress: false, syncingBackendId: null, syncedCategories: [], lastSyncByDevice: {},
});
const spacesStatus = (recentEvents: unknown[] = []) => ({
  enabled: true, syncHub: 'connected', recentEvents,
  spaces: [{ id: 'personal', root: '/home/u/YouCoded/Personal', kind: 'personal', state: 'active', remote: 'https://github.com/u/personal.git', lastSyncAt: Date.now() }],
});

/** `getStatus` answers whatever `status` is (deliberately untyped: it may not be a SyncStatus at all). `push` is the status:data subscriber. */
function stub(sync: Record<string, unknown>, warnings: unknown[] = [], extra: { status?: unknown; spaces?: unknown } = {}) {
  const status: any = extra.status ?? statusOf(warnings);
  const bus: { push: ((d: any) => void) | null } = { push: null };
  const api = {
    getStatus: vi.fn(async () => status),
    getLog: vi.fn(async () => []),
    force: vi.fn(async () => ({ success: true, output: '', error: '' })),
    pushBackend: vi.fn(async () => ({ success: true, error: '' })),
    // The saved backup joins the list, as the real backend's next status does (the wizard closes onto Backup & sync).
    addBackend: vi.fn(async (instance: any) => {
      const added = { ...instance, id: 'icloud-new', connected: true, lastPushEpoch: null, lastError: null };
      status.backends.push(added);
      return added;
    }),
    dismissWarning: vi.fn(async () => {}),
    setup: { checkPrereqs: vi.fn(async () => ({ icloudPath: '/Users/me/iCloud Drive' })) },
    ...sync,
  };
  (window as any).claude = {
    sync: api,
    syncSpaces: { status: async () => extra.spaces ?? spacesStatus(), onEvent: () => () => {}, listDevices: async () => [] },
    github: { status: async () => ({ installed: true, authed: true }) },
    session: { browse: async () => [] },
    on: { statusData: (cb: (d: any) => void) => { bus.push = cb; return cb; } },
    off: () => {},
    shell: { openExternal: async () => {} },
  };
  return { api, bus };
}

const fix = async () => fireEvent.click(await screen.findByRole('button', { name: 'Fix it' }));
async function openSetup() {
  render(<SyncSection autoOpen />);
  await fix();
  return screen.findByRole('button', { name: 'Start backup' });
}
const alertMatching = (text: RegExp) => waitFor(() => {
  const hit = screen.getAllByRole('alert').find((a) => text.test(a.textContent ?? ''));
  if (!hit) throw new Error('no alert matching ' + text);
  return hit;
});

afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).claude; });

// What each backend answer must say, and whether it offers Report bug (only when the cause is not known).
// WHY two answers: a failure and a lost reply are different facts. A skipped upload is waiting, not failed (below).
const OUTCOMES = [
  { name: 'failed', push: async () => ({ success: false, error: "Some files didn't upload." }), say: /Upload failed.*files didn.t upload/, report: true },
  { name: 'no answer', push: async () => { throw new Error('Request sync:push-backend timed out'); }, say: /confirm the upload finished/i, report: true },
] as const;

describe('Backup & sync reports only what the backend confirmed', () => {
  it.each(OUTCOMES)('a warning Retry whose upload $name is an error block that stays, says so, and Try again re-runs it', async (o) => {
    // WHY a fake clock that also ticks (shouldAdvanceTime): the failed case must outlast the old 2 s auto-clear, which a fake
    // clock steps past instantly instead of a real 2.3 s sleep; testing-library's own waits keep working.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = stub({ pushBackend: vi.fn(o.push) }, [RETRY_WARNING]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('drive-1'));
    const alert = await alertMatching(o.say);
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(!!within(alert).queryByRole('button', { name: 'Report bug' })).toBe(o.report);
    // The old "Uploaded!" read as success after a failure; and a bare "Error" is no help.
    expect(screen.queryByText('Uploaded!')).toBeNull();
    expect(screen.queryByText('Error')).toBeNull();
    if (o.name === 'failed') {
      // settle (negative assertion): the alert must still be there after its old 2 s auto-clear.
      await vi.advanceTimersByTimeAsync(2300);
      expect(alert).toBeInTheDocument();
    }
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledTimes(2));
  });

  it('a backup that could not be saved keeps the wizard open and says why, with Try again that saves again', async () => {
    const { api } = stub({
      addBackend: vi.fn(async () => { throw new Error("Error invoking remote method 'sync:add-backend': Error: EACCES: permission denied, open '/x/config.json'"); }),
    }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    expect(await screen.findByText(/EACCES: permission denied/)).toBeInTheDocument();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();   // transport machinery is not the reason
    expect(screen.queryByText("You're all set!")).toBeNull();
    // The failure takes Start backup's place with Try again inside it.
    expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.addBackend).toHaveBeenCalledTimes(2));
  });

  it.each(OUTCOMES)('a first backup that $name is reported as that, for the new destination only', async (o) => {
    const { api } = stub({
      pushBackend: vi.fn(o.push),
      // A failure in some OTHER destination must not be blamed on the new one.
      force: vi.fn(async () => ({ success: false, output: '', error: "Some backups didn't finish." })),
    }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    const box = await alertMatching(o.say);
    expect(!!within(box).queryByRole('button', { name: 'Report bug' })).toBe(o.report);
    // The other two outcomes' wording must not appear (they tell different facts apart).
    for (const other of OUTCOMES.filter((x) => x !== o)) expect(screen.queryByText(other.say)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull();
    expect(api.pushBackend).toHaveBeenCalledWith('icloud-new');
    expect(api.force).not.toHaveBeenCalled();
    expect(screen.queryByText("You're all set!")).toBeNull();
  });

  it('a first backup that finished, or one with auto-backup off, closes with no error and no invented schedule', async () => {
    const { api } = stub({}, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('icloud-new'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull());
    expect(screen.queryByText(/Upload failed|Couldn.t confirm|15 minutes/)).toBeNull();
    cleanup();

    // Auto-backup off: nothing is uploaded and the screen does not say it was.
    const off = stub({}, [SETUP_WARNING]);
    const start = await openSetup();
    fireEvent.click(screen.getByRole('switch', { name: 'Back up automatically after changes' }));
    fireEvent.click(start);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull());
    expect(off.api.addBackend).toHaveBeenCalled();
    expect(off.api.pushBackend).not.toHaveBeenCalled();
    expect(off.api.force).not.toHaveBeenCalled();
    expect(screen.queryByText(/Upload failed|Couldn.t confirm|syncing now/i)).toBeNull();
  });

  // The app keeps a skipped upload and runs it itself, so it is waiting, not failed.
  it('an upload queued behind another says it is waiting, and stops saying so once it has run', async () => {
    let push!: (data: any) => void;
    const { api } = stub({ pushBackend: vi.fn(async () => ({ success: false, error: '' })) }, [RETRY_WARNING]);
    (window as any).claude.on.statusData = (cb: (data: any) => void) => { push = cb; return () => {}; };
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Waiting')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    // It ran: the next status read carries the new backup time.
    const done = await api.getStatus();
    api.getStatus.mockResolvedValue({ ...done, backends: [{ ...DRIVE, lastPushEpoch: 1_800_000_000 }, ICLOUD] });
    await act(async () => { push({ lastSyncEpoch: 1_800_000_000 }); });
    await waitFor(() => expect(screen.queryByText('Waiting')).toBeNull());
  });

  it('a first backup skipped because another was running says it is waiting, not failed', async () => {
    stub({ pushBackend: vi.fn(async () => ({ success: false, error: '' })) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    expect(await screen.findByText('Waiting')).toBeInTheDocument();
    expect(screen.queryByText(/Upload failed/i)).toBeNull();
  });

  it('the help does not promise exclusive offline use or lossless merging', async () => {
    stub({});
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'What is this?' }));
    await screen.findByRole('dialog');   // positive signal first, then the negative
    expect(screen.queryByText(/nothing is lost|one device/)).toBeNull();
  });
});

describe('Backup & sync with odd or partial data', () => {
  const opened = async () => {
    render(<SyncSection autoOpen />);
    await waitFor(() => expect(document.body.textContent).toContain('Additional backups'), { timeout: 3000 });
  };

  it.each([
    ['an array (the workbench catch-all default)', []],
    ['an object with no backends and no syncedCategories', { lastSyncEpoch: null, backupMeta: null, warnings: [], syncInProgress: false, syncingBackendId: null }],
  ])('survives getStatus() answering %s: the panel still draws instead of taking the app down', async (_n, status) => {
    stub({}, [], { status });
    await opened();
    expect(document.body.textContent).toContain('Backup & sync');
  });

  it('says it is checking, not off, until the answer arrives; a failed read offers Try again', async () => {
    stub({});
    let fail!: (e: Error) => void;
    (window as any).claude.syncSpaces.status = vi.fn(async (): Promise<unknown> => spacesStatus())
      .mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }));
    await opened();
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    expect(screen.queryByText('Backup & sync is off')).toBeNull();
    expect(screen.getAllByRole('switch')[0]).toBeDisabled(); // the main backup card is first
    await act(async () => { fail(new Error('the other computer did not answer')); });
    expect(screen.getByText(/check whether sync/)).toBeInTheDocument();
    expect(screen.queryByText('Backup & sync is off')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('All synced')).toBeInTheDocument();
  });

  it('a device list that cannot be read is not counted as "0 Devices"', async () => {
    stub({});
    (window as any).claude.syncSpaces.listDevices = async () => { throw new Error('timed out'); };
    await opened();
    expect(await screen.findByText("Couldn\u2019t load your devices.")).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Devices/ }).textContent).toBe('Devices');
  });

  it('names the files a conflict was saved in', async () => {
    stub({}, [], { spaces: spacesStatus([{ type: 'conflict', spaceId: 'personal', at: Date.now(), copies: ['notes (from Laptop, 2026-09-09).md', 'chats/abc (from Laptop, 2026-09-09).jsonl'] }]) });
    (window as any).claude.session.browse = async () => [{ sessionId: 'abc', name: 'Trip plan', lastModified: 1 }];
    await opened();
    expect(await screen.findByText('notes (from Laptop, 2026-09-09).md')).toBeInTheDocument();
    expect(screen.getByText('Trip plan (from Laptop, 2026-09-09)')).toBeInTheDocument();
  });

  it('a conflict event names the separate copies without sync jargon', async () => {
    stub({}, [], { status: [], spaces: spacesStatus([{ type: 'conflict', spaceId: 'personal', copies: ['notes (from Laptop, 2026-09-09).md'], at: Date.now() }]) });
    await opened();
    // The "(from …)" filename cue is the fact the user needs to find the copies.
    for (const el of screen.getAllByText(/\(from/)) expect(el.textContent).not.toMatch(/local|remote|canonical|resolving device|original filename/i);
  });

  it('GitHub: an existing backup says it is unsupported and offers Remove behind a confirm; the picker does not offer it', async () => {
    stub({}, [], { status: statusOf([], [DRIVE, GITHUB]) });
    render(<SyncSection autoOpen />);
    expect(await screen.findByText('No longer supported')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    // Nothing is removed until the existing confirm is answered.
    expect(await screen.findByText(/disconnects this backup destination/)).toBeInTheDocument();
    cleanup();
    stub({});
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: /Add a backup/ }));
    expect(await screen.findByRole('button', { name: /Google Drive/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /GitHub Stores your data/ })).toBeNull();
  });

  it('a sync log that cannot be read says so with the reason and Try again, not "no entries"', async () => {
    const getLog = vi.fn()
      .mockResolvedValueOnce([])                                // the panel's first load succeeds
      .mockRejectedValueOnce(new Error('log file locked'))      // opening the fold fails
      .mockResolvedValue([JSON.stringify({ ts: '2026-11-12T10:00:00Z', level: 'INFO', msg: 'Pushed' })]);
    stub({ getLog });
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByText('Sync log'));
    expect(await screen.findByText(/log file locked/)).toBeInTheDocument(); // the reason the read gave
    expect(screen.queryByText(/No sync log entries/)).toBeNull();
    const again = screen.getAllByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(again[again.length - 1]); });
    await waitFor(() => expect(screen.queryByText(/load the sync log/)).toBeNull());
    expect(await screen.findByText('Pushed')).toBeInTheDocument();
  });
});

describe('the Settings row follows the live warnings', () => {
  // The pair a launch with no network leaves behind; the row mounts with the app and fetches once, long before the health check ends.
  const STALE = [
    { code: 'OFFLINE', level: 'danger', title: 'No internet', body: "Can't reach the network.", dismissible: true, createdEpoch: 1 },
    { code: 'PERSONAL_NOT_CONFIGURED', level: 'danger', title: 'No sync configured', body: "Your backups aren't set up.", dismissible: false, createdEpoch: 1 },
  ];
  const rowText = (c: HTMLElement) => c.textContent ?? '';
  const mount = async (warnings: unknown[], expected: string) => {
    const { bus } = stub({}, warnings, { status: statusOf(warnings, []) });
    const { container } = render(<SyncSection />);
    await waitFor(() => expect(rowText(container)).toContain(expected), { timeout: 3000 });
    return { bus, container };
  };

  it('shows launch-time warnings, then a status push can clear them, raise a new one, or (field absent) change nothing', async () => {
    const { bus, container } = await mount(STALE, 'Sync failing');
    // One, not two: sync is on, so the stored "No sync configured" is out of date.
    expect(rowText(container)).toContain('1');
    expect(rowText(container)).not.toContain('2');
    // An older host sends no warnings field at all: absent means "no news", not "all clear".
    await act(async () => { bus.push!({ lastSyncEpoch: null, syncInProgress: false }); });
    expect(rowText(container)).toContain('Sync failing');
    // The health check has since swept both, so the next push carries an empty array.
    await act(async () => { bus.push!({ syncWarnings: [], lastSyncEpoch: null, syncInProgress: false }); });
    expect(rowText(container)).not.toContain('Sync failing');
    expect(rowText(container)).toContain('Last synced');
    // …and a fresh danger warning raises it again.
    await act(async () => { bus.push!({ syncWarnings: [STALE[0]], lastSyncEpoch: null, syncInProgress: false }); });
    expect(rowText(container)).toContain('Sync failing');
  });

  it('starts calm when there are no warnings, until a push raises one', async () => {
    const { bus, container } = await mount([], 'Last synced');
    await act(async () => { bus.push!({ syncWarnings: [STALE[0]], lastSyncEpoch: null, syncInProgress: false }); });
    expect(rowText(container)).toContain('Sync failing');
  });
});

// The wizard closes at once; the first upload runs in the background and the ROW says so.
describe('the first upload after adding a backup runs in the background', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('closes the wizard as soon as the backup is saved, while the upload is still running, and the row says "Uploading..."', async () => {
    let finish!: (v: { success: boolean; error: string }) => void;
    const upload = new Promise<{ success: boolean; error: string }>((r) => { finish = r; });
    const { api } = stub({ pushBackend: vi.fn(() => upload) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull()); // closed, not waiting
    expect(api.pushBackend).toHaveBeenCalledWith('icloud-new');
    expect(await screen.findByText('Uploading...')).toBeInTheDocument();
    finish({ success: true, error: '' });
    expect(await screen.findByText('Uploaded!')).toBeInTheDocument();
  });

  it('a failure after the wizard closed lands in the red box under the row, with Try again', async () => {
    stub({ pushBackend: vi.fn(async () => ({ success: false, error: "Some files didn't upload." })) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/files didn.t upload/);
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a row whose backup the backend says is copying shows "Uploading..." even in a freshly opened panel, and stops when it ends', async () => {
    const { api } = stub({}, []);
    const drive = (await api.getStatus()).backends[0];
    drive.syncing = true; // the backend's own state, as after closing and reopening the panel
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      render(<SyncSection autoOpen />);
      expect(await screen.findByText('Uploading...')).toBeInTheDocument();
      drive.syncing = false; drive.lastPushEpoch = Math.floor(Date.now() / 1000);
      await vi.advanceTimersByTimeAsync(3100);
      await waitFor(() => expect(screen.queryByText('Uploading...')).toBeNull());
    } finally { vi.useRealTimers(); }
  });

  it('shows nothing about uploading when no backup is copying', async () => {
    stub({}, []);
    render(<SyncSection autoOpen />);
    await screen.findByText('My Drive');
    expect(screen.queryByText('Uploading...')).toBeNull();
  });
});

// B-2: the notices about the saved backup settings.
describe('the saved-settings notices', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  const DAMAGED = {
    code: 'CONFIG_DAMAGED', level: 'danger', title: "Backup settings couldn't be read", body: 'Nothing was changed.',
    fixAction: { label: 'Start fresh', kind: 'start-fresh' }, dismissible: false, createdEpoch: 0,
  };
  it('"Start fresh" asks the backend to set the damaged file aside and then refreshes', async () => {
    const startFresh = vi.fn(async () => true);
    const { api } = stub({ startFresh }, [DAMAGED]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    await waitFor(() => expect(startFresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBeGreaterThan(1));
  });
  it('each of the four settings notices offers its action', async () => {
    const mk = (code: string, title: string, extra: object) => ({ code, level: 'warn', title, body: 'b', dismissible: false, createdEpoch: 0, ...extra });
    stub({}, [
      mk('CONFIG_RESTORED', 'Backup settings restored', { dismissible: true }),
      mk('CONFIG_SALVAGED', 'Please check your backups', { dismissible: true }),
      DAMAGED,
      mk('CONFIG_WRITE_FAILED', "Backup settings couldn't be saved", { level: 'danger', fixAction: { label: 'Try again', kind: 'recheck-settings' } }),
    ]);
    render(<SyncSection autoOpen />);
    expect(await screen.findByRole('button', { name: 'Start fresh' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2);
  });
  it('a failed "Start fresh" says so and offers Try again', async () => {
    stub({ startFresh: vi.fn(async () => { throw new Error('EACCES: permission denied'); }) }, [DAMAGED]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    expect(await screen.findByText(/damaged file aside/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

// F-I / F-C: what is there when the panel is opened later, and the write-failure notice's Try again.
describe('opening the panel after a background upload failed, and the write-failure notice', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  it('a failure that happened while the panel was closed shows on the backup\'s row and in its red box with Try again', async () => {
    const { api } = stub({}, [RETRY_WARNING]);
    (await api.getStatus()).backends[0].lastError = 'Backup failed'; // what the backend derives from the recorded warning
    render(<SyncSection autoOpen />);
    expect(await screen.findByText('Backup failed', { selector: 'div.text-3xs' })).toBeInTheDocument();
    const retry = screen.getAllByRole('button', { name: 'Try again' })[0];
    fireEvent.click(retry);
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('drive-1'));
  });
  it('"Try again" on the settings-write notice reads the status again (which retries the repair)', async () => {
    const { api } = stub({}, [{ code: 'CONFIG_WRITE_FAILED', level: 'danger', title: "Backup settings couldn't be saved", body: 'x', fixAction: { label: 'Try again', kind: 'recheck-settings' }, dismissible: false, createdEpoch: 0 }]);
    render(<SyncSection autoOpen />);
    const before = api.getStatus.mock.calls.length;
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBeGreaterThan(before));
  });
});

describe('Set up sync on the "No sync configured" card', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('turns the main sync on, not the optional second copy', async () => {
    stub({}, [{
      code: 'PERSONAL_NOT_CONFIGURED', level: 'danger', title: 'No sync configured', body: 'Nothing is backing up your data yet.',
      fixAction: { label: 'Set up sync', kind: 'open-sync-setup' }, dismissible: false, createdEpoch: 0,
    }]);
    const enable = vi.fn(async () => ({ enabled: true, spaces: [], recentEvents: [] }));
    (window as any).claude.syncSpaces = {
      status: async () => ({ enabled: false, spaces: [], recentEvents: [] }), onEvent: () => () => {}, listDevices: async () => [], enable,
    };
    render(<SyncSection autoOpen />);
    await screen.findByText('Backup & sync is off');
    fireEvent.click(screen.getByRole('button', { name: 'Set up sync' }));
    await waitFor(() => expect(enable).toHaveBeenCalledWith(true));
    expect(screen.queryByText('Add a backup')).toBeNull();
    // The stored warning lags the switch; it must not stay on screen saying sync is not set up.
    await waitFor(() => expect(screen.queryByText('No sync configured')).toBeNull());
  });
});

describe('actions that fail', () => {
  const failingDismiss = () => vi.fn().mockRejectedValueOnce(new Error('settings file locked')).mockResolvedValue(undefined);
  const NOTICE = /dismiss that warning/;

  it('a warning that could not be dismissed says so, a later success replaces the notice, and Try again re-runs the failed one', async () => {
    // Calls in order: A fails, A succeeds (a different button press), B fails, B's Try again succeeds.
    const dismissWarning = vi.fn()
      .mockRejectedValueOnce(new Error('settings file locked')).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('settings file locked')).mockResolvedValue(undefined);
    stub({ dismissWarning }, [{ ...DISMISSABLE, code: 'A', title: 'First warning' }, { ...DISMISSABLE, code: 'B', title: 'Second warning' }]);
    render(<SyncSection autoOpen />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Dismiss' }))[0]);
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());

    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    const again = screen.getAllByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(again[again.length - 1]); });
    await waitFor(() => expect(dismissWarning).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
  });

  describe('scrolling to a failure', () => {
    const scrollSpy = vi.fn();
    // jsdom lays nothing out, so the popup's scroller and the notice get boxes by hand.
    const boxes = (notice: { top: number; bottom: number }) => {
      const real = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function (this: Element) {
        const b = this.classList?.contains('dialog-scroll') ? { top: 100, bottom: 400 }
          : this.classList?.contains('scroll-mt-2') ? notice : { top: 0, bottom: 0 };
        return { ...b, left: 0, right: 0, width: 0, height: b.bottom - b.top, x: 0, y: b.top, toJSON() {} } as DOMRect;
      };
      return () => { Element.prototype.getBoundingClientRect = real; };
    };
    let restore = () => {};
    afterEach(() => { restore(); delete (Element.prototype as any).scrollTo; delete (window as any).matchMedia; scrollSpy.mockReset(); });
    const failDismiss = async (notice: { top: number; bottom: number }, reduce = false) => {
      (Element.prototype as any).scrollTo = scrollSpy;
      restore = boxes(notice);
      if (reduce) (window as any).matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      stub({ dismissWarning: failingDismiss() }, [DISMISSABLE]);
      render(<SyncSection autoOpen />);
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
      await screen.findByText(NOTICE);
    };

    it('scrolls a hidden notice into view once, smoothly or instantly under reduced motion, and not when already visible', async () => {
      await failDismiss({ top: 700, bottom: 780 });   // below the visible 100..400
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));
      expect(scrollSpy).toHaveBeenCalledWith({ top: expect.any(Number), behavior: 'smooth' });
      // settle (negative assertion): later renders must not scroll again.
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      cleanup(); restore(); scrollSpy.mockReset();

      await failDismiss({ top: 700, bottom: 780 }, true);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ top: expect.any(Number), behavior: 'auto' }));
      cleanup(); restore(); scrollSpy.mockReset(); delete (window as any).matchMedia;

      await failDismiss({ top: 150, bottom: 230 });   // already inside the visible part
      // settle (negative assertion): nothing to scroll to.
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(scrollSpy).not.toHaveBeenCalled();
    });
  });
});
