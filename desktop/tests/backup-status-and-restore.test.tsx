// @vitest-environment jsdom
// Backup & sync's two Mesh pieces (walkthrough-1, Destin's picks): the GitHub backup's status PILL (Q-2) and ONE "Restore from backup" row (Q-1).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let cloudSync = true;
vi.mock('../src/renderer/platform', async (orig) => { const m = await orig<typeof import('../src/renderer/platform')>(); return { ...m, getCapabilities: () => ({ ...m.getCapabilities(), cloudSync }) }; });
import { AMBER_AFTER_MS, BackupStatusAndRestore, BackupStatusRow, backupLook, backupProviders, wiredProviders } from '../src/renderer/components/mesh/BackupStatusAndRestore';
import { DESKTOP_WINDOW_CAPABILITIES, ANDROID_LOCAL_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

const NOW = 1_800_000_000_000; const H = 3_600_000;
const mesh = (o: Record<string, unknown>) => { (window as unknown as { claude: unknown }).claude = { mesh: o }; };
afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; cloudSync = true; });

describe('the status ladder', () => {
  it('green with the time within 48 hours, amber after, red when an upload failed, grey before the first upload', () => {
    expect(backupLook({ lastOkMs: NOW - 2 * H, failures: [] }, NOW)).toMatchObject({ tone: 'ok', pill: '2 hours ago', label: 'Uploaded recently' });
    expect(backupLook({ lastOkMs: NOW - AMBER_AFTER_MS + H, failures: [] }, NOW).tone).toBe('ok');
    expect(backupLook({ lastOkMs: NOW - AMBER_AFTER_MS - H, failures: [] }, NOW)).toMatchObject({ tone: 'warning', label: 'Not uploaded for 48 hours' });
    expect(backupLook({ lastOkMs: NOW - 3 * 24 * H, failures: [] }, NOW).pill).toBe('3 days ago');
    expect(backupLook({ lastOkMs: NOW - 2 * H, failures: [{ spaceId: 'p', code: 'error' }] }, NOW)).toMatchObject({ tone: 'danger', pill: 'Failed', failed: true });
    expect(backupLook({ lastOkMs: null, failures: [] }, NOW).tone).toBe('neutral');
  });
  it('the row shows the pill, and a failure shows the red notice with Try again; only a sign-in cause offers Reconnect GitHub', () => {
    const signIn = vi.fn();
    const { rerender } = render(<BackupStatusRow backup={{ lastOkMs: NOW - 2 * H, failures: [] }} now={NOW} />);
    expect(screen.getByText('2 hours ago')).toBeInTheDocument(); expect(screen.queryByRole('button')).toBeNull();
    rerender(<BackupStatusRow backup={{ lastOkMs: NOW, failures: [{ spaceId: 'p', code: 'error' }] }} now={NOW} />);
    expect(screen.getByText('Failed')).toBeInTheDocument(); expect(screen.getByText("Couldn't upload your backup to GitHub.")).toBeInTheDocument();
    expect(screen.queryByText('Reconnect GitHub')).toBeNull();
    // a failed upload has NO button: the only thing one could do is re-read the status (the engine retries by itself)
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<BackupStatusRow backup={{ lastOkMs: NOW, failures: [{ spaceId: 'p', code: 'github-auth' }] }} now={NOW} onSignIn={signIn} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect GitHub' })); expect(signIn).toHaveBeenCalled();
  });
});

describe('Restore from backup', () => {
  const on = (extra: Record<string, unknown>) => mesh({ state: async () => ({ on: true, backup: { lastOkMs: Date.now() - H, failures: [] } }), ...extra });
  it('with only GitHub set up, one press runs the GitHub restore and says how many chats came back', async () => {
    const restoreFromGithub = vi.fn(async () => ({ ok: true as const, notOnDevice: 12, keptAsVersion: 0, complete: true }));
    on({ restoreFromGithub });
    render(<BackupStatusAndRestore configured={['github']} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Brought 12 chats from your backup onto this device.')).toBeInTheDocument();
    expect(restoreFromGithub).toHaveBeenCalledTimes(1);
  });
  it('never a dead button: a provider whose restore is not wired is not offered, and with none wired there is no row', async () => {
    expect(wiredProviders(['github', 'drive', 'icloud'], { restoreFromGithub: vi.fn() } as never)).toEqual(['github']);
    expect(wiredProviders(['drive'], { restoreFromGithub: vi.fn() } as never)).toEqual([]);
    on({});   // a bridge with no restore at all
    render(<BackupStatusAndRestore configured={['github']} />);
    await screen.findByText('Backup to GitHub');
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });
  it('Drive and iCloud are never offered while their restore is not built, even though the engine channel exists (it answers not-available)', async () => {
    const restoreFromBackup = vi.fn(async () => ({ ok: true as const, notOnDevice: 1, keptAsVersion: 0, complete: true }));
    expect(wiredProviders(['github', 'drive', 'icloud'], { restoreFromBackup } as never)).toEqual(['github']);
    expect(wiredProviders(['drive', 'icloud'], { restoreFromBackup } as never)).toEqual([]);
    on({ restoreFromBackup });
    render(<BackupStatusAndRestore configured={['github', 'drive']} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    // one press, straight to the one restorable backup: no choice to make
    await waitFor(() => expect(restoreFromBackup).toHaveBeenCalledWith({ provider: 'github' }));
  });
  it('a not-available answer is shown as the general failure, never an invented cause', async () => {
    on({ restoreFromGithub: vi.fn(async () => ({ ok: false as const, failure: { reason: 'not-available' as const } })) });
    render(<BackupStatusAndRestore configured={['github']} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText("Couldn't restore from your backup.")).toBeInTheDocument();
  });
  it('a restore the engine refuses says so plainly; a general failure offers Try again', async () => {
    const restoreFromGithub = vi.fn().mockResolvedValueOnce({ ok: false, failure: { reason: 'not-paired' } }).mockResolvedValueOnce({ ok: false, failure: { reason: 'failed' } });
    on({ restoreFromGithub });
    render(<BackupStatusAndRestore configured={['github']} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Join your devices first, then restore.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText("Couldn't restore from your backup.")).toBeInTheDocument();
  });
  it('draws nothing at all where this device has no cloud backup of its own (an iPhone, a screen that only watches a computer)', async () => {
    cloudSync = false;
    on({ restoreFromGithub: vi.fn() });
    const { container } = render(<BackupStatusAndRestore configured={['github']} />);
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });
  it('the status row is absent while the device has no GitHub backup running (the state has none)', async () => {
    mesh({ state: async () => ({ on: true }), restoreFromGithub: vi.fn() });
    render(<BackupStatusAndRestore configured={['github']} />);
    await screen.findByRole('button', { name: 'Restore' });
    expect(screen.queryByText('Backup to GitHub')).toBeNull();
  });
});

describe('which backups are set up', () => {
  it('GitHub when the main backup is on or a GitHub destination exists; Drive and iCloud by their destinations', () => {
    expect(backupProviders(undefined, false)).toEqual([]);
    expect(backupProviders([], true)).toEqual(['github']);
    expect(backupProviders([{ type: 'drive' }, { type: 'icloud' }], false)).toEqual(['drive', 'icloud']);
  });
});

describe('the cloudSync capability', () => {
  it('is on for a computer window and the Android app, off for a screen that only watches a computer', () => {
    expect([DESKTOP_WINDOW_CAPABILITIES.cloudSync, ANDROID_LOCAL_CAPABILITIES.cloudSync, REMOTE_SCREEN_CAPABILITIES.cloudSync]).toEqual([true, true, false]);
  });
});
