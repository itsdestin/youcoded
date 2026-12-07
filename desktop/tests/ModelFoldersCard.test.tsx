// @vitest-environment jsdom
// Model folders card and the away / delete-from-drive rows (card #333).
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { ModelFoldersCard } from '../src/renderer/components/ModelFoldersCard';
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
    expect(screen.getByText('Delete this model from SanDisk SSD?')).toBeTruthy();
    expect(screen.getByText(/Eye-Q8_0\.gguf · /)).toBeTruthy();
    expect(screen.getByText(/mmproj-F16\.gguf · /)).toBeTruthy();
    fireEvent.click(screen.getByText('Keep'));
    expect(screen.queryByText('Delete this model from SanDisk SSD?')).toBeNull();
    expect(api.models.delete).not.toHaveBeenCalled();
  });

  it('the red button deletes by model id', async () => {
    const api = mock([own, drive]);
    render(<LocalModelRow model={model} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText(/^Delete 2(\.0)? GB$/));
    await waitFor(() => expect(api.models.delete).toHaveBeenCalledWith('Eye-Q8_0'));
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
});
