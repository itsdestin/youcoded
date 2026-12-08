// @vitest-environment jsdom
// Model folders card and the away / delete-from-drive rows (card #333).
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react';
import { ModelFoldersCard, DownloadFolderNotice } from '../src/renderer/components/ModelFoldersCard';
import { LocalModelRow } from '../src/renderer/components/LocalModelsSection';
import type { InstalledLocalModel, ModelFolderInfo } from '../src/shared/model-manager-types';

const own: ModelFolderInfo = { path: '/home/me/.youcoded/models', name: 'This computer', builtIn: true, connected: true, modelCount: 2, isDownloadTarget: false };
const drive: ModelFolderInfo = { path: '/run/media/me/SanDisk SSD/ai-models', name: 'SanDisk SSD', builtIn: false, connected: true, modelCount: 0, isDownloadTarget: true };

function mock(folders: ModelFolderInfo[], extra: Record<string, any> = {}) {
  (window as any).claude = {
    models: {
      folders: vi.fn().mockResolvedValue(folders), addFolder: vi.fn().mockResolvedValue(folders),
      removeFolder: vi.fn().mockResolvedValue(folders), setDownloadFolder: vi.fn().mockResolvedValue(folders),
      delete: vi.fn().mockResolvedValue(true), resume: vi.fn(), downloadCancel: vi.fn(),
      onDownloadProgress: vi.fn().mockReturnValue(() => {}), ...extra,
    },
    dialog: { openFolder: vi.fn().mockResolvedValue('/mnt/x') },
  };
  return (window as any).claude;
}
afterEach(() => { cleanup(); delete (window as any).__PLATFORM__; });

describe('ModelFoldersCard', () => {
  beforeEach(() => { (window as any).__PLATFORM__ = 'electron'; });

  it('lists each folder with its path and model count, the download pill, Remove only on added folders, and the Add button', async () => {
    mock([own, drive]);
    render(<ModelFoldersCard />);
    await screen.findAllByTestId('model-folder-row');
    const rows = screen.getAllByTestId('model-folder-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('2 models');
    expect(rows[1].textContent).toContain('0 models');
    expect(rows[1].textContent).toContain('Downloads go here');
    expect(rows[0].textContent).not.toContain('Remove');
    expect(rows[1].textContent).toContain('Remove');
    expect(screen.getByText('Add model folder')).toBeTruthy();
    expect(screen.getByText('Default download location')).toBeTruthy();
  });

  it('Remove asks nothing and just removes the folder from the list', async () => {
    const api = mock([own, drive]);
    render(<ModelFoldersCard />);
    await screen.findAllByTestId('model-folder-row');
    fireEvent.click(screen.getByText('Remove'));
    await waitFor(() => expect(api.models.removeFolder).toHaveBeenCalledWith(drive.path));
  });

  it('on a phone the list shows but there is no Add, Remove or download chooser', async () => {
    (window as any).__PLATFORM__ = 'android';
    mock([own, drive]);
    render(<ModelFoldersCard />);
    await screen.findAllByTestId('model-folder-row');
    expect(screen.queryByText('Add model folder')).toBeNull();
    expect(screen.queryByText('Remove')).toBeNull();
    expect(screen.queryByText('Default download location')).toBeNull();
  });
});

describe('a model row from an added folder', () => {
  const model: InstalledLocalModel = {
    id: 'Eye-Q8_0', sizeBytes: 2_000_000_000, quant: 'Q8_0', quantDescription: null, parts: 1, partsPresent: 1, status: 'complete',
    totalSizeBytes: null, repo: null, vision: 'ready', visionBytes: null,
    folder: { path: drive.path, name: 'SanDisk SSD', connected: true },
    files: [{ name: 'Eye-Q8_0.gguf', sizeBytes: 1_800_000_000 }, { name: 'mmproj-F16.gguf', sizeBytes: 200_000_000 }],
  };
  beforeEach(() => { (window as any).__PLATFORM__ = 'electron'; });

  it('Delete opens a popup naming the drive, listing every file with its size, and Keep leaves everything', async () => {
    const api = mock([own, drive]);
    render(<LocalModelRow model={model} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByText('Delete'));
    expect(screen.getByRole('dialog').textContent).toContain('SanDisk SSD'); // the popup names the drive
    expect(screen.getByText(/Eye-Q8_0\.gguf · /)).toBeTruthy();
    expect(screen.getByText(/mmproj-F16\.gguf · /)).toBeTruthy();
    fireEvent.click(screen.getByText('Keep'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.models.delete).not.toHaveBeenCalled();
  });

  it('the red button deletes by model id and sends the file names the popup showed', async () => {
    const api = mock([own, drive]);
    render(<LocalModelRow model={model} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText(/^Delete 2(\.0)? GB$/));
    await waitFor(() => expect(api.models.delete).toHaveBeenCalledWith('Eye-Q8_0', ['Eye-Q8_0.gguf', 'mmproj-F16.gguf']));
  });

  it('when main refuses because the files changed, the popup stays open and the list is re-read', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    mock([own, drive], { delete: vi.fn().mockRejectedValue(new Error("This model's files changed since the list was shown. Nothing was deleted - check the new list and try again.")) });
    render(<LocalModelRow model={model} onRefresh={onRefresh} />);
    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText(/^Delete 2(\.0)? GB$/));
    await screen.findByText(/changed since the list was shown/);
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain('SanDisk SSD'); // the popup names the drive
  });

  it('a model of the app\'s own folder still asks in the row, with no popup', () => {
    mock([own]);
    render(<LocalModelRow model={{ ...model, folder: undefined, files: undefined }} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByText('Delete'));
    expect(screen.queryByText(/Delete this model from/)).toBeNull();
  });

  it('on an unplugged drive the row is dimmed, says which drive, and has no buttons', () => {
    mock([own, drive]);
    const { container } = render(<LocalModelRow model={{ ...model, folder: { ...model.folder!, connected: false } }} onRefresh={async () => {}} />);
    expect(screen.getByText('SanDisk SSD not connected')).toBeTruthy();
    expect(container.querySelector('[data-away="true"]')!.className).toContain('opacity-60');
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.queryByText('Settings')).toBeNull();
  });

  it('the "not connected" pill sits at the right of the row, beside where Settings/Delete go - never in the name line', () => {
    mock([own, drive]);
    const { container } = render(<LocalModelRow model={{ ...model, folder: { ...model.folder!, connected: false } }} onRefresh={async () => {}} />);
    const pill = container.querySelector('[data-testid="away-pill"]')!;
    expect(pill.textContent).toBe('SanDisk SSD not connected');
    expect(pill.closest('p')).toBeNull();                                   // not inside the name line
    expect(pill.parentElement!.className).toContain('items-center');         // same centred row as the buttons
    expect(pill.className).toContain('shrink');                              // yields before it squeezes the name
    expect(pill.className).toContain('max-w-');
  });
});

describe('the folder list is fetched once and kept current while the screen is open', () => {
  beforeEach(() => { (window as any).__PLATFORM__ = 'electron'; });

  it('the card and the download notice share ONE request (F4)', async () => {
    const api = mock([own, { ...drive, connected: false }]);
    render(<><ModelFoldersCard /><DownloadFolderNotice /></>);
    await screen.findAllByTestId('model-folder-row');
    await screen.findByText("SanDisk SSD isn't connected");
    expect(api.models.folders).toHaveBeenCalledTimes(1);
  });

  it('a folder that was not fully listed carries one plain line under its row (W-3)', async () => {
    mock([own, { ...drive, note: "Some models here couldn't be listed." }]);
    render(<ModelFoldersCard />);
    const notes = await screen.findAllByTestId('model-folder-note');
    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toBe("Some models here couldn't be listed.");
  });

  it('while open it re-checks every few seconds, shows a plugged-in drive without a reopen, and stops when closed (W-1)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const api = mock([own, { ...drive, connected: false }]);
      const { unmount } = render(<ModelFoldersCard />);
      await screen.findAllByTestId('model-folder-row');
      expect(screen.getByText('Not connected')).toBeTruthy();
      api.models.folders.mockResolvedValue([own, { ...drive, connected: true }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
      expect(api.models.folders).toHaveBeenLastCalledWith(true);      // the cheap probe, not a full read
      await waitFor(() => expect(screen.queryByText('Not connected')).toBeNull());
      const calls = api.models.folders.mock.calls.length;
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
      expect(api.models.folders.mock.calls.length).toBe(calls);        // hidden means idle
    } finally { vi.useRealTimers(); }
  });
});
