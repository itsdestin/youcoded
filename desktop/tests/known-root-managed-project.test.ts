// A project under YouCoded/Projects with no saved entry (one downloaded from another device) is a folder the app recognizes: comments and file actions work in it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ managed: [] as Array<{ name: string; path: string }>, removed: new Set<string>() }));
vi.mock('../src/main/sync-spaces/service', () => ({ getManagedRoots: () => ({ projectsRoot: '/nowhere/YouCoded/Projects', listProjects: () => h.managed }), isRemovedProject: (name: string) => h.removed.has(name), onSyncSpacesEvent: () => () => undefined }));

import { isKnownRoot } from '../src/main/artifacts/read-service';
import { listPickerFolders, listSharedFolder } from '../src/main/folders-service';

const dir = path.join('/nowhere/YouCoded/Projects', 'downloaded');

describe('recognized project folders', () => {
  it('includes a project under YouCoded/Projects that has no saved entry, and nothing beside it', async () => {
    h.managed = [{ name: 'downloaded', path: dir }];
    expect(await isKnownRoot(dir)).toBe(true);
    expect(await isKnownRoot(path.join('/nowhere/YouCoded/Projects', 'other'))).toBe(false);
  });
  it('leaves out one the person removed', async () => {
    h.managed = [{ name: 'downloaded', path: dir }]; h.removed.add('downloaded');
    expect(await isKnownRoot(dir)).toBe(false);
  });
});

describe('a project under YouCoded/Projects that device sync shares', () => {
  it('gets an entry of its own, so it stays on the list (as missing) after its folder is gone', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-'));
    const project = path.join(tmp, 'projL'); fs.mkdirSync(project); const list = path.join(tmp, 'folders.json');
    h.removed.clear(); h.managed = [{ name: 'projL', path: project }];
    expect(await listSharedFolder(project, list)).not.toBeNull();
    fs.rmSync(project, { recursive: true }); h.managed = [];
    expect(listPickerFolders(list).find((f) => f.path === project)).toMatchObject({ exists: false });
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
