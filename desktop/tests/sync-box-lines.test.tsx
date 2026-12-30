// @vitest-environment jsdom
// The box behind a project's label names, file by file, what on this device is not syncing.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SyncBox } from '../src/renderer/components/project-view/SyncBox';
import { notSyncedRows, stillMissingDevices, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

afterEach(cleanup);
const status = (files: Array<{ path: string; why: string }>): SyncStatusData => ({ notSyncing: [{ folder: '/p', files }], stillMissing: [{ folder: '/p', devices: ['Laptop', 'Mac'] }] }) as unknown as SyncStatusData;

describe('the box behind a project label', () => {
  it('names three, then says how many more, above what the box already offers', () => {
    const rows = notSyncedRows('/p', status([{ path: 'a.docx', why: 'unwritable' }, { path: 'link', why: 'link' }, { path: 'vendor', why: 'repository' }, { path: 'b', why: 'unreadable' }]));
    render(<SyncBox state={{ kind: 'synced', onSyncNow: () => {}, onStop: null }} notSynced={rows} />);
    expect(screen.getByText('link')).toBeInTheDocument();
    expect(screen.getByText('1 more file or folder')).toBeInTheDocument();
    expect(screen.queryByText('b')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeInTheDocument();
  });
  it('names who does not have the latest; nothing is said for another project', () => {
    render(<SyncBox state={{ kind: 'synced', onSyncNow: null, onStop: null, missing: stillMissingDevices('/p', status([])) }} />);
    expect(screen.getByText('Laptop')).toBeInTheDocument();
    expect(screen.getByText('Mac')).toBeInTheDocument();
    expect(stillMissingDevices('/other', status([]))).toEqual([]);
    expect(notSyncedRows('/p', status([{ path: 'a:b', why: 'name' }]))).toEqual([]);
    expect(notSyncedRows('/other', status([{ path: 'x', why: 'link' }]))).toEqual([]);
  });
});
