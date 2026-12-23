// The Save window starts in the person's real Documents folder: on Windows it is often moved into OneDrive, and on
// Linux it has a name in their own language, so "<home>/Documents" may not exist.
import { describe, it, expect, vi } from 'vitest';

const showSaveDialog = vi.fn(async (..._a: unknown[]) => ({ canceled: true }));
vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'documents' ? '/moved/OneDrive/Documents' : '/home/me') },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showSaveDialog: (o: unknown) => showSaveDialog(o), showOpenDialog: vi.fn() },
  shell: {},
}));

import { pageFileDialogs } from '../src/main/pages/page-file-dialogs';

describe('the Save window for a page file', () => {
  it('starts in the system Documents folder', async () => {
    await pageFileDialogs.showSave!(null, { suggestedName: 'budget.csv' });
    expect((showSaveDialog.mock.calls[0][0] as { defaultPath: string }).defaultPath.replace(/\\/g, '/')).toBe('/moved/OneDrive/Documents/budget.csv');
  });
});

describe('the file type named in the Save and Open windows', () => {
  const named = () => (showSaveDialog.mock.calls.at(-1)![0] as { filters: Array<{ name: string }> }).filters[0].name;
  it('calls a shared page a YouCoded page, and a page’s own files what they were', async () => {
    await pageFileDialogs.showSave!(null, { suggestedName: 'chores-v1.page', types: ['.page'] });
    expect(named()).toBe('YouCoded page');
    await pageFileDialogs.showSave!(null, { suggestedName: 'a.csv', types: ['.csv'] });
    expect(named()).toBe('Files this page uses');
  });
});
