import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeSidecar } from '../../src/main/artifacts/artifact-store';
import { SIDECAR_SCHEMA_VERSION } from '../../src/shared/artifacts/types';

// countArtifacts's alive-check must not throw on an external record with a null absolutePath. The real
// trackedArtifacts never lets one through, so it is mocked to pass everything: the guard is exercised in
// isolation, as that filter is another module's rule.
vi.mock('../../src/main/artifacts/visible-artifacts', () => ({
  trackedArtifacts: (artifacts: any[]) => artifacts,
}));

import { countArtifacts, countsForPeer, listProjectsIndex } from '../../src/main/artifacts/projects-index';

describe('countsForPeer — what another device is told about a folder', () => {
  it('matches the row this device shows for it, and answers from memory afterwards', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'pi-peer-'));
    try {
      writeFileSync(join(folder, 'a.txt'), 'a'); writeFileSync(join(folder, 'b.txt'), 'b');
      const { addFolder } = await import('../../src/main/folders-service');
      addFolder(folder, 'peer');
      const told = await countsForPeer(folder);
      const row = (await listProjectsIndex({ withCounts: true })).projects.find((p) => p.name === 'peer');
      expect(told).toEqual({ files: row.fileCount, chats: row.conversationCount });
      expect(told?.files).toBe(2);
      writeFileSync(join(folder, 'c.txt'), 'c');
      expect(await countsForPeer(folder)).toBe(told);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe('countArtifacts — null absolutePath guard', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'pi-count-'));
  });
  afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

  it('does not throw, and does not count, an external record with a null absolutePath', async () => {
    await writeSidecar(projectRoot, null, {
      $schema: SIDECAR_SCHEMA_VERSION,
      projectId: 'p',
      name: 'proj',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      artifacts: [{
        id: 'a1', path: 'ghost.txt', kind: 'external', absolutePath: null,
        lastModified: '2026-08-01T00:00:00.000Z', status: 'active',
        versions: [], comments: [], tags: [],
      }],
      manualExcludes: [],
      manualIncludes: [],
    } as any);

    await expect(countArtifacts(projectRoot)).resolves.toBe(0);
  });

  it('still counts a live internal record alongside the null-path external one', async () => {
    const internalFile = join(projectRoot, 'real.txt');
    writeFileSync(internalFile, 'hi');
    await writeSidecar(projectRoot, null, {
      $schema: SIDECAR_SCHEMA_VERSION,
      projectId: 'p',
      name: 'proj',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      artifacts: [
        {
          id: 'a1', path: 'ghost.txt', kind: 'external', absolutePath: null,
          lastModified: '2026-08-01T00:00:00.000Z', status: 'active',
          versions: [], comments: [], tags: [],
        },
        {
          id: 'a2', path: 'real.txt', kind: 'internal', absolutePath: null,
          lastModified: '2026-08-01T00:00:00.000Z', status: 'active',
          versions: [{ id: 'v1', ts: '2026-08-01T00:00:00.000Z', sessionId: 's', type: 'create', author: 'agent' }],
          comments: [], tags: [],
        },
      ],
      manualExcludes: [],
      manualIncludes: [],
    } as any);

    await expect(countArtifacts(projectRoot)).resolves.toBe(1);
  });
});
