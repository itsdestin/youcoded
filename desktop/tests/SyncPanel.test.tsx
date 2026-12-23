// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import SyncSection from '../src/renderer/components/SyncPanel';

// Every section renders the real Backup & sync panel (SyncPanel's default export,
// SyncSection) against a hand-built `window.claude`; each section keeps its own fake
// inside its describe, because the fakes answer differently on purpose.

/** Backup & sync never reports a success the backend did not confirm: a Retry answered
 *  `{ success: false }`, a failed save or first backup, or auto-backup off must not read as done.
 *  Every test drives the real SyncPanel (the wizard is reached by a warning's "Fix it"). */

const DRIVE = { id: 'drive-1', type: 'drive', label: 'My Drive', syncEnabled: true, config: {}, connected: true, lastPushEpoch: null, lastError: null };
const ICLOUD = { id: 'icloud-1', type: 'icloud', label: 'My iCloud', syncEnabled: true, config: {}, connected: false, lastPushEpoch: null, lastError: null };

const RETRY_WARNING = {
  code: 'PUSH_FAILED', level: 'danger', backendId: 'drive-1',
  title: 'Backup failed', body: 'The last upload did not finish.',
  fixAction: { label: 'Try again', kind: 'retry', payload: { backendId: 'drive-1' } },
  dismissible: false, createdEpoch: 0,
};
// iCloud has no sign-in step, so "Fix it" lands on the prerequisite check and then
// straight on the settings step with its Start backup button.
const SETUP_WARNING = {
  code: 'ICLOUD_MISSING', level: 'warn', backendId: 'icloud-1',
  title: 'iCloud needs attention', body: 'Set it up again.',
  fixAction: { label: 'Fix it', kind: 'open-sync-setup', payload: { backendId: 'icloud-1' } },
  dismissible: false, createdEpoch: 0,
};

function stub(sync: Record<string, unknown>, warnings: unknown[]) {
  const status: { backends: any[]; [k: string]: unknown } = {
    backends: [DRIVE, ICLOUD], lastSyncEpoch: null, backupMeta: null, warnings,
    syncInProgress: false, syncingBackendId: null, syncedCategories: [], lastSyncByDevice: {},
  };
  const api = {
    getStatus: vi.fn(async () => status),
    getLog: vi.fn(async () => []),
    force: vi.fn(async () => ({ success: true, output: '', error: '' })),
    pushBackend: vi.fn(async () => ({ success: true, error: '' })),
    // The saved backup joins the list, as the real backend's next status does — the wizard
    // closes onto Backup & sync (small-fixes-3#SF3-5), where the new row is the outcome.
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
    syncSpaces: { status: async () => null, onEvent: () => () => {}, listDevices: async () => [] },
    github: { status: async () => ({ installed: true, authed: true }) },
    session: { browse: async () => [] },
    on: { statusData: () => () => {} },
    off: () => {},
    shell: { openExternal: async () => {} },
  };
  return api;
}

async function openSetup(): Promise<HTMLElement> {
  render(<SyncSection autoOpen />);
  fireEvent.click(await screen.findByRole('button', { name: 'Fix it' }));
  return screen.findByRole('button', { name: 'Start backup' });
}

describe('Backup & sync reports only what the backend confirmed', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('explains handoff limits without promising exclusive offline use or lossless merging', async () => {
    stub({}, []);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'What is this?' }));
    expect(await screen.findByText(/conflicting updates may be kept as separate copies/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing is lost|runs on one device at a time/)).toBeNull();
    expect(screen.getByText(/not in the phone app/)).toBeInTheDocument();
    expect(screen.getByText(/Recent messages may still be syncing/)).toBeInTheDocument();
  });

  it('a warning Retry whose upload failed does not say "Uploaded!"', async () => {
    const api = stub(
      { pushBackend: vi.fn(async () => ({ success: false, error: "Some files didn't upload." })) },
      [RETRY_WARNING],
    );
    render(<SyncSection autoOpen />);
    // The warning's own fix button, labelled by the backend (RETRY_WARNING.fixAction).
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('drive-1'));
    await waitFor(() => expect(screen.getByText("Upload failed: Some files didn't upload.")).toBeInTheDocument());
    expect(screen.queryByText('Uploaded!')).toBeNull();
  });

  // A failed upload is a full error block with Retry (plus Report bug if the cause is unknown), until the
  // next upload.
  async function retryAndFindAlert(pushBackend: ReturnType<typeof vi.fn>, text: RegExp) {
    const api = stub({ pushBackend }, [RETRY_WARNING]);
    render(<SyncSection autoOpen />);
    // The warning's own fix button, labelled by the backend (RETRY_WARNING.fixAction).
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    const alert = await waitFor(() => {
      const hit = screen.getAllByRole('alert').find((a) => text.test(a.textContent ?? ''));
      if (!hit) throw new Error('no alert matching ' + text);
      return hit;
    });
    return { api, alert };
  }

  it('a failed upload is an error block with its reason, Retry and Report bug, and it stays', async () => {
    const { api, alert } = await retryAndFindAlert(
      vi.fn(async () => ({ success: false, error: "Some files didn't upload." })),
      /Upload failed: Some files didn.t upload\./,
    );
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
    // settle (negative assertion): the alert must still be there after its old 2 s auto-clear.
    await new Promise((r) => setTimeout(r, 2300));
    expect(alert).toBeInTheDocument();
    expect(screen.queryByText('Error')).toBeNull();

    // Retry in the block runs the upload again.
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledTimes(2));
  });

  // The app keeps a skipped upload and runs it itself, so it is waiting, not failed.
  it('an upload queued behind another says it is waiting, and stops saying so once it has run', async () => {
    let push!: (data: any) => void;
    const api = stub({ pushBackend: vi.fn(async () => ({ success: false, error: '' })) }, [RETRY_WARNING]);
    (window as any).claude.on.statusData = (cb: (data: any) => void) => { push = cb; return () => {}; };
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Waiting for the other backup to finish')).toBeInTheDocument();
    expect(screen.queryByText(/hasn.t run yet|Upload failed/i)).toBeNull();

    // It ran: the next status read carries the new backup time.
    const done = await api.getStatus();
    api.getStatus.mockResolvedValue({ ...done, backends: [{ ...DRIVE, lastPushEpoch: 1_800_000_000 }, ICLOUD] });
    await act(async () => { push({ lastSyncEpoch: 1_800_000_000 }); });
    await waitFor(() => expect(screen.queryByText('Waiting for the other backup to finish')).toBeNull());
  });

  it('an upload with no answer says it could not confirm, with Retry and Report bug', async () => {
    const { alert } = await retryAndFindAlert(
      vi.fn(async () => { throw new Error('Request sync:push-backend timed out'); }),
      /couldn.t confirm the upload finished/i,
    );
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });

  it('a backup that could not be saved keeps the wizard open and says why', async () => {
    const api = stub({
      addBackend: vi.fn(async () => {
        throw new Error("Error invoking remote method 'sync:add-backend': Error: EACCES: permission denied, open '/home/me/.claude/toolkit-state/config.json'");
      }),
    }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    expect(await screen.findByText(/EACCES: permission denied/)).toBeInTheDocument();
    // The transport wrapper is machinery, not part of the reason.
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
    expect(screen.queryByText("You're all set!")).toBeNull();
    // small-fixes-1: the failure takes Start backup's place, with Try again inside it (it used
    // to be a box with nothing to press, above the button), and Try again saves again.
    expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.addBackend).toHaveBeenCalledTimes(2));
  });

  it('a first backup that failed is reported as failed, for the new destination only', async () => {
    const api = stub({
      pushBackend: vi.fn(async () => ({ success: false, error: "Some files didn't upload." })),
      // A failure in some OTHER destination must not be blamed on the new one.
      force: vi.fn(async () => ({ success: false, output: '', error: "Some backups didn't finish." })),
    }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    // No Done page (small-fixes-3#SF3-5): the wizard closes onto Backup & sync, and the new
    // backup's row carries the failed first upload in the same box a failed Upload now uses.
    expect(await screen.findByText(/Upload failed: Some files didn.t upload/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull();
    expect(api.pushBackend).toHaveBeenCalledWith('icloud-new');
    expect(api.force).not.toHaveBeenCalled();
    expect(screen.queryByText("You're all set!")).toBeNull();
  });

  it('a first backup that was skipped (another backup was running) says it is waiting, not failed (code review F7)', async () => {
    // pushBackend answers { success: false, error: '' } when a push is already in flight
    // or the lock is held — nothing was attempted, so "didn't finish" would be false.
    stub({ pushBackend: vi.fn(async () => ({ success: false, error: '' })) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    expect(await screen.findByText('Waiting for the other backup to finish')).toBeInTheDocument();
    expect(screen.queryByText(/Upload failed/i)).toBeNull();
  });

  it('a first backup whose outcome never came back says it could not confirm', async () => {
    stub({
      pushBackend: vi.fn(async () => { throw new Error('Request sync:push-backend timed out'); }),
    }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    expect(await screen.findByText(/Couldn.t confirm the upload finished/i)).toBeInTheDocument();
    expect(screen.queryByText("You're all set!")).toBeNull();
  });

  it('with auto-backup off, nothing is uploaded and the screen does not say it was', async () => {
    const api = stub({}, [SETUP_WARNING]);
    const start = await openSetup();
    fireEvent.click(screen.getByRole('switch', { name: 'Back up automatically after changes' }));
    fireEvent.click(start);

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull());
    expect(api.addBackend).toHaveBeenCalled();
    expect(api.pushBackend).not.toHaveBeenCalled();
    expect(api.force).not.toHaveBeenCalled();
    expect(screen.queryByText(/Upload failed|Couldn.t confirm|syncing now/i)).toBeNull();
  });

  it('a first backup that finished closes onto Backup & sync with no error, without the deleted 15-minute schedule', async () => {
    const api = stub({}, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('icloud-new'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull());
    expect(screen.queryByText(/Upload failed|Couldn.t confirm/i)).toBeNull();
    expect(screen.queryByText(/15 minutes/)).toBeNull();
  });
});

// The wizard closes at once; the first upload runs in the background and the ROW says so.
describe('the first upload after adding a backup runs in the background', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('closes the wizard as soon as the backup is saved, while the upload is still running, and the row says "Uploading..."', async () => {
    let finish!: (v: { success: boolean; error: string }) => void;
    const upload = new Promise<{ success: boolean; error: string }>((r) => { finish = r; });
    const api = stub({ pushBackend: vi.fn(() => upload) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start backup' })).toBeNull()); // closed, not waiting
    expect(api.pushBackend).toHaveBeenCalledWith('icloud-new');
    const pill = await screen.findByText('Uploading...');
    expect(pill).toBeInTheDocument();
    // A standard status pill (the shared Pill: rounded, tinted, with a dot), a direct child of the row's top line
    // beside the Manage cog, not bare text under the name.
    expect(pill.className).toContain('rounded-full');
    expect(pill.querySelector('span[aria-hidden="true"]')).not.toBeNull();
    expect(pill.parentElement!.className).toContain('items-center');
    expect(pill.parentElement!.querySelector('button')).not.toBeNull();
    finish({ success: true, error: '' });
    expect(await screen.findByText('Uploaded!')).toBeInTheDocument();
  });

  it('a failure after the wizard closed lands in the red box under the row, with Try again', async () => {
    stub({ pushBackend: vi.fn(async () => ({ success: false, error: "Some files didn't upload." })) }, [SETUP_WARNING]);
    fireEvent.click(await openSetup());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Upload failed: Some files didn.t upload/);
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a row whose backup the backend says is copying shows "Uploading..." even in a freshly opened panel, and stops when it ends', async () => {
    const api = stub({}, []);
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
    const api = stub({ startFresh }, [DAMAGED]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    await waitFor(() => expect(startFresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBeGreaterThan(1));
  });
  // The notice's words run full width with its button at the bottom right (Callout's 'below' layout).
  const buttonsAtBottomRight = (name: string) => {
    const row = screen.getByRole('button', { name }).closest('[data-parts-agree]') as HTMLElement;
    expect(row.className).toContain('justify-end');
    expect(row.parentElement!.className).toContain('rounded-lg'); // the notice box itself, not a side-by-side row
    expect(row.previousElementSibling).not.toBeNull(); // after the words
  };
  it('the four settings notices put their button at the bottom right', async () => {
    const mk = (code: string, title: string, extra: object) => ({ code, level: 'warn', title, body: 'b', dismissible: false, createdEpoch: 0, ...extra });
    stub({}, [
      mk('CONFIG_RESTORED', 'Backup settings restored', { dismissible: true }),
      mk('CONFIG_SALVAGED', 'Please check your backups', { dismissible: true, level: 'warn' }),
      DAMAGED,
      mk('CONFIG_WRITE_FAILED', "Backup settings couldn't be saved", { level: 'danger', fixAction: { label: 'Try again', kind: 'recheck-settings' } }),
    ]);
    render(<SyncSection autoOpen />);
    await screen.findByRole('button', { name: 'Start fresh' });
    buttonsAtBottomRight('Start fresh');
    buttonsAtBottomRight('Try again');
    for (const d of screen.getAllByRole('button', { name: 'Dismiss' })) {
      expect(d.closest('[data-parts-agree]')!.parentElement!.className).toContain('rounded-lg');
    }
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2);
  });
  it('another warning keeps its button beside the words', async () => {
    stub({}, [{ code: 'SOMETHING_ELSE', level: 'warn', title: 'Other', body: 'b', dismissible: true, createdEpoch: 0 }]);
    render(<SyncSection autoOpen />);
    const row = (await screen.findByRole('button', { name: 'Dismiss' })).closest('[data-parts-agree]') as HTMLElement;
    expect(row.parentElement!.className).toContain('flex-wrap'); // inside the side-by-side row
  });
  it('the backup tool config warning (CONFIG_MISSING) keeps its button beside the words', async () => {
    // Shares the CONFIG_ prefix with the four settings notices but was never asked to change.
    stub({}, [{ code: 'CONFIG_MISSING', level: 'warn', title: 'Other', body: 'b', dismissible: true, createdEpoch: 0 }]);
    render(<SyncSection autoOpen />);
    const row = (await screen.findByRole('button', { name: 'Dismiss' })).closest('[data-parts-agree]') as HTMLElement;
    expect(row.parentElement!.className).toContain('flex-wrap');
  });
  it('a failed "Start fresh" says so and offers Try again', async () => {
    stub({ startFresh: vi.fn(async () => { throw new Error('EACCES: permission denied'); }) }, [DAMAGED]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    expect(await screen.findByText(/Couldn.t set the damaged file aside/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

// F-I / F-C: what is there when the panel is opened later, and the write-failure notice's Try again.
describe('opening the panel after a background upload failed, and the write-failure notice', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  it('a failure that happened while the panel was closed shows on the backup\'s row and in its red box with Try again', async () => {
    const api = stub({}, [RETRY_WARNING]);
    (await api.getStatus()).backends[0].lastError = 'Backup failed'; // what the backend derives from the recorded warning
    render(<SyncSection autoOpen />);
    expect(await screen.findByText('Backup failed', { selector: 'div.text-3xs' })).toBeInTheDocument();
    const retry = screen.getAllByRole('button', { name: 'Try again' })[0];
    fireEvent.click(retry);
    await waitFor(() => expect(api.pushBackend).toHaveBeenCalledWith('drive-1'));
  });
  it('"Try again" on the settings-write notice reads the status again (which retries the repair)', async () => {
    const api = stub({}, [{ code: 'CONFIG_WRITE_FAILED', level: 'danger', title: "Backup settings couldn't be saved", body: 'x', fixAction: { label: 'Try again', kind: 'recheck-settings' }, dismissible: false, createdEpoch: 0 }]);
    render(<SyncSection autoOpen />);
    const before = api.getStatus.mock.calls.length;
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBeGreaterThan(before));
  });
});

// A partial or wrong-shaped status must never crash the app: SyncSection sits in the always-mounted
// settings drawer, so a throw takes the whole app down. The workbench mock answers unimplemented channels
// with `[]` (truthy), and an older remote host may send a partial status.
describe('Backup & sync — a partial status must not crash the app', () => {
  function spacesStatus() {
    return {
      enabled: true,
      syncHub: 'connected',
      spaces: [{
        id: 'personal', root: '/home/u/YouCoded/Personal', kind: 'personal',
        state: 'active', remote: 'https://github.com/u/personal.git',
        lastSyncAt: Date.now(),
      }],
      recentEvents: [],
    };
  }

  /** `status` is whatever the other side answered — deliberately untyped, because
   *  the whole point is that it may not be a SyncStatus at all. */
  function installClaudeMock(status: unknown) {
    (window as any).claude = {
      sync: {
        getStatus: vi.fn().mockResolvedValue(status),
        getLog: vi.fn().mockResolvedValue([]),
      },
      syncSpaces: {
        status: vi.fn().mockResolvedValue(spacesStatus()),
        onEvent: vi.fn().mockReturnValue(() => {}),
        listDevices: vi.fn().mockResolvedValue([]),
      },
      session: { browse: vi.fn().mockResolvedValue([]) },
      on: { statusData: vi.fn(() => () => {}) },
      off: vi.fn(),
    };
  }

  /** Renders the section with the popup already open — `autoOpen` is the same
   *  path Settings uses to deep-link into it. The popup is a Dialog PORTAL, so
   *  every assertion reads document.body, never the render container. */
  async function renderOpen() {
    render(<SyncSection autoOpen />);
    await waitFor(() => {
      expect(document.body.textContent).toContain('Additional backups');
    }, { timeout: 3000 });
  }

  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('says it is checking, not off, until the answer arrives; a failed read offers Try again', async () => {
    installClaudeMock([]);
    const status = (window as any).claude.syncSpaces.status;
    let fail!: (e: Error) => void;
    status.mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }));
    await renderOpen();
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    expect(screen.queryByText('Backup & sync is off')).toBeNull();
    expect(screen.getAllByRole('switch')[0]).toBeDisabled(); // the main backup card is first
    await act(async () => { fail(new Error('the other computer did not answer')); });
    expect(screen.getByText("Couldn't check whether sync is on.")).toBeInTheDocument();
    expect(screen.queryByText('Backup & sync is off')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('All synced')).toBeInTheDocument();
  });

  it('a device list that cannot be read is not counted as "0 Devices"', async () => {
    installClaudeMock([]);
    (window as any).claude.syncSpaces.listDevices.mockRejectedValue(new Error('timed out'));
    await renderOpen();
    expect(await screen.findByText("Couldn\u2019t load your devices.")).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Devices/ }).textContent).toBe('Devices');
  });

  it('names the files a conflict was saved in', async () => {
    installClaudeMock([]);
    (window as any).claude.session.browse.mockResolvedValue([{ sessionId: 'abc', name: 'Trip plan', lastModified: 1 }]);
    (window as any).claude.syncSpaces.status.mockResolvedValue({
      ...spacesStatus(), recentEvents: [{ type: 'conflict', spaceId: 'personal', at: Date.now(), copies: ['notes (from Laptop, 2026-09-09).md', 'chats/abc (from Laptop, 2026-09-09).jsonl'] }],
    });
    await renderOpen();
    expect(await screen.findByText('notes (from Laptop, 2026-09-09).md')).toBeInTheDocument();
    expect(screen.getByText('Trip plan (from Laptop, 2026-09-09)')).toBeInTheDocument();
  });

  it('explains conflict copies and where to find them without sync jargon', async () => {
    installClaudeMock([]);
    (window as any).claude.syncSpaces.status.mockResolvedValue({
      ...spacesStatus(), recentEvents: [{ type: 'conflict', spaceId: 'personal', copies: ['notes (from Laptop, 2026-09-09).md'], at: Date.now() }],
    });
    await renderOpen();
    // WHY: pin the exact approved notice and the help's additional folder cue in the real popup.
    const explanation = 'Conflicting changes were saved in separate files. Look for “(from …)” in their names.';
    const notice = screen.getByText(explanation);
    expect(notice.textContent).not.toMatch(/local|remote|canonical|resolving device|original filename/i);
    fireEvent.click(screen.getByRole('button', { name: 'What is this?' }));
    await waitFor(() => expect(document.body.textContent).toContain('About Backup & sync'));
    expect(document.body.textContent).toContain(`${explanation} They appear in the same folder as the affected file.`);
  });

  // The workbench catch-all's payload.
  it('survives getStatus() answering [] (the workbench catch-all default)', async () => {
    installClaudeMock([]);
    await renderOpen();
    // Reaching this line is the assertion — before the fix SyncPopup threw
    // during render, so 'Additional backups' never appeared at all.
    expect(document.body.textContent).toContain('Backup & sync');
  });

  // The general case: a well-formed object that is simply missing fields this
  // renderer knows about.
  it('survives a status object with no syncedCategories and no backends', async () => {
    installClaudeMock({
      lastSyncEpoch: null,
      backupMeta: null,
      warnings: [],
      syncInProgress: false,
      syncingBackendId: null,
    });
    await renderOpen();
    // The legacy category strip must be absent, not fatal, with no categories.
    expect(document.body.textContent).not.toContain('Also includes');
  });

  it('shows no category strip on the cards even when the field IS present', async () => {
    installClaudeMock({
      backends: [],
      lastSyncEpoch: null,
      backupMeta: null,
      warnings: [],
      syncInProgress: false,
      syncingBackendId: null,
      syncedCategories: ['memory', 'conversations'],
    });
    await renderOpen();
    // small-fixes-3#SF3-7 ("too much bare text … hidden behind the i popup"): the cards no longer
    // list categories, even when the backend sends them; the (i) explainer says what is copied.
    expect(document.body.textContent).not.toMatch(/Includes|Also includes/);
  });
});

// The Settings row must take warnings from the 10s status:data push, not only its one launch fetch: the
// health check rewrites the warnings file long after that. A push both clears and raises.
describe('Settings row — Backup & sync warnings freshness', () => {
  // Two danger warnings — the pair runHealthCheck leaves behind when a launch
  // finds no network and no legacy backend (OFFLINE + PERSONAL_NOT_CONFIGURED),
  // which is exactly what the reported row was showing.
  const STALE_WARNINGS = [
    {
      code: 'OFFLINE', level: 'danger', title: 'No internet',
      body: "Can't reach the network.", dismissible: true, createdEpoch: 1,
    },
    {
      code: 'PERSONAL_NOT_CONFIGURED', level: 'danger', title: 'No sync configured',
      body: "Your backups aren't set up.", dismissible: false, createdEpoch: 1,
    },
  ];

  function syncStatus(warnings: any[]) {
    return {
      backends: [],
      lastSyncEpoch: null,
      backupMeta: null,
      warnings,
      syncInProgress: false,
      syncingBackendId: null,
      syncedCategories: [],
      lastSyncByDevice: {},
    };
  }

  // A healthy spaces-only install: sync on, Personal provisioned and synced —
  // the state that makes the popup's box read green "All synced".
  function spacesStatus() {
    return {
      enabled: true,
      syncHub: 'connected',
      spaces: [{
        id: 'personal', root: '/home/u/YouCoded/Personal', kind: 'personal',
        state: 'active', remote: 'https://github.com/u/personal.git',
        lastSyncAt: Date.now(),
      }],
      recentEvents: [],
    };
  }

  // Captures the status:data subscriber so a test can push a cycle by hand.
  let pushStatusData: ((data: any) => void) | null = null;

  function installClaudeMock(warnings: any[]) {
    pushStatusData = null;
    (window as any).claude = {
      sync: { getStatus: vi.fn().mockResolvedValue(syncStatus(warnings)) },
      syncSpaces: {
        status: vi.fn().mockResolvedValue(spacesStatus()),
        onEvent: vi.fn().mockReturnValue(() => {}),
      },
      on: {
        statusData: vi.fn((cb: (d: any) => void) => { pushStatusData = cb; return cb; }),
      },
      off: vi.fn(),
    };
  }

  beforeEach(() => { vi.useRealTimers(); });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('shows the launch-time warnings before any push arrives', async () => {
    installClaudeMock(STALE_WARNINGS);
    const { container } = render(<SyncSection />);

    // The mount fetches are deferred 350ms past the settings slide-in.
    await waitFor(() => {
      expect(container.textContent).toContain('Sync failing');
    }, { timeout: 3000 });
    // One, not two: sync is on here, so the stored "No sync configured" is out of date and is not counted.
    expect(container.textContent).toContain('1');
    expect(container.textContent).not.toContain('2');
  });

  it('clears the row when a status:data push reports the warnings are gone', async () => {
    installClaudeMock(STALE_WARNINGS);
    const { container } = render(<SyncSection />);

    await waitFor(() => {
      expect(container.textContent).toContain('Sync failing');
    }, { timeout: 3000 });

    // runHealthCheck has since swept both codes and unlinked the file, so the
    // next 10s push carries an empty array — the row must follow it down.
    await act(async () => {
      pushStatusData!({ syncWarnings: [], lastSyncEpoch: null, syncInProgress: false });
    });

    expect(container.textContent).not.toContain('Sync failing');
    expect(container.textContent).toContain('Last synced');
  });

  it('raises the row when a status:data push reports a NEW danger warning', async () => {
    installClaudeMock([]);
    const { container } = render(<SyncSection />);

    await waitFor(() => {
      expect(container.textContent).toContain('Last synced');
    }, { timeout: 3000 });

    await act(async () => {
      pushStatusData!({ syncWarnings: [STALE_WARNINGS[0]], lastSyncEpoch: null, syncInProgress: false });
    });

    expect(container.textContent).toContain('Sync failing');
  });

  it('keeps the last-known warnings when a push omits the field entirely', async () => {
    // An older host (remote shim to a pre-fix desktop) sends no syncWarnings.
    // Absent must mean "no news", not "all clear" — same convention as the
    // other fields this handler patches.
    installClaudeMock(STALE_WARNINGS);
    const { container } = render(<SyncSection />);

    await waitFor(() => {
      expect(container.textContent).toContain('Sync failing');
    }, { timeout: 3000 });

    await act(async () => {
      pushStatusData!({ lastSyncEpoch: null, syncInProgress: false });
    });

    expect(container.textContent).toContain('Sync failing');
  });
});

// On a computer a GitHub backup copies nothing, so an old one shows as no longer supported, with Remove,
// and the add picker does not offer it.
describe('GitHub backups on a computer', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('an existing one says it is no longer supported and offers Remove, not "Backed up"', async () => {
    const GITHUB = { id: 'github-1', type: 'github', label: 'GitHub', syncEnabled: true, config: { PERSONAL_SYNC_REPO: 'https://github.com/me/x' }, connected: true, lastPushEpoch: 1, lastError: null };
    const api = stub({}, []);
    (api as any).getStatus = vi.fn(async () => ({
      backends: [DRIVE, GITHUB], lastSyncEpoch: null, backupMeta: null, warnings: [],
      syncInProgress: false, syncingBackendId: null, syncedCategories: [], lastSyncByDevice: {},
    }));
    render(<SyncSection autoOpen />);
    expect(await screen.findByText('No longer supported')).toBeInTheDocument();
    expect(screen.getByText(/GitHub backups are no longer supported on computers/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    // The existing Remove confirm — nothing is removed until it is confirmed there.
    expect(await screen.findByText(/This disconnects this backup destination/)).toBeInTheDocument();
  });

  it('the add-a-backup picker does not offer GitHub', async () => {
    stub({}, []);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: /Add a backup/ }));
    expect(await screen.findByRole('button', { name: /Google Drive/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /GitHub Stores your data/ })).toBeNull();
  });
});

// An unreadable sync log must not say "No sync log entries yet.".
describe('Sync log that cannot be read', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('says it could not load, with the reason and Try again, instead of "No sync log entries yet."', async () => {
    const getLog = vi.fn()
      .mockResolvedValueOnce([])                       // the panel's first load succeeds
      .mockRejectedValueOnce(new Error('log file locked'))  // opening the fold fails
      .mockResolvedValue([JSON.stringify({ ts: '2026-11-12T10:00:00Z', level: 'INFO', msg: 'Pushed' })]);
    stub({ getLog }, []);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByText('Sync log'));
    expect(await screen.findByText(/Couldn't load the sync log: .*log file locked/)).toBeInTheDocument();
    expect(screen.queryByText('No sync log entries yet.')).toBeNull();
    // The error box's own Try again (the first one in the log fold) re-asks and shows the lines.
    const again = screen.getAllByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(again[again.length - 1]); });
    await waitFor(() => expect(screen.queryByText(/Couldn't load the sync log/)).toBeNull());
    expect(await screen.findByText('Pushed')).toBeInTheDocument();
  });
});

// A failed action says which one failed.
describe('Backup & sync actions that fail', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  // A new failure scrolls its notice into view once, respecting reduced motion.
  describe('scrolling to a failure', () => {
    const scrollSpy = vi.fn();
    const failingDismiss = () => vi.fn().mockRejectedValueOnce(new Error('locked')).mockResolvedValue(undefined);
    const warn = { ...RETRY_WARNING, dismissible: true, fixAction: undefined };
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
    let restoreBoxes = () => {};
    afterEach(() => { restoreBoxes(); delete (Element.prototype as any).scrollTo; delete (window as any).matchMedia; scrollSpy.mockReset(); });

    it('scrolls the notice into view smoothly on a new failure, and not again on later renders', async () => {
      (Element.prototype as any).scrollTo = scrollSpy;
      restoreBoxes = boxes({ top: 700, bottom: 780 }); // the notice is below the visible part of the popup
      stub({ dismissWarning: failingDismiss() }, [warn]);
      render(<SyncSection autoOpen />);
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
      await screen.findByText("Couldn't dismiss that warning");
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));
      expect(scrollSpy).toHaveBeenCalledWith({ top: expect.any(Number), behavior: 'smooth' });
      // settle: later renders must not scroll again
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });

    it('does not scroll when the notice is already fully visible in the popup', async () => {
      (Element.prototype as any).scrollTo = scrollSpy;
      restoreBoxes = boxes({ top: 150, bottom: 230 });  // inside the popup's visible 100..400
      stub({ dismissWarning: failingDismiss() }, [warn]);
      render(<SyncSection autoOpen />);
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
      await screen.findByText("Couldn't dismiss that warning");
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(scrollSpy).not.toHaveBeenCalled();
    });

    it('jumps instead of animating when the system asks for reduced motion', async () => {
      (Element.prototype as any).scrollTo = scrollSpy;
      restoreBoxes = boxes({ top: 700, bottom: 780 });
      (window as any).matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      stub({ dismissWarning: failingDismiss() }, [warn]);
      render(<SyncSection autoOpen />);
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ top: expect.any(Number), behavior: 'auto' }));
    });
  });

  it('a later successful action replaces an older failure notice', async () => {
    const dismissWarning = vi.fn()
      .mockRejectedValueOnce(new Error('settings file locked'))
      .mockResolvedValue(undefined);
    const base = { ...RETRY_WARNING, dismissible: true, fixAction: undefined };
    stub({ dismissWarning }, [{ ...base, code: 'A', title: 'First warning' }, { ...base, code: 'B', title: 'Second warning' }]);
    render(<SyncSection autoOpen />);
    const dismiss = await screen.findAllByRole('button', { name: 'Dismiss' });
    fireEvent.click(dismiss[0]);
    expect(await screen.findByText("Couldn't dismiss that warning")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    await waitFor(() => expect(screen.queryByText("Couldn't dismiss that warning")).toBeNull());
  });

  it('a warning that could not be dismissed says so, with the reason and Try again, and Try again re-runs it', async () => {
    const dismissWarning = vi.fn()
      .mockRejectedValueOnce(new Error('settings file locked'))
      .mockResolvedValue(undefined);
    stub({ dismissWarning }, [{ ...RETRY_WARNING, dismissible: true, fixAction: undefined }]);
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    const notice = await screen.findByText("Couldn't dismiss that warning");
    expect(notice).toBeInTheDocument();
    const again = screen.getAllByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(again[again.length - 1]); });
    await waitFor(() => expect(dismissWarning).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Couldn't dismiss that warning")).toBeNull());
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
