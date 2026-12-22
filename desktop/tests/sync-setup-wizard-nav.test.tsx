// @vitest-environment jsdom
// The wizard's Back never lands on the check page that skips itself forward again, and the check runs once per
// visit however often the popup re-renders it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import SyncSetupWizard from '../src/renderer/components/SyncSetupWizard';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function claude(prereqs: Record<string, unknown>, setup: Record<string, unknown> = {}) {
  const checkPrereqs = vi.fn(async () => prereqs);
  (window as any).claude = { sync: { setup: { checkPrereqs, ...setup } } };
  return checkPrereqs;
}
const signedOutDrive = { rcloneInstalled: true, gdriveConfigured: false, gdriveRemoteName: null };
const signedInDrive = { rcloneInstalled: true, gdriveConfigured: true, gdriveRemoteName: 'gdrive' };
const wizard = (props: Partial<React.ComponentProps<typeof SyncSetupWizard>> = {}) =>
  <SyncSetupWizard existingBackends={[]} onComplete={vi.fn(async () => {})} onClose={vi.fn()} {...props} />;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const press = async (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
// The header's Back is an icon: the only button before the title.
const back = async () => { fireEvent.click(screen.getAllByRole('heading')[0].parentElement!.querySelector('button')!); await settle(); };
const title = () => screen.getAllByRole('heading')[0].textContent;

describe('Back in the backup wizard', () => {
  it('from Google sign-in returns to the choice of backup and stays there', async () => {
    claude(signedOutDrive);
    render(wizard());
    await press(/Google Drive/);
    expect(title()).toBe('Connect your Google account');
    await back();
    expect(title()).toBe('Add a backup');
  });

  it('from Drive setup, when sign-in was skipped, returns to the choice; when it was shown, to sign-in', async () => {
    claude(signedInDrive);
    render(wizard());
    await press(/Google Drive/);
    expect(title()).toBe('Set up Google Drive');
    await back();
    expect(title()).toBe('Add a backup');
    cleanup();

    claude(signedOutDrive, { authGdrive: vi.fn(async () => ({ success: true, remoteName: 'gdrive' })) });
    render(wizard());
    await press(/Google Drive/);
    await press('Connect to Google');
    expect(title()).toBe('Set up Google Drive');
    await back();
    expect(title()).toBe('Connect your Google account');
  });

  it('from iCloud setup returns to the choice', async () => {
    claude({ icloudPath: '/home/me/iCloudDrive/YouCoded' });
    render(wizard({ initialType: 'icloud' }));
    await settle();
    expect(title()).toBe('Set up iCloud');
    await back();
    expect(title()).toBe('Add a backup');
  });

  it('on a reconnect, closes the wizard instead of starting a new backup', async () => {
    claude(signedOutDrive);
    const onClose = vi.fn();
    render(wizard({ onClose, preselectedBackendId: 'b1', preselectedBackendType: 'github' }));
    await back();
    expect(onClose).toHaveBeenCalled();
  });

  it('a sign-in that finishes after Back does not pull the person forward again', async () => {
    let finish!: (v: unknown) => void;
    claude(signedOutDrive, { authGdrive: vi.fn(() => new Promise((r) => { finish = r; })) });
    render(wizard());
    await press(/Google Drive/);
    await press('Connect to Google');
    await back();
    await act(async () => { finish({ success: true, remoteName: 'gdrive' }); });
    expect(title()).toBe('Add a backup');
  });
});

describe('reconnecting Drive', () => {
  const reconnect = { preselectedBackendId: 'b1', preselectedBackendType: 'drive' as const, existingBackends: [{ type: 'drive' as const, config: {} }] };

  it('offers to install the missing tool instead of going straight to a sign-in that cannot work', async () => {
    claude({ rcloneInstalled: false, gdriveConfigured: false, gdriveRemoteName: null });
    render(wizard(reconnect));
    await settle();
    screen.getByRole('button', { name: 'Install now' });
  });

  it('a check that fails says so and can be run again, instead of leaving an empty page', async () => {
    const checkPrereqs = claude(signedInDrive);
    checkPrereqs.mockRejectedValueOnce(new Error('the request timed out'));
    render(wizard(reconnect));
    await settle();
    await press('Try again');
    expect(title()).toBe('Reconnect Google Drive');
  });

  it('goes to sign-in once the tool is there, even though an account is still saved', async () => {
    claude(signedInDrive);
    render(wizard(reconnect));
    await settle();
    expect(title()).toBe('Reconnect Google Drive');
  });
});

describe('the setup check', () => {
  it('is not run again by a re-render, so an install error stays on screen', async () => {
    const checkPrereqs = claude(
      { rcloneInstalled: false, gdriveConfigured: false, gdriveRemoteName: null },
      { installRclone: vi.fn(async () => ({ success: false, error: 'no room on the disk' })) },
    );
    const view = render(wizard({ initialType: 'drive' }));
    await settle();
    await press('Install now');
    screen.getByText('no room on the disk');
    view.rerender(wizard({ initialType: 'drive' })); // the popup does this on every status push
    await settle();
    screen.getByText('no room on the disk');
    expect(checkPrereqs).toHaveBeenCalledTimes(1);
  });
});
