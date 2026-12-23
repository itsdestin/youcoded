// "Download my data" on the phone: the backend has no save dialog (answers "cancelled"), so the export must be
// written to a file and handed to the phone to open instead of silently doing nothing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';

const { tmp, openPath, showSaveDialog } = vi.hoisted(() => ({
  tmp: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'export-')) as string,
  openPath: vi.fn(async (_p: string) => ''),
  showSaveDialog: vi.fn(async () => ({ canceled: true })),
}));
vi.mock('electron', () => ({
  app: { getPath: () => tmp },
  dialog: { showSaveDialog },
  shell: { openPath, openExternal: vi.fn() },
  ipcMain: {},
}));
vi.mock('../src/main/logger', () => ({ log: vi.fn(), rotateLog: vi.fn() }));

import { saveExport } from '../src/main/ipc/account';

describe('saveExport', () => {
  beforeEach(() => { openPath.mockClear(); showSaveDialog.mockClear(); });
  afterEach(() => { delete process.env.YOUCODED_HEADLESS_PORT; delete process.env.YOUCODED_HOST_OS; });

  it('on the phone writes the file and asks the phone to open it, not a save dialog', async () => {
    process.env.YOUCODED_HOST_OS = 'ios';
    const res = await saveExport({ a: 1 });
    expect(res).toEqual({ path: '' });
    expect(showSaveDialog).not.toHaveBeenCalled();
    const file = openPath.mock.calls[0][0];
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ a: 1 });
  });

  it('on the phone reports the reason when the file cannot be opened', async () => {
    process.env.YOUCODED_HOST_OS = 'ios';
    openPath.mockResolvedValueOnce('No app to open files with.');
    expect(await saveExport({})).toMatchObject({ ok: false, error: 'No app to open files with.' });
  });

  it('on Android keeps the save dialog (its host cannot open files)', async () => {
    process.env.YOUCODED_HEADLESS_PORT = '1234';
    process.env.YOUCODED_HOST_OS = 'android';
    expect(await saveExport({})).toEqual({ canceled: true });
    expect(showSaveDialog).toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it('on a computer still uses the save dialog', async () => {
    expect(await saveExport({})).toEqual({ canceled: true });
    expect(showSaveDialog).toHaveBeenCalled();
  });
});
