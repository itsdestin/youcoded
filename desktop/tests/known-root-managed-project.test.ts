// A project under YouCoded/Projects with no saved entry (one downloaded from another device) is a folder the app recognizes: comments and file actions work in it.
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ managed: [] as Array<{ name: string; path: string }>, removed: new Set<string>() }));
vi.mock('../src/main/sync-spaces/service', () => ({ getManagedRoots: () => ({ projectsRoot: '/nowhere/YouCoded/Projects', listProjects: () => h.managed }), isRemovedProject: (name: string) => h.removed.has(name), onSyncSpacesEvent: () => () => undefined }));

import { isKnownRoot } from '../src/main/artifacts/read-service';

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
