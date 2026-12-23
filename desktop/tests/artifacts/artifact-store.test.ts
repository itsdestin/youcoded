import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readSidecar, writeSidecar, appendVersion, appendVersionsDirect, removeArtifactRecord, runSidecarMigration, renameArtifact, repairRelativeExternals, readSidecarShared, _resetSidecarCacheForTests } from '../../src/main/artifacts/artifact-store';
import type { ProjectSidecar } from '../../src/shared/artifacts/types';
import { SIDECAR_SCHEMA_VERSION } from '../../src/shared/artifacts/types';
import sampleJson from '../../../shared-fixtures/artifacts/sample-sidecar.json';

// WHY cast: the JSON import widens `$schema`/`kind`/`status` to number/string, so it
// can't satisfy ProjectSidecar's literal unions even though the runtime shape matches.
const sample = sampleJson as unknown as ProjectSidecar;

// The concurrency loops do real fs work (~1.3 s alone) that inflates under a loaded pool.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe('readSidecar', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-read-'));
    mkdirSync(join(projectRoot, '.youcoded'));
  });

  it('returns null when sidecar does not exist', async () => {
    const sidecar = await readSidecar(projectRoot);
    expect(sidecar).toBeNull();
  });

  it('parses a well-formed sidecar', async () => {
    writeFileSync(join(projectRoot, '.youcoded/artifacts.json'), JSON.stringify(sample));
    const sidecar = await readSidecar(projectRoot);
    // WHY cast: readSidecar returns ProjectSidecar | {corrupted:true}; this fixture is well-formed.
    const parsed = sidecar as ProjectSidecar | null;
    expect(parsed?.projectId).toBe('01HXAB000000000000000000');
    expect(parsed?.artifacts).toHaveLength(1);
  });

  it('returns {corrupted: true} on parse failure and backs up the file', async () => {
    writeFileSync(join(projectRoot, '.youcoded/artifacts.json'), '{ not valid json');
    const sidecar = await readSidecar(projectRoot);
    expect(sidecar).toEqual({ corrupted: true });
    const { readdirSync } = await import('fs');
    const files = readdirSync(join(projectRoot, '.youcoded'));
    expect(files.some(f => f.startsWith('artifacts.json.bak.'))).toBe(true);
  });
});

describe('writeSidecar', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-write-'));
  });

  it('creates sidecar atomically when none exists', async () => {
    const sidecar = { ...sample, updatedAt: '2026-05-21T15:00:00.000Z' };
    const result = await writeSidecar(projectRoot, null, sidecar);
    expect(result.committed).toBe(true);
    const onDisk = await readSidecar(projectRoot);
    expect(onDisk).toMatchObject({ projectId: sidecar.projectId });
  });

  it('CAS rejects when updatedAt does not match', async () => {
    mkdirSync(join(projectRoot, '.youcoded'));
    writeFileSync(
      join(projectRoot, '.youcoded/artifacts.json'),
      JSON.stringify({ ...sample, updatedAt: '2026-05-22T00:00:00.000Z' })
    );
    const updated = { ...sample, updatedAt: '2026-05-21T15:00:00.000Z' };
    const result = await writeSidecar(projectRoot, sample.updatedAt, updated);
    expect(result.committed).toBe(false);
  });
});

describe('appendVersion', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-append-'));
  });

  it('creates a new artifact when path is unseen', async () => {
    await appendVersion(projectRoot, sample.projectId, sample.name, {
      path: 'docs/new.md',
      kind: 'internal',
      absolutePath: null,
      sessionId: 'sess-1',
      type: 'create',
      author: 'agent',
    });
    const sidecar = await readSidecar(projectRoot);
    expect((sidecar as ProjectSidecar).artifacts[0].path).toBe('docs/new.md');
    expect((sidecar as ProjectSidecar).artifacts[0].versions).toHaveLength(1);
  });

  it('appends a version to an existing artifact', async () => {
    await appendVersion(projectRoot, sample.projectId, sample.name, {
      path: 'docs/x.md', kind: 'internal', absolutePath: null,
      sessionId: 'sess-1', type: 'create', author: 'agent',
    });
    await appendVersion(projectRoot, sample.projectId, sample.name, {
      path: 'docs/x.md', kind: 'internal', absolutePath: null,
      sessionId: 'sess-1', type: 'edit', author: 'agent',
    });
    const sidecar = await readSidecar(projectRoot);
    expect((sidecar as ProjectSidecar).artifacts).toHaveLength(1);
    expect((sidecar as ProjectSidecar).artifacts[0].versions).toHaveLength(2);
  });

  it('retries on CAS conflict up to MAX_RETRIES', async () => {
    await appendVersion(projectRoot, sample.projectId, sample.name, {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    const [r1, r2] = await Promise.all([
      appendVersion(projectRoot, sample.projectId, sample.name, {
        path: 'b.md', kind: 'internal', absolutePath: null,
        sessionId: 's', type: 'create', author: 'agent',
      }),
      appendVersion(projectRoot, sample.projectId, sample.name, {
        path: 'c.md', kind: 'internal', absolutePath: null,
        sessionId: 's', type: 'create', author: 'agent',
      }),
    ]);
    expect(r1.committed).toBe(true);
    expect(r2.committed).toBe(true);
    const sidecar = await readSidecar(projectRoot) as ProjectSidecar;
    expect(sidecar.artifacts).toHaveLength(3);
  });

  // Two concurrent FIRST-EVER writes (no sidecar yet) must not overwrite each other: the loss would be
  // silent and permanent.
  it('two concurrent FIRST-EVER writes lose no record (ROADMAP L696)', async () => {
    // Three iterations are enough: both callers read before either writes, so it reproduces every time (unlike
    // the timestamp race below). More only adds fs load that flakes the macOS watcher tests.
    for (let i = 0; i < 3; i++) {
      const root = mkdtempSync(join(tmpdir(), 'as-create-race-'));
      try {
        // appendVersionsDirect: appendVersion coalesces same-process callers and cannot reach this race, but a
        // second YouCoded instance can.
        const [a, b] = await Promise.all([
          appendVersionsDirect(root, sample.projectId, sample.name, [{
            path: 'a.md', kind: 'internal', absolutePath: null,
            sessionId: 's', type: 'create', author: 'agent',
          }]),
          appendVersionsDirect(root, sample.projectId, sample.name, [{
            path: 'b.md', kind: 'internal', absolutePath: null,
            sessionId: 's', type: 'create', author: 'agent',
          }]),
        ]);
        expect(a[0].committed).toBe(true);
        expect(b[0].committed).toBe(true);
        const sidecar = await readSidecar(root) as ProjectSidecar;
        expect(sidecar.artifacts.map((x) => x.path).sort()).toEqual(['a.md', 'b.md']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('a corrupt sidecar is still replaced, not refused (ROADMAP L696)', async () => {
    // Corruption recovery deliberately overwrites what is there, so the must-not-exist rule must not refuse it
    // (CAS_REPLACE_ANY).
    const root = mkdtempSync(join(tmpdir(), 'as-corrupt-'));
    try {
      mkdirSync(join(root, '.youcoded'), { recursive: true });
      writeFileSync(join(root, '.youcoded', 'artifacts.json'), '{ this is not json');
      const [r] = await appendVersionsDirect(root, sample.projectId, sample.name, [{
        path: 'a.md', kind: 'internal', absolutePath: null,
        sessionId: 's', type: 'create', author: 'agent',
      }]);
      expect(r.committed).toBe(true);
      const sidecar = await readSidecar(root) as ProjectSidecar;
      expect(sidecar.artifacts.map((x) => x.path)).toEqual(['a.md']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Same-millisecond CAS ABA: needs both writes inside one millisecond, hence 60 iterations. A failure means
  // a writer's updatedAt does not advance past what it read. appendVersionsDirect: the path a second process
  // takes (appendVersion coalesces).
  it('concurrent appends never lose a record (same-millisecond CAS)', async () => {
    for (let i = 0; i < 60; i++) {
      const root = mkdtempSync(join(tmpdir(), 'as-aba-'));
      await appendVersion(root, sample.projectId, sample.name, {
        path: 'a.md', kind: 'internal', absolutePath: null,
        sessionId: 's', type: 'create', author: 'agent',
      });
      await Promise.all([
        appendVersionsDirect(root, sample.projectId, sample.name, [{
          path: 'b.md', kind: 'internal', absolutePath: null,
          sessionId: 's', type: 'create', author: 'agent',
        }]),
        appendVersionsDirect(root, sample.projectId, sample.name, [{
          path: 'c.md', kind: 'internal', absolutePath: null,
          sessionId: 's', type: 'create', author: 'agent',
        }]),
      ]);
      const s = await readSidecar(root) as ProjectSidecar;
      expect(s.artifacts.map((a) => a.path).sort()).toEqual(['a.md', 'b.md', 'c.md']);
      // 60 iterations x every run x CI — clean up rather than leak temp dirs.
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The tracker calls appendVersion once per replayed tool call (~1,000 in a long session); callers in one
  // process coalesce into one read and write per drain, or main runs out of memory.
  describe('burst coalescing', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('applies a burst of concurrent appends in a handful of read/write cycles, all committed', async () => {
      const N = 300;
      const readSpy = vi.spyOn(fsPromises, 'readFile');
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) => appendVersion(projectRoot, sample.projectId, sample.name, {
          path: `docs/f${i % 50}.md`, kind: 'internal', absolutePath: null,
          sessionId: 'sess-burst', type: i % 2 ? 'edit' : 'create', author: 'agent',
          toolUseId: `toolu_${i}`,
        }))
      );
      expect(results.every((r) => r.committed && r.artifactId)).toBe(true);
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts).toHaveLength(50);
      expect(sidecar.artifacts.reduce((n, a) => n + a.versions.length, 0)).toBe(N);
      // The old code read the sidecar N times (plus N CAS re-reads). Batching
      // brings it to a few — the first call drains alone, the rest land in
      // one or two follow-up batches. Bound generously; the point is "not N".
      const sidecarReads = readSpy.mock.calls.filter((c) => String(c[0]).endsWith('artifacts.json')).length;
      expect(sidecarReads).toBeLessThan(N / 10);
    });

    it('a rejected batch rejects every caller in it and the queue keeps working afterwards', async () => {
      // Append now reuses the shared parsed copy and skips the read when the file is absent: give it a
      // real file and a cold cache so the injected read failure is actually hit.
      await appendVersion(projectRoot, sample.projectId, sample.name, { path: 'seed.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
      _resetSidecarCacheForTests();
      const spy = vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
      const p1 = appendVersion(projectRoot, sample.projectId, sample.name, {
        path: 'x.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent',
      });
      await expect(p1).rejects.toThrow('EIO');
      spy.mockRestore();
      const r2 = await appendVersion(projectRoot, sample.projectId, sample.name, {
        path: 'y.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent',
      });
      expect(r2.committed).toBe(true);
    });
  });

  // Re-opening a conversation replays every tool call, so appends dedupe on (sessionId, toolUseId).
  describe('replay dedupe by (sessionId, toolUseId)', () => {
    const base = {
      path: 'docs/plan.md', kind: 'internal' as const, absolutePath: null,
      sessionId: 'sess-1', type: 'edit' as const, author: 'agent' as const,
    };

    it('the same tool call appended twice yields ONE version and leaves the file byte-identical', async () => {
      const first = await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_A' });
      const bytes = readFileSync(join(projectRoot, '.youcoded/artifacts.json'), 'utf8');
      const again = await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_A' });
      expect(again).toEqual({ committed: true, artifactId: first.artifactId, deduped: true });
      expect(readFileSync(join(projectRoot, '.youcoded/artifacts.json'), 'utf8')).toBe(bytes);
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts[0].versions).toHaveLength(1);
      expect(sidecar.artifacts[0].versions[0].toolUseId).toBe('toolu_A');
    });

    it('a different tool call on the same file is a new version; the same id in another session is too', async () => {
      await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_A' });
      await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_B' });
      await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, sessionId: 'sess-2', toolUseId: 'toolu_A' });
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts[0].versions).toHaveLength(3);
    });

    it('a duplicate inside one batch is deduped against the version appended earlier in that batch', async () => {
      const [r1, r2] = await Promise.all([
        appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_A' }),
        appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_A' }),
      ]);
      expect(r1.artifactId).toBe(r2.artifactId);
      expect([r1.deduped, r2.deduped].filter(Boolean)).toHaveLength(1);
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts[0].versions).toHaveLength(1);
    });

    it('stamps the conversation id when the caller knows it, and omits it otherwise', async () => {
      await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_C', conversationId: 'claude-X' });
      await appendVersion(projectRoot, sample.projectId, sample.name, { ...base, toolUseId: 'toolu_D' });
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts[0].versions[0].conversationId).toBe('claude-X');
      expect(sidecar.artifacts[0].versions[1]).not.toHaveProperty('conversationId');
    });

    it('callers with no toolUseId keep the old always-append behaviour', async () => {
      await appendVersion(projectRoot, sample.projectId, sample.name, base);
      await appendVersion(projectRoot, sample.projectId, sample.name, base);
      const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
      expect(sidecar.artifacts[0].versions).toHaveLength(2);
      expect(sidecar.artifacts[0].versions[0]).not.toHaveProperty('toolUseId');
    });
  });

  // The invariant the fix rests on, asserted directly: a committed write always
  // leaves a token strictly greater than the one the writer read. Without this,
  // a concurrent reader holding the old token passes CAS on stale data.
  it('a committed write always advances updatedAt past the expected token', async () => {
    await appendVersion(projectRoot, sample.projectId, sample.name, {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    const before = (await readSidecar(projectRoot)) as ProjectSidecar;
    // Same-millisecond write: hand back a timestamp that has NOT moved.
    const next = { ...before, updatedAt: before.updatedAt };
    const res = await writeSidecar(projectRoot, before.updatedAt, next);
    expect(res.committed).toBe(true);
    const after = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(after.updatedAt > before.updatedAt).toBe(true);
    // The in-memory object the caller still holds matches disk.
    expect(next.updatedAt).toBe(after.updatedAt);
  });
});

describe('appendVersion — read semantics + artifact id', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-read-sem-'));
  });

  it('returns the artifact id (new and existing records)', async () => {
    const first = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    expect(first.artifactId).toBeTruthy();
    const second = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'edit', author: 'agent',
    });
    // Same record → same id (this id feeds the artifacts:changed broadcast the
    // edit-conflict banner matches on).
    expect(second.artifactId).toBe(first.artifactId);
  });

  it("a 'read' version does NOT bump lastModified on an existing record", async () => {
    await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'edit', author: 'agent',
    });
    const before = (await readSidecar(projectRoot)) as ProjectSidecar;
    const stamp = before.artifacts[0].lastModified;
    await new Promise((r) => setTimeout(r, 5));
    await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's2', type: 'read', author: 'user',
    });
    const after = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(after.artifacts[0].lastModified).toBe(stamp);   // unchanged — a view is not a modification
    expect(after.artifacts[0].versions).toHaveLength(2);   // the read IS still recorded
  });

  it("a 'delivered' version does NOT bump lastModified on an existing record", async () => {
    // Delivering an old file is not a modification: it must not jump to "recently modified".
    await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'edit', author: 'agent',
    });
    const before = (await readSidecar(projectRoot)) as ProjectSidecar;
    const stamp = before.artifacts[0].lastModified;
    await new Promise((r) => setTimeout(r, 5));
    await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's2', type: 'delivered', author: 'agent', toolUseId: 'toolu_d',
    });
    const after = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(after.artifacts[0].lastModified).toBe(stamp);
    expect(after.artifacts[0].versions.at(-1)?.type).toBe('delivered');
  });

  it('two outside files with the same name are two records, each found by its own location', async () => {
    // External records store only the file NAME in `path`; matching on it made a click on
    // /docs/b/REPORT.md add a version to an older /tmp/a/REPORT.md record and never record
    // the clicked file, so the chat pill could not open it.
    const old = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'REPORT.md', kind: 'external', absolutePath: '/tmp/a/REPORT.md',
      sessionId: 's', type: 'read', author: 'user',
    });
    const clicked = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'REPORT.md', kind: 'external', absolutePath: '/docs/b/REPORT.md',
      sessionId: 's2', type: 'read', author: 'user',
    });
    expect(clicked.artifactId).not.toBe(old.artifactId);
    const again = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'REPORT.md', kind: 'external', absolutePath: '/tmp/a/REPORT.md',
      sessionId: 's3', type: 'read', author: 'user',
    });
    expect(again.artifactId).toBe(old.artifactId);
    const after = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(after.artifacts.map((a) => a.absolutePath).sort()).toEqual(['/docs/b/REPORT.md', '/tmp/a/REPORT.md']);
    expect(after.artifacts.find((a) => a.id === old.artifactId)?.versions).toHaveLength(2);
  });

  it('a replayed ../ write lands on the record already repaired to its full location', async () => {
    // repairRelativeExternals rewrites "../x/play.html" to its absolute form on launch; a reopened
    // conversation then replays the relative path, which must not make a second copy of the file.
    const full = join(projectRoot, '..', 'x', 'play.html');
    const repaired = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'play.html', kind: 'external', absolutePath: full,
      sessionId: 's', type: 'create', author: 'agent', toolUseId: 'toolu_1',
    });
    const replay = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'play.html', kind: 'external', absolutePath: '../x/play.html',
      sessionId: 's', type: 'create', author: 'agent', toolUseId: 'toolu_1',
    });
    expect(replay).toMatchObject({ artifactId: repaired.artifactId, deduped: true });
    expect(((await readSidecar(projectRoot)) as ProjectSidecar).artifacts).toHaveLength(1);
  });

  it('an internal file and an outside file with the same name stay separate', async () => {
    const inside = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'REPORT.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    const outside = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'REPORT.md', kind: 'external', absolutePath: '/docs/b/REPORT.md',
      sessionId: 's', type: 'read', author: 'user',
    });
    expect(outside.artifactId).not.toBe(inside.artifactId);
  });
});

describe('removeArtifactRecord', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-remove-'));
  });

  it('removes the tracking record (never touches disk files)', async () => {
    const { artifactId } = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    const res = await removeArtifactRecord(projectRoot, artifactId!);
    expect(res.ok).toBe(true);
    const sidecar = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(sidecar.artifacts).toHaveLength(0);
  });

  it('reports artifact-not-found for unknown ids', async () => {
    await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'a.md', kind: 'internal', absolutePath: null,
      sessionId: 's', type: 'create', author: 'agent',
    });
    const res = await removeArtifactRecord(projectRoot, 'nope');
    expect(res).toEqual({ ok: false, error: 'artifact-not-found' });
  });
});

describe('runSidecarMigration', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-migrate-'));
    mkdirSync(join(projectRoot, '.youcoded'), { recursive: true });
  });
  afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

  const legacy = () => ({
    $schema: SIDECAR_SCHEMA_VERSION, projectId: 'p', name: 'proj',
    createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z',
    artifacts: [{
      id: 'art_A', path: 'play.html', kind: 'external' as const,
      absolutePath: 'flappy-bird/play.html',
      lastModified: '2026-08-13T00:00:00.000Z', status: 'active' as const,
      versions: [], comments: [], tags: [],
    }],
    manualExcludes: [], manualIncludes: [],
  });

  it('repairs relative externals and is a no-op on the second call', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);

    // ROADMAP L598: a repair that rewrites artifact history must announce
    // exactly what it rewrote and where the backup is — it is the only
    // detector for a repair that over-reclassifies.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await runSidecarMigration(projectRoot);
    expect(first).toMatchObject({ migrated: true, reclassified: 1, merged: 0 });
    const said = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    warn.mockRestore();
    expect(said).toContain('1 record(s) reclassified');
    expect(said).toContain('flappy-bird/play.html -> flappy-bird/play.html');
    expect(said).toContain('.pre-migration.bak');

    const after = await readSidecar(projectRoot) as ProjectSidecar;
    expect(after.artifacts[0]).toMatchObject({
      path: 'flappy-bird/play.html', kind: 'internal', absolutePath: null,
    });

    // Same process and root: the memo short-circuits before readSidecar. This pins only that repeat calls do
    // not re-scan; the next test covers the real run-once gate.
    const second = await runSidecarMigration(projectRoot);
    expect(second).toMatchObject({ migrated: false, reclassified: 0 });
    const unchanged = await readSidecar(projectRoot) as ProjectSidecar;
    expect(unchanged.updatedAt).toBe(after.updatedAt);   // it did not rewrite
  });

  // A cold memo (vi.resetModules) against an already-repaired sidecar must not rewrite it: relying on the
  // memo would miss a peer's new record, rewriting always would rewrite on every LIST_SESSION.
  it('declines to rewrite an already-repaired sidecar even with a cold memo', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);
    await runSidecarMigration(projectRoot);
    const after = await readSidecar(projectRoot) as ProjectSidecar;

    vi.resetModules();
    const fresh = await import('../../src/main/artifacts/artifact-store');
    const second = await fresh.runSidecarMigration(projectRoot);
    expect(second).toEqual({ migrated: false, reclassified: 0, merged: 0 });

    const unchanged = await readSidecar(projectRoot) as ProjectSidecar;
    expect(unchanged.updatedAt).toBe(after.updatedAt);   // genuinely declined to rewrite
  });

  it('does not write, or back up, a sidecar with nothing to repair', async () => {
    const clean = legacy();
    clean.artifacts[0] = { ...clean.artifacts[0], kind: 'internal' as any, absolutePath: null as unknown as string };
    await writeSidecar(projectRoot, null, clean as any);

    const res = await runSidecarMigration(projectRoot);
    expect(res.migrated).toBe(false);
    expect(readdirSync(join(projectRoot, '.youcoded')).filter((f) => f.includes('.bak'))).toHaveLength(0);
  });

  // The backup has a fixed name and holds the exact pre-migration bytes, so it can restore. The live bytes
  // must differ from them, or a migration that did nothing would pass.
  it('backs the sidecar up under a fixed name before rewriting it', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);
    const sidecarPath = join(projectRoot, '.youcoded/artifacts.json');
    const preMigrationBytes = readFileSync(sidecarPath, 'utf8');

    await runSidecarMigration(projectRoot);

    const backups = readdirSync(join(projectRoot, '.youcoded'))
      .filter((f) => f.startsWith('artifacts.json.pre-migration'));
    expect(backups).toEqual(['artifacts.json.pre-migration.bak']);

    const backupPath = join(projectRoot, '.youcoded/artifacts.json.pre-migration.bak');
    expect(readFileSync(backupPath, 'utf8')).toBe(preMigrationBytes);
    expect(readFileSync(sidecarPath, 'utf8')).not.toBe(preMigrationBytes);
  });

  // The backup protects the OLDEST copy (COPYFILE_EXCL): a retry or second window must not clobber it.
  it('never overwrites an existing backup', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);
    const backupPath = join(projectRoot, '.youcoded/artifacts.json.pre-migration.bak');
    writeFileSync(backupPath, 'SENTINEL-PRE-EXISTING-BACKUP');

    const res = await runSidecarMigration(projectRoot);
    expect(res.migrated).toBe(true);   // migration itself still proceeds
    expect(readFileSync(backupPath, 'utf8')).toBe('SENTINEL-PRE-EXISTING-BACKUP');
  });

  // runSidecarMigration runs inside read handlers (LIST_SESSION, LIST_PROJECT, LIST_ALL_FILES) and the Files
  // tab has no .catch: it never throws (ENOSPC, EPERM …), reports nothing migrated, and does not retry.
  it('resolves to the NOTHING result — never throws — when the backup copy fails unexpectedly', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);

    const copySpy = vi.spyOn(fsPromises, 'copyFile').mockRejectedValueOnce(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    );

    await expect(runSidecarMigration(projectRoot)).resolves.toEqual({
      migrated: false, reclassified: 0, merged: 0,
    });

    // The failed repair must not have committed a half-done rewrite.
    const after = await readSidecar(projectRoot) as ProjectSidecar;
    expect(after.artifacts[0].kind).toBe('external');

    // Memoized on failure too: a second call must not retry the same doomed
    // copyFile — it should short-circuit on the memo before reaching it.
    await runSidecarMigration(projectRoot);
    expect(copySpy).toHaveBeenCalledTimes(1);

    copySpy.mockRestore();
  });
});

describe('renameArtifact — guards against a relative absolutePath', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-rename-guard-'));
  });
  afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

  // A RELATIVE absolutePath must never reach fs.access/fs.rename, which resolve it against the process cwd:
  // a real write outside the project.
  it('refuses to rename an external record whose absolutePath is a relative string', async () => {
    const { artifactId } = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'play.html', kind: 'external', absolutePath: 'flappy-bird/play.html',
      sessionId: 's', type: 'create', author: 'agent',
    });

    const accessSpy = vi.spyOn(fsPromises, 'access');
    const renameSpy = vi.spyOn(fsPromises, 'rename');

    const result = await renameArtifact(projectRoot, artifactId!, 'renamed');

    expect(result).toEqual({ ok: false, error: 'no-path' });
    // Neither the collision check nor the actual rename may touch the
    // filesystem with a path built from the unguarded relative string.
    expect(accessSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();

    // The record itself must be untouched.
    const sidecar = await readSidecar(projectRoot) as ProjectSidecar;
    expect(sidecar.artifacts[0].absolutePath).toBe('flappy-bird/play.html');

    accessSpy.mockRestore();
    renameSpy.mockRestore();
  });

  // Sanity check that the guard doesn't over-fire: a genuinely absolute
  // external path still renames normally.
  it('still renames an external record with a genuinely absolute absolutePath', async () => {
    const filePath = join(projectRoot, 'outside.txt');
    writeFileSync(filePath, 'hello');
    const { artifactId } = await appendVersion(projectRoot, 'p1', 'proj', {
      path: 'outside.txt', kind: 'external', absolutePath: filePath,
      sessionId: 's', type: 'create', author: 'agent',
    });

    const result = await renameArtifact(projectRoot, artifactId!, 'renamed-outside');
    expect(result.ok).toBe(true);

    const sidecar = await readSidecar(projectRoot) as ProjectSidecar;
    expect(sidecar.artifacts[0].absolutePath).toBe(join(projectRoot, 'renamed-outside.txt').replace(/\\/g, '/'));
  });
});

// The CAS check reads the on-disk timestamp without parsing the file (see sidecar-cache.test.ts).
describe('writeSidecar — CAS check reads the timestamp without parsing the file', () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'as-cas-probe-'));
    mkdirSync(join(projectRoot, '.youcoded'));
    writeFileSync(join(projectRoot, '.youcoded', 'artifacts.json'), JSON.stringify(sample, null, 2));
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(projectRoot, { recursive: true, force: true }); });

  it('commits a matching write with ZERO JSON.parse calls on the CAS path', async () => {
    const cur = (await readSidecar(projectRoot)) as ProjectSidecar;
    const parse = vi.spyOn(JSON, 'parse');
    const res = await writeSidecar(projectRoot, cur.updatedAt, cur);
    expect(res.committed).toBe(true);
    expect(parse).not.toHaveBeenCalled();
  });

  it('still rejects a stale token', async () => {
    const cur = (await readSidecar(projectRoot)) as ProjectSidecar;
    const res = await writeSidecar(projectRoot, '2000-01-01T00:00:00.000Z', cur);
    expect(res.committed).toBe(false);
  });
});

// Files written through `../` are repaired only inside a project folder and outside the deny list; the rest
// stay refused.
describe('repairRelativeExternals', () => {
  let parent: string;
  let projectRoot: string;
  let sibling: string;
  beforeEach(() => {
    // `parent` stands in for home: only folders strictly below it can vouch for a `../` record.
    parent = mkdtempSync(join(tmpdir(), 'as-dotdot-'));
    projectRoot = join(parent, 'proj');
    sibling = join(parent, 'notes');
    mkdirSync(join(projectRoot, '.youcoded'), { recursive: true });
    mkdirSync(join(sibling, '.ssh'), { recursive: true });
    writeFileSync(join(sibling, 'plan.md'), 'plan');
    writeFileSync(join(sibling, '.ssh', 'id_rsa'), 'PRIVATE');
    mkdirSync(join(projectRoot, 'sub'), { recursive: true });
    writeFileSync(join(projectRoot, 'here.md'), 'here');
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }));

  const rec = (id: string, rel: string) => ({
    id, path: rel.split('/').pop()!, kind: 'external' as const, absolutePath: rel,
    lastModified: '2026-08-13T00:00:00.000Z', status: 'active' as const, versions: [], comments: [], tags: [],
  });
  const sidecarOf = (...artifacts: any[]) => ({
    $schema: SIDECAR_SCHEMA_VERSION, projectId: 'p', name: 'proj',
    createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z',
    artifacts, manualExcludes: [], manualIncludes: [],
  }) as any;

  it('gives a ../ file in a saved project folder its real absolute path', async () => {
    const { sidecar, repaired } = await repairRelativeExternals(sidecarOf(rec('a', '../notes/plan.md')), projectRoot, [sibling], parent);
    expect(repaired).toHaveLength(1);
    expect(sidecar.artifacts[0].kind).toBe('external');
    expect(sidecar.artifacts[0].absolutePath).toMatch(/\/notes\/plan\.md$/);
    expect(sidecar.artifacts[0].path).toBe('plan.md');
  });

  it('makes a ../ path that lands back inside the project internal', async () => {
    const { sidecar } = await repairRelativeExternals(sidecarOf(rec('a', 'sub/../here.md')), projectRoot, [], parent);
    expect(sidecar.artifacts[0]).toMatchObject({ kind: 'internal', path: 'here.md', absolutePath: null });
  });

  it('leaves a ../ file outside every project folder untouched', async () => {
    const input = sidecarOf(rec('a', '../notes/plan.md'));
    const { sidecar, repaired } = await repairRelativeExternals(input, projectRoot, [], parent);
    expect(repaired).toEqual([]);
    expect(sidecar.artifacts[0]).toEqual(input.artifacts[0]);
  });

  it('re-runs the repair when the saved-folder list changes, not only once per launch', async () => {
    // The "repair done" memo is keyed on the saved-folder list, so saving a folder mid-session repairs its
    // `../` files.
    await writeSidecar(projectRoot, null, sidecarOf(rec('a', '../notes/plan.md')));
    let saved: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await runSidecarMigration(projectRoot, () => saved, parent)).toMatchObject({ migrated: false });
      saved = [sibling];
      expect(await runSidecarMigration(projectRoot, () => saved, parent)).toMatchObject({ migrated: true });
    } finally { warn.mockRestore(); }
    const after = await readSidecar(projectRoot) as ProjectSidecar;
    expect(after.artifacts[0].absolutePath).toMatch(/\/notes\/plan\.md$/);
  });

  it('never repairs a record because the HOME folder is saved as a project', async () => {
    writeFileSync(join(parent, '.git-credentials'), 'https://u:token@github.com');
    const input = sidecarOf(rec('a', '../notes/plan.md'), rec('b', '../.git-credentials'));
    const { repaired } = await repairRelativeExternals(input, projectRoot, [parent], parent);
    expect(repaired).toEqual([]);
  });

  it('never repairs a PLANTED record that points at a secret, even inside a saved folder', async () => {
    const input = sidecarOf(rec('evil', '../notes/.ssh/id_rsa'));
    const { sidecar, repaired } = await repairRelativeExternals(input, projectRoot, [sibling], parent);
    expect(repaired).toEqual([]);
    expect(sidecar.artifacts[0].absolutePath).toBe('../notes/.ssh/id_rsa');
  });
});

// Appends reuse the shared parsed copy and write compact JSON: the reuse must not hide outside changes or
// edit what readers hold, and the bytes must parse to the same data.
describe('appendVersion — shared parsed copy + compact file', () => {
  let projectRoot: string;
  const input = (p: string, extra: object = {}) => ({
    path: p, kind: 'internal' as const, absolutePath: null, sessionId: 's', type: 'edit' as const, author: 'agent' as const, ...extra,
  });
  beforeEach(() => { projectRoot = mkdtempSync(join(tmpdir(), 'as-shared-')); _resetSidecarCacheForTests(); });

  it('parses the file once across many append cycles', async () => {
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    const parse = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 5; i++) await appendVersion(projectRoot, 'p', 'n', input(`f${i}.md`));
    const bigParses = parse.mock.calls.filter(([t]) => typeof t === 'string' && t.length > 200).length;
    parse.mockRestore();
    expect(bigParses).toBe(0);
  });

  it('picks up a change made by another writer between appends', async () => {
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    const path = join(projectRoot, '.youcoded/artifacts.json');
    const onDisk = JSON.parse(readFileSync(path, 'utf8'));
    onDisk.artifacts.push({ id: 'EXT', path: 'external.md', kind: 'internal', absolutePath: null, lastModified: 'x', status: 'active', versions: [], comments: [], tags: [] });
    onDisk.updatedAt = new Date(Date.now() + 5000).toISOString();
    writeFileSync(path, JSON.stringify(onDisk));
    await appendVersion(projectRoot, 'p', 'n', input('b.md'));
    const after = JSON.parse(readFileSync(path, 'utf8'));
    expect(after.artifacts.map((a: any) => a.path).sort()).toEqual(['a.md', 'b.md', 'external.md']);
  });

  it('never edits the copy a reader is holding', async () => {
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    const held = (await readSidecarShared(projectRoot)) as ProjectSidecar;
    const before = JSON.stringify(held);
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    await appendVersion(projectRoot, 'p', 'n', input('c.md'));
    expect(JSON.stringify(held)).toBe(before);
  });

  it('writes compact JSON that reads back to the same data as the indented form', async () => {
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    await appendVersion(projectRoot, 'p', 'n', input('a.md'));
    const text = readFileSync(join(projectRoot, '.youcoded/artifacts.json'), 'utf8');
    expect(text).not.toMatch(/\n\s/);                       // no indentation
    const sc = (await readSidecar(projectRoot)) as ProjectSidecar;
    expect(sc.artifacts).toHaveLength(1);
    expect(sc.artifacts[0].versions).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(sc, null, 2))).toEqual(JSON.parse(text));
  });
});

// A writer from another process can replace the sidecar between our committed write and the
// stat that seeds the shared copy. Our object must never end up cached under THEIR file's stat.
describe('shared sidecar cache — a replace racing our seed', () => {
  let projectRoot: string;
  beforeEach(() => { projectRoot = mkdtempSync(join(tmpdir(), 'as-race-')); _resetSidecarCacheForTests(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('does not cache our content under the other writer\'s stat, and the next append still commits', async () => {
    await appendVersion(projectRoot, 'p', 'n', { path: 'a.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
    const file = join(projectRoot, '.youcoded/artifacts.json');
    const current = JSON.parse(readFileSync(file, 'utf8'));
    // The other process's version of the file: different content, newer token.
    const theirs = { ...current, updatedAt: new Date(Date.now() + 60_000).toISOString(), artifacts: [...current.artifacts, { ...current.artifacts[0], id: 'THEIRS', path: 'theirs.md' }] };
    // Replace the file right after our next write commits, before the seed's stat runs.
    const realRename = fsPromises.rename;
    let swapped = false;
    vi.spyOn(fsPromises, 'rename').mockImplementation(async (from: any, to: any) => {
      await realRename(from, to);
      if (!swapped && String(to).endsWith('artifacts.json')) {
        swapped = true;
        writeFileSync(file + '.theirs', JSON.stringify(theirs));
        await realRename(file + '.theirs', file);
      }
    });
    await appendVersion(projectRoot, 'p', 'n', { path: 'b.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
    vi.restoreAllMocks();
    // Readers must see what is on disk (theirs), not the object we wrote.
    const seen = (await readSidecarShared(projectRoot)) as ProjectSidecar;
    expect(seen.artifacts.some((a) => a.id === 'THEIRS')).toBe(true);
    // And appending again must work against the real file (not loop on a stale cache).
    const r = await appendVersion(projectRoot, 'p', 'n', { path: 'c.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
    expect(r.committed).toBe(true);
    expect(((await readSidecar(projectRoot)) as ProjectSidecar).artifacts.some((a) => a.path === 'c.md')).toBe(true);
  });

  it('a refused (CAS conflict) write drops the cached copy', async () => {
    await appendVersion(projectRoot, 'p', 'n', { path: 'a.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
    const cached = (await readSidecarShared(projectRoot)) as ProjectSidecar;
    const r = await writeSidecar(projectRoot, '1999-01-01T00:00:00.000Z', { ...cached });  // wrong token: refused
    expect(r.committed).toBe(false);
    const parse = vi.spyOn(JSON, 'parse');
    await readSidecarShared(projectRoot);
    expect(parse.mock.calls.some(([t]) => typeof t === 'string' && t.length > 100)).toBe(true); // had to re-read: nothing was cached
  });
});
