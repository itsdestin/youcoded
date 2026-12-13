// @vitest-environment jsdom
// "Restore deleted files" (design-2 S-3): phones only; grouped by project; per-file and Restore all; a kept-under-another-name restore says where it went.
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let android = true;
vi.mock('../src/renderer/platform', async (orig) => { const m = await orig<typeof import('../src/renderer/platform')>(); return { ...m, isAndroid: () => android }; });
import { RestoreDeletedFiles, restoreSummary } from '../src/renderer/components/mesh/RestoreDeletedFiles';

const calls: unknown[][] = [];
const files = [{ project: 'p1', name: 'Thesis', files: [{ id: 't1', path: 'notes/draft.md', removedMs: 0, size: 1 }, { id: 't2', path: 'two.md', removedMs: 0, size: 1 }] }, { project: 'p2', name: 'Garden', files: [{ id: 't3', path: 'beds.png', removedMs: 0, size: 1 }] }];
let restoreAnswer: unknown;
beforeEach(() => {
  android = true; calls.length = 0;
  restoreAnswer = { ok: true, restored: [{ id: 't1', path: 'notes/draft.md', keptAs: 'notes/draft (restored).md' }], failed: [] };
  (window as unknown as { claude: unknown }).claude = { mesh: {
    trashList: async () => ({ ok: true, projects: files }),
    trashRestore: async (ids: string[]) => { calls.push(['restore', ids]); return restoreAnswer; },
    trashRestoreAll: async () => { calls.push(['all']); return { ok: true, restored: [], failed: [] }; },
  } };
});
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

describe('Restore deleted files', () => {
  it('is a fold-out row that lists files by project, and Restore says where a renamed file went', async () => {
    render(<RestoreDeletedFiles />);
    fireEvent.click(screen.getByText('Restore deleted files'));
    expect(await screen.findByText('Thesis')).toBeInTheDocument();
    expect(screen.getByText('Garden')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore notes/draft.md' }));
    await waitFor(() => expect(calls).toContainEqual(['restore', ['t1']]));
    expect(await screen.findByText('notes/draft.md was put back as notes/draft (restored).md, because a file with that name is already there.')).toBeInTheDocument();
  });
  it('Restore all asks the engine for everything', async () => {
    render(<RestoreDeletedFiles />);
    fireEvent.click(screen.getByText('Restore deleted files'));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore all' }));
    await waitFor(() => expect(calls).toContainEqual(['all']));
  });
  it('draws nothing on a computer (it keeps its system Trash)', () => {
    android = false;
    const { container } = render(<RestoreDeletedFiles />);
    expect(container.textContent).toBe('');
  });
  it('the sentences: count, kept names, failures', () => {
    expect(restoreSummary([{ path: 'a', keptAs: 'a' }, { path: 'b', keptAs: 'b2' }], 1)).toEqual(['Restored 2 files.', 'b was put back as b2, because a file with that name is already there.', "1 file couldn't be restored."]);
  });
});
