// @vitest-environment jsdom
// The update popup opened from the version pill: what it shows, what pressing Update does, and what a person
// sees when a step fails. Real component, fake `window.claude` (the app's own bridge to the main process).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import UpdatePanel from '../src/renderer/components/UpdatePanel';
import { resetAutoInstallStoreForTests } from '../src/renderer/components/BetaChannelToggle';
import { clearQuitRefused, previewQuitRefused } from '../src/renderer/components/office/office-store';
import { setConnectionMode } from '../src/renderer/platform';

const claude = () => (window as any).claude;
const CACHED_FILE = { filePath: '/tmp/YouCoded-setup.exe', version: '1.3.0' };
const COMMAND = 'sudo pacman -U /home/u/.config/youcoded/update-cache/youcoded-1.3.0.pacman';
const AVAILABLE = { current: '1.1.1', latest: '1.1.2', update_available: true, download_url: 'https://example.com/YouCoded-1.1.2-setup.exe' };
const UP_TO_DATE = { current: '1.1.2', latest: '1.1.2', update_available: false, download_url: null };
const NOTES = {
  markdown: '# Changelog\n\nAll notable changes are here.\n\n## [Unreleased]\n\n## [1.1.3]',
  entries: [
    { version: '1.1.3', date: '2026-04-25', body: '**Claude Code CLI baseline:** v2.1.328 (desktop review).\n\nNotes for 1.1.3' },
    { version: '1.1.2', date: '2026-04-21', body: 'Notes for 1.1.2' },
    { version: '1.1.1', date: '2026-04-18', body: 'Notes for 1.1.1' },
  ],
  fromCache: false,
};

/** The window.claude update/shell surface the popup's effects need; `update` overrides individual members. */
function installApi(update: Record<string, unknown> = {}, changelog: unknown = NOTES) {
  resetAutoInstallStoreForTests();
  (window as any).claude = {
    update: {
      changelog: vi.fn().mockResolvedValue(changelog),
      onProgress: vi.fn().mockReturnValue(() => {}),
      onInstallProgress: vi.fn().mockReturnValue(() => {}),
      getCachedDownload: vi.fn().mockResolvedValue(null),
      download: vi.fn().mockResolvedValue({ jobId: 'test-job', filePath: '/tmp/YouCoded-setup.exe', bytesTotal: 0 }),
      cancel: vi.fn().mockResolvedValue({ success: true }),
      launch: vi.fn().mockResolvedValue({ success: true, quitPending: true }),
      restartToUpdate: vi.fn().mockResolvedValue({ restarting: false }),
      getAutoInstall: vi.fn().mockResolvedValue({ supported: true, enabled: true }),
      setAutoInstall: vi.fn(),
      ...update,
    },
    shell: { openExternal: vi.fn().mockResolvedValue(undefined), openChangelog: vi.fn().mockResolvedValue(undefined) },
    engine: { runInTerminal: vi.fn().mockResolvedValue(undefined) },
  };
}
beforeEach(() => installApi());
afterEach(() => { cleanup(); delete (window as any).claude; });

type Status = Record<string, unknown>;
/** Renders the popup and returns helpers to close and reopen it on the same instance (state must survive). */
function mount(status: Status = AVAILABLE, open = true) {
  const props = { onClose: vi.fn(), updateStatus: status as never };
  const view = render(<UpdatePanel open={open} {...props} />);
  return { ...props, view, setOpen: (o: boolean) => view.rerender(<UpdatePanel open={o} {...props} />) };
}
const button = (name: RegExp | string) => screen.findByRole('button', { name });
const updateNow = () => button(/update now/i);
const launchInstaller = () => button(/launch installer/i);
/** Opens onto a finished download, the one way the interactive installer ("Launch installer") is reached. */
const openOnCachedFile = (status: Status = AVAILABLE) => { claude().update.getCachedDownload.mockResolvedValue(CACHED_FILE); return mount(status); };
/** Presses Launch installer with `launch` answering `result`. */
async function launchWith(result: unknown, status: Status = AVAILABLE) {
  claude().update.launch = vi.fn().mockResolvedValue(result);
  const m = openOnCachedFile(status);
  fireEvent.click(await launchInstaller());
  return m;
}
const wrapped = (code: string, detail: string) => new Error(`Error invoking remote method 'update:download': UpdateInstallError: ${code}: ${detail}`);

describe('the notes the popup shows', () => {
  it('an update shows only the versions newer than the person, without the release team baseline line', async () => {
    mount({ ...AVAILABLE, current: '1.1.2', latest: '1.1.3' });
    await screen.findByText('Notes for 1.1.3');
    expect(screen.queryByText('Notes for 1.1.2')).not.toBeInTheDocument();
    expect(screen.queryByText('Notes for 1.1.1')).not.toBeInTheDocument();
    expect(screen.queryByText(/Claude Code CLI baseline/)).not.toBeInTheDocument();
    expect(claude().update.changelog).toHaveBeenCalledWith({ forceRefresh: true });
  });

  it('up to date shows every version without the file title, intro or [Unreleased], offers no Update button, and uses the cache', async () => {
    mount(UP_TO_DATE);
    await screen.findByText('Notes for 1.1.1');
    expect(screen.getByText('Notes for 1.1.3')).toBeInTheDocument();
    for (const junk of [/Unreleased/, /All notable changes/, /Claude Code CLI baseline/]) expect(screen.queryByText(junk)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /update now/i })).not.toBeInTheDocument();
    expect(claude().update.changelog).toHaveBeenCalledWith({ forceRefresh: false });
  });

  it('follows the changelog order, not version maths, so a renumbered history never shows older notes as new', async () => {
    claude().update.changelog.mockResolvedValue({ markdown: '# C', fromCache: false, entries: [
      { version: '1.1.2', body: 'current' }, { version: '1.1.1', body: 'pre-current 1.1.1' },
      { version: '1.0.0', body: 'renumbered to 1.0.0' }, { version: '2.4.0', body: 'pre-reset 2.4.0' } ] });
    mount({ current: '1.1.1', latest: '1.1.2', update_available: true, download_url: 'http://x' });
    await screen.findByText(/^current$/);
    for (const old of [/pre-reset/, /pre-current/, /renumbered/]) expect(screen.queryByText(old)).not.toBeInTheDocument();
  });

  it.each([
    ['the changelog lags the release (the person is already at its top)', { ...AVAILABLE, current: '1.1.3', latest: '1.1.4' }],
    ['the running version is not in the changelog at all', { ...AVAILABLE, current: '0.0.1', latest: '1.1.4' }],
  ])('shows the newest notes rather than an empty popup when %s', async (_why, status) => {
    mount(status);
    await screen.findByText('Notes for 1.1.3');
    expect(screen.queryByText('Notes for 1.1.1')).not.toBeInTheDocument();
  });

  it('a changelog that cannot load shows an Open on GitHub button and keeps Update now; nothing is fetched while closed; Escape closes', async () => {
    claude().update.changelog.mockResolvedValue({ markdown: null, entries: [], fromCache: false, error: true });
    const m = mount();
    fireEvent.click(await button(/open on github/i));
    expect(claude().shell.openChangelog).toHaveBeenCalled();
    expect(await updateNow()).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(m.onClose).toHaveBeenCalled();
    cleanup(); claude().update.changelog.mockClear();
    mount(UP_TO_DATE, false);
    expect(claude().update.changelog).not.toHaveBeenCalled();
  });
});

describe('pressing Update now', () => {
  it('is one press: it downloads, then goes straight into Restart to update with no second Launch press', async () => {
    mount();
    fireEvent.click(await updateNow());
    expect(claude().update.download).toHaveBeenCalled();
    await waitFor(() => expect(claude().update.restartToUpdate).toHaveBeenCalledTimes(1));
    expect(claude().update.launch).not.toHaveBeenCalled();
  });

  it('closing mid-download cancels nothing and keeps showing progress; finishing while closed restarts nothing and lands ready', async () => {
    let finish!: (r: unknown) => void;
    claude().update.download.mockReturnValue(new Promise((r) => { finish = r; }));
    const m = mount();
    fireEvent.click(await updateNow());
    await button(/downloading/i);
    m.setOpen(false);
    expect(claude().update.cancel).not.toHaveBeenCalled();
    m.setOpen(true);
    await button(/downloading/i); // not reset to "Update now"
    m.setOpen(false);
    await act(async () => { finish({ jobId: 'j', filePath: '/tmp/x.exe', bytesTotal: 1 }); });
    expect(claude().update.restartToUpdate).not.toHaveBeenCalled(); // nothing quits behind the person's back
    m.setOpen(true);
    await launchInstaller();
  });

  it('reopening while a job runs shows its percentage without starting a second job; a job that dies while closed shows the normal error', async () => {
    const handlers: Array<(ev: unknown) => void> = [];
    claude().update.onProgress.mockImplementation((h: (ev: unknown) => void) => { handlers.push(h); return () => {}; });
    claude().update.getCachedDownload.mockResolvedValue({ downloading: { percent: 45, jobId: 'job-9' } });
    const m = mount();
    await button(/downloading.*45%/i);
    expect(claude().update.download).not.toHaveBeenCalled();
    m.setOpen(false);
    await act(async () => { handlers.forEach((h) => h({ jobId: 'job-9', bytesReceived: 0, bytesTotal: 0, percent: -1, failed: true, error: 'network-failed' })); });
    m.setOpen(true);
    await button('Try again');
    expect(screen.queryByRole('button', { name: /downloading/i })).not.toBeInTheDocument();
  });

  it('a computer that needs a password does not run on into it, and a copy owned by another package gets a notice and no Update button', async () => {
    mount({ ...AVAILABLE, needs_password: true });
    fireEvent.click(await updateNow());
    await waitFor(() => expect(claude().update.download).toHaveBeenCalled());
    await button(/launch installer|restart to update/i);
    expect(claude().update.restartToUpdate).not.toHaveBeenCalled();

    cleanup(); claude().update.download.mockClear();
    mount({ ...AVAILABLE, managed_by_other_package: true });
    expect(await screen.findByRole('status')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /update now/i })).not.toBeInTheDocument();
    expect(claude().update.download).not.toHaveBeenCalled();
  });

  it('only promises "installs by itself" when the switch is on AND a quit will really install', async () => {
    const READY = { ...AVAILABLE, downloaded: true };
    const subtitle = async (sw: unknown, extra: Status) => {
      cleanup(); installApi({ getAutoInstall: vi.fn().mockResolvedValue(sw) });
      mount({ ...READY, ...extra });
      await screen.findByRole('button', { name: /restart to update/i });
      await waitFor(() => expect(claude().update.getAutoInstall).toHaveBeenCalled());
      return (await screen.findByText(/^Downloaded/)).textContent;
    };
    const promise = await subtitle({ supported: true, enabled: true }, { installs_on_quit: true });
    for (const [sw, extra] of [[{ supported: true, enabled: true }, { installs_on_quit: false }], [{ supported: true, enabled: true }, {}],
      [{ supported: true, enabled: false }, { installs_on_quit: true }], [{ supported: false }, { installs_on_quit: true }]] as const) {
      expect(await subtitle(sw, extra)).not.toBe(promise);
    }
    expect(await subtitle({ supported: true, enabled: true }, { installs_on_quit: true, needs_password: true })).not.toBe(promise);
  });
});

describe('when a step fails', () => {
  it('a download failure says the download failed and offers Try again; one a retry cannot fix offers only the browser', async () => {
    installApi({ restartToUpdate: undefined, download: vi.fn().mockRejectedValue(wrapped('network-failed', 'getaddrinfo ENOTFOUND github.com')) });
    mount();
    fireEvent.click(await updateNow());
    expect(await screen.findByText(/didn.t download/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByText(/installer didn't start/i)).toBeNull();

    cleanup(); installApi({ restartToUpdate: undefined, download: vi.fn().mockRejectedValue(wrapped('busy', 'another download is already active')) });
    mount();
    fireEvent.click(await updateNow());
    expect(await screen.findByText(/didn.t download/i)).toBeInTheDocument(); // never called a launch failure
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: /open in browser instead/i })).toBeInTheDocument();
  });

  it('a launch that failed is called a launch failure, with no command block on platforms that never send one', async () => {
    await launchWith({ success: false, error: 'spawn-failed' });
    expect(await screen.findByText(/installer didn.t start/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /run in terminal/i })).toBeNull();
  });

  it('a verification failure blocks the update and offers no browser fallback, because that would open the very file that failed', async () => {
    await launchWith({ success: false, error: 'signature-invalid' });
    const blocked = await button(/update blocked/i);
    expect(blocked).toBeDisabled();
    expect(screen.getByText(/couldn't be verified/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open in browser instead/i })).not.toBeInTheDocument();
    cleanup();

    await launchWith({ success: false, error: 'verify-failed' });
    expect(await screen.findByText(/download was damaged/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /open in browser instead/i })).not.toBeInTheDocument();
  });

  it('a Linux package with no password box shows the command and can run it in the terminal', async () => {
    await launchWith({ success: true, quitPending: false, fallback: 'manual', command: COMMAND, filePath: '/tmp/x.pacman' });
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /run in terminal/i }));
    await waitFor(() => expect(claude().engine.runInTerminal).toHaveBeenCalledWith(COMMAND));
  });

  it('a closed password box can be retried and still shows the command; a refusing package manager shows its output under Details', async () => {
    await launchWith({ success: false, error: 'install-cancelled', command: COMMAND });
    expect(await button(/try again/i)).toBeEnabled();
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
    cleanup();

    await launchWith({ success: false, error: 'install-failed', command: COMMAND, output: 'error: failed to lock database' });
    expect(await screen.findByText(/package manager/i)).toBeInTheDocument();
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('error: failed to lock database')).toBeInTheDocument();
  });

  it.each([
    ['a refusal because another install is running', { success: false, error: 'busy' }],
    ['an install timeout', { success: false, error: 'install-timeout', command: COMMAND, output: 'Running hooks' }],
  ])('%s offers no second install of any kind', async (_why, result) => {
    await launchWith(result);
    await screen.findByText(/already running|confirm the installation result/i);
    expect(screen.queryByRole('button', { name: /try again|run in terminal|open in browser/i })).not.toBeInTheDocument();
  });

  it('a launch that never answers is an unknown outcome with the real error and report buttons, never a stuck button', async () => {
    claude().update.launch = vi.fn().mockRejectedValue(new Error('connection closed'));
    openOnCachedFile();
    fireEvent.click(await launchInstaller());
    expect(await screen.findByText(/confirm the installation result/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /diagnose/i })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('connection closed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again|open in browser/i })).not.toBeInTheDocument();
  });

  it('a Restart that fails for no installer reason shows the general error with the real text; one with its own sentence keeps it', async () => {
    const READY = { ...AVAILABLE, downloaded: true };
    installApi({ restartToUpdate: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'update:restart-to-update': Error: spawn-failed: the update could not be prepared for installing")) });
    mount(READY);
    fireEvent.click(await button(/restart to update/i));
    await screen.findByRole('button', { name: 'Report bug' });
    expect(screen.queryByText(/installer didn't start|update didn't download/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /diagnose/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText(/could not be prepared for installing/)).toBeInTheDocument();
    cleanup();

    installApi({ restartToUpdate: vi.fn().mockRejectedValue(new Error('install-cancelled: authentication cancelled')) });
    mount(READY);
    fireEvent.click(await button(/restart to update/i));
    expect(await screen.findByText(/password prompt was closed/i)).toBeInTheDocument();
  });
});

describe('a Restart that does not go through', () => {
  const READY = { ...AVAILABLE, downloaded: true };
  const restartWith = async (restartToUpdate: ReturnType<typeof vi.fn>) => {
    installApi({ restartToUpdate });
    mount(READY);
    fireEvent.click(await button(/restart to update/i));
  };

  it('gives the button back when unsaved files hold the restart', async () => {
    await restartWith(vi.fn().mockResolvedValue({ restarting: true }));
    expect(await button(/restarting youcoded/i)).toBeDisabled();
    act(() => previewQuitRefused()); // main's "unsaved changes" push
    expect(await button(/restart to update/i)).toBeEnabled();
    act(() => clearQuitRefused());
  });

  // No cause asserted on screen: the release's file can also answer with an error while the internet is fine.
  it('an unchecked release says so with no bug report, and Try again restarts', async () => {
    const restartToUpdate = vi.fn().mockRejectedValue(new Error("Error invoking remote method 'update:restart-to-update': Error: unconfirmed: could not confirm this release is still current"));
    await restartWith(restartToUpdate);
    expect(await screen.findByText(/check the update/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Report bug' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /open in browser instead/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(restartToUpdate).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['appimage-not-writable', /folder it can.t change/i],
    ['dmg-corrupt', /couldn.t open the installer/i],
    ['file-missing', /no longer on this computer/i],
    ['unsupported-platform', /can.t install updates itself/i],
  ])('%s gets its own explanation, not the general one', async (code, said) => {
    await restartWith(vi.fn().mockRejectedValue(new Error(`${code}: detail`)));
    expect(await screen.findByText(said)).toBeInTheDocument();
  });
});

describe('from a browser or paired phone', () => {
  beforeEach(() => setConnectionMode('remote'));
  afterEach(() => setConnectionMode('local'));

  it('says where to update, offers no button that cannot work, and asks the computer for nothing', async () => {
    mount();
    expect(await screen.findByText(/on the computer itself/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /update now|restart to update/i })).toBeNull();
    expect(claude().update.changelog).not.toHaveBeenCalled();
    expect(claude().update.getCachedDownload).not.toHaveBeenCalled();
  });

  it('up to date, it sends you to the notes on GitHub', async () => {
    mount(UP_TO_DATE);
    fireEvent.click(await button(/open on github/i));
    expect(claude().shell.openChangelog).toHaveBeenCalled();
    expect(claude().update.changelog).not.toHaveBeenCalled();
  });
});

// Offline, the saved notes are from before the update that is waiting.
describe('an update whose notes could not be fetched', () => {
  const STALE = { markdown: '## [1.1.1]', entries: [{ version: '1.1.1', date: '2026-04-18', body: 'Notes for 1.1.1' }], fromCache: true };

  it("does not present the installed version's notes as the update's, and Try again fetches again", async () => {
    claude().update.changelog.mockResolvedValueOnce(STALE);
    mount();
    expect(await screen.findByText(/load the release notes/i)).toBeInTheDocument();
    expect(screen.queryByText('Notes for 1.1.1')).toBeNull();
    expect(screen.getByRole('button', { name: /open on github/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Notes for 1.1.2')).toBeInTheDocument();
  });

  it('still shows saved notes that do cover the update', async () => {
    claude().update.changelog.mockResolvedValue({ ...NOTES, fromCache: true });
    mount();
    expect(await screen.findByText('Notes for 1.1.2')).toBeInTheDocument();
  });
});

describe('an install in progress', () => {
  /** Opens onto a finished download and presses Launch; `launch` stays unanswered until `finish` is called. */
  async function launching() {
    let finish!: (r: unknown) => void;
    claude().update.launch = vi.fn(() => new Promise((r) => { finish = r; }));
    const m = openOnCachedFile();
    fireEvent.click(await launchInstaller());
    await waitFor(() => expect(claude().update.onInstallProgress).toHaveBeenCalled());
    const progress = claude().update.onInstallProgress.mock.calls[0][0] as (e: unknown) => void;
    return { ...m, progress, finish: (r: unknown) => act(async () => finish(r)) };
  }
  const busyLabel = () => screen.getAllByRole('button').find((b) => (b as HTMLButtonElement).disabled && /\S/.test(b.textContent ?? ''))!.textContent;

  it('the one button names each real step, ignores another job’s output, and shows only the latest output line', async () => {
    const m = await launching();
    const labels = [busyLabel()];
    act(() => m.progress({ jobId: 'other', phase: 'installing', output: 'Unrelated output' }));
    expect(screen.queryByText('Unrelated output')).not.toBeInTheDocument();
    act(() => m.progress({ jobId: 'cached', phase: 'authorizing', output: '' })); labels.push(busyLabel());
    act(() => m.progress({ jobId: 'cached', phase: 'installing', output: 'upgrading youcoded…' }));
    expect(busyLabel()).toContain('upgrading youcoded…');
    act(() => m.progress({ jobId: 'cached', phase: 'installing', output: 'upgrading youcoded…\nRunning post-install hooks…\n' }));
    expect(busyLabel()).toContain('Running post-install hooks…');
    expect(busyLabel()).not.toContain('upgrading youcoded…');
    expect(screen.queryByText('Details')).not.toBeInTheDocument(); // no log under the button
    act(() => m.progress({ jobId: 'cached', phase: 'restarting', output: '' })); labels.push(busyLabel());
    await m.finish({ success: true, quitPending: true });
    expect(busyLabel()).toBe(labels[2]); // the answer arriving does not fall back to the generic hand-off wording
    expect(new Set(labels).size).toBe(3); // preparing, waiting for approval and restarting each read differently
  });

  it('closing and reopening keeps it (no second install offered), including progress that arrived while hidden', async () => {
    const m = await launching();
    m.setOpen(false);
    act(() => m.progress({ jobId: 'cached', phase: 'installing', output: 'Running post-install hooks…' }));
    m.setOpen(true);
    await waitFor(() => expect(busyLabel()).toContain('Running post-install hooks…'));
    expect(screen.queryByRole('button', { name: /update now|launch installer/i })).not.toBeInTheDocument();
    expect(claude().update.launch).toHaveBeenCalledTimes(1);
  });

  it.each(['install-failed', 'install-timeout'])('an outcome (%s) that arrives while closed is kept for the next open, with its output under Details', async (error) => {
    const m = await launching();
    m.setOpen(false);
    await m.finish({ success: false, error, output: 'Last installer output', command: COMMAND });
    m.setOpen(true);
    await screen.findByText(error === 'install-timeout' ? /confirm the installation result/i : /package manager/i);
    expect(screen.queryByRole('button', { name: /launch installer|update now/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('Last installer output')).toBeInTheDocument();
  });

  it('a timed-out install later confirmed as cancelled, even while hidden, becomes a retry with the command', async () => {
    claude().update.launch.mockResolvedValue({ success: false, error: 'install-timeout' });
    const m = openOnCachedFile();
    fireEvent.click(await launchInstaller());
    await screen.findByText(/confirm the installation result/i);
    const progress = claude().update.onInstallProgress.mock.calls[0][0];
    m.setOpen(false);
    act(() => progress({ jobId: 'cached', phase: 'failed', error: 'install-cancelled', output: 'Authentication cancelled', command: COMMAND }));
    m.setOpen(true);
    expect(await screen.findByText(/password prompt was closed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('Authentication cancelled')).toBeInTheDocument();
  });

  it('after the browser fallback finished it does not keep pretending an install is running', async () => {
    claude().update.launch.mockResolvedValue({ success: true, quitPending: false, fallback: 'browser' });
    const m = openOnCachedFile();
    fireEvent.click(await launchInstaller());
    await waitFor(() => expect(m.onClose).toHaveBeenCalled());
    claude().update.getCachedDownload.mockResolvedValue(null); // the file is gone after the fallback
    m.setOpen(false); m.setOpen(true);
    expect(await updateNow()).toBeEnabled();
  });
});
