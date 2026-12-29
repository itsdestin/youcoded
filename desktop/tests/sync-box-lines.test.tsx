// @vitest-environment jsdom
// The box behind a project's label names, file by file, what on this device is not syncing.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SyncBox } from '../src/renderer/components/project-view/SyncBox';
import { notSyncedLines, stillMissingSentence, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

afterEach(cleanup);
const status = (files: Array<{ path: string; why: string }>): SyncStatusData => ({ notSyncing: [{ folder: '/p', files }], stillMissing: [{ folder: '/p', devices: ['Laptop', 'Mac'] }] }) as unknown as SyncStatusData;

describe('the box behind a project label', () => {
  it('names three, then says how many more, above what the box already offers', () => {
    const lines = notSyncedLines('/p', status([{ path: 'a.docx', why: 'unwritable' }, { path: 'link', why: 'link' }, { path: 'vendor', why: 'repository' }, { path: 'b', why: 'unreadable' }]));
    render(<SyncBox state={{ kind: 'synced', onSyncNow: () => {}, onStop: null }} notSynced={lines} />);
    expect(screen.getByText('“link” is a shortcut, so it isn’t synced.')).toBeInTheDocument();
    expect(screen.getByText('1 more file or folder isn’t syncing.')).toBeInTheDocument();
    expect(screen.queryByText(/“b” /)).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeInTheDocument();
  });
  it('names who does not have the latest; nothing is said for another project', () => {
    expect(stillMissingSentence('/p', status([]))).toBe('Laptop and Mac get the latest changes when they’re back on.');
    expect(stillMissingSentence('/other', status([]))).toBeNull();
    expect(notSyncedLines('/p', status([{ path: 'a:b', why: 'name' }]))).toEqual([]);
    expect(notSyncedLines('/other', status([{ path: 'x', why: 'link' }]))).toEqual([]);
  });
});
