// The record of the files a chat made, read or was handed (.youcoded/artifacts.json), through the real store on real
// temp folders: recording and de-duplicating versions, never losing a record to a race, repairing and renaming outside
// files, and the shared parsed copy that keeps big projects from freezing the app.
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readSidecar, writeSidecar, appendVersion, appendVersionsDirect, removeArtifactRecord, runSidecarMigration, renameArtifact, repairRelativeExternals, readSidecarShared, _resetSidecarCacheForTests } from '../../src/main/artifacts/artifact-store';
import type { ProjectSidecar } from '../../src/shared/artifacts/types';
import { SIDECAR_SCHEMA_VERSION } from '../../src/shared/artifacts/types';
import sampleJson from '../../../shared-fixtures/artifacts/sample-sidecar.json';

// WHY cast: the JSON import widens `$schema`/`kind`/`status` to number/string, so it can't satisfy ProjectSidecar's literal unions.
const sample = sampleJson as unknown as ProjectSidecar;
// WHY: the 60-iteration concurrency loop does real fs work; bound the file explicitly under a loaded pool.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** An appendVersion input for an internal file; override only what a test cares about. */
const V = (path: string, o: Record<string, unknown> = {}) =>
  ({ path, kind: 'internal' as const, absolutePath: null, sessionId: 's', type: 'create' as const, author: 'agent' as const, ...o }) as any;
const ext = (path: string, absolutePath: string, o: Record<string, unknown> = {}) => V(path, { kind: 'external', absolutePath, type: 'read', author: 'user', ...o });
const SC = (root: string) => join(root, '.youcoded/artifacts.json');
const get = async (root: string) => (await readSidecar(root)) as ProjectSidecar;

let projectRoot: string;
const roots: string[] = [];
const fresh = (tag: string) => { const r = mkdtempSync(join(tmpdir(), `as-${tag}-`)); roots.push(r); return r; };
const add = (v: Record<string, unknown>) => appendVersion(projectRoot, sample.projectId, sample.name, v as any);
beforeEach(() => { projectRoot = fresh('main'); _resetSidecarCacheForTests(); });
afterEach(() => { vi.restoreAllMocks(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 3 }); });

describe('reading and writing the record file', () => {
  it('a missing file reads as nothing, a good one parses, a broken one is reported and backed up', async () => {
    mkdirSync(join(projectRoot, '.youcoded'));
    expect(await readSidecar(projectRoot)).toBeNull();
    writeFileSync(SC(projectRoot), JSON.stringify(sample));
    expect(await get(projectRoot)).toMatchObject({ projectId: '01HXAB000000000000000000' });
    expect((await get(projectRoot)).artifacts).toHaveLength(1);
    writeFileSync(SC(projectRoot), '{ not valid json');
    expect(await readSidecar(projectRoot)).toEqual({ corrupted: true });
    expect(readdirSync(join(projectRoot, '.youcoded')).some((f) => f.startsWith('artifacts.json.bak.'))).toBe(true);
  });

  it('a write is refused when its expected stamp is stale, and a committed write always moves the stamp forward', async () => {
    expect((await writeSidecar(projectRoot, null, { ...sample, updatedAt: '2026-05-21T15:00:00.000Z' })).committed).toBe(true);
    expect(await readSidecar(projectRoot)).toMatchObject({ projectId: sample.projectId });
    expect((await writeSidecar(projectRoot, '2026-01-01T00:00:00.000Z', { ...sample })).committed).toBe(false);
    // Same-millisecond write: hand back a stamp that has NOT moved. A stale reader must not slip through the next check.
    const before = await get(projectRoot);
    const next = { ...before, updatedAt: before.updatedAt };
    expect((await writeSidecar(projectRoot, before.updatedAt, next)).committed).toBe(true);
    const after = await get(projectRoot);
    expect(after.updatedAt > before.updatedAt).toBe(true);
    expect(next.updatedAt).toBe(after.updatedAt);   // the object the caller still holds matches disk
  });

  it('the stale-stamp check reads one timestamp without unpacking the whole file', async () => {
    mkdirSync(join(projectRoot, '.youcoded'));
    writeFileSync(SC(projectRoot), JSON.stringify(sample, null, 2));
    const cur = await get(projectRoot);
    const parse = vi.spyOn(JSON, 'parse');
    expect((await writeSidecar(projectRoot, cur.updatedAt, cur)).committed).toBe(true);
    expect(parse).not.toHaveBeenCalled();
  });
});

describe('recording a version of a file', () => {
  it('a new path makes a record, a seen path gains a version, and the same id comes back each time', async () => {
    const first = await add(V('docs/x.md'));
    expect(first.artifactId).toBeTruthy();
    const second = await add(V('docs/x.md', { type: 'edit' }));
    expect(second.artifactId).toBe(first.artifactId);   // feeds the artifacts:changed broadcast the edit-conflict banner matches on
    const sc = await get(projectRoot);
    expect(sc.artifacts).toHaveLength(1);
    expect(sc.artifacts[0].versions).toHaveLength(2);
  });

  it.each([['read', 'user'], ['delivered', 'agent']] as const)("a '%s' version is kept but does not make the file look recently modified", async (type, author) => {
    await add(V('a.md', { type: 'edit' }));
    const stamp = (await get(projectRoot)).artifacts[0].lastModified;
    // WHY a faked clock, not a real 5 ms sleep: the clock must have moved on so a wrongly bumped lastModified would differ.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    try {
      await add(V('a.md', { sessionId: 's2', type, author, ...(type === 'delivered' ? { toolUseId: 'toolu_d' } : {}) }));
    } finally { vi.useRealTimers(); }
    const a = (await get(projectRoot)).artifacts[0];
    expect(a.lastModified).toBe(stamp);
    expect(a.versions).toHaveLength(2);
    expect(a.versions.at(-1)?.type).toBe(type);
  });

  it('same-named files stay apart by location: two outside files, and an inside file versus an outside one', async () => {
    // External records store only the file NAME in `path`; matching on it once added a version to the wrong file.
    const old = await add(ext('REPORT.md', '/tmp/a/REPORT.md'));
    const clicked = await add(ext('REPORT.md', '/docs/b/REPORT.md', { sessionId: 's2' }));
    expect(clicked.artifactId).not.toBe(old.artifactId);
    expect((await add(ext('REPORT.md', '/tmp/a/REPORT.md', { sessionId: 's3' }))).artifactId).toBe(old.artifactId);
    const inside = await add(V('REPORT.md'));
    expect(inside.artifactId).not.toBe(old.artifactId);
    expect(inside.artifactId).not.toBe(clicked.artifactId);
    const sc = await get(projectRoot);
    expect(sc.artifacts.find((a) => a.id === old.artifactId)?.versions).toHaveLength(2);
    expect(sc.artifacts.filter((a) => a.absolutePath).map((a) => a.absolutePath).sort()).toEqual(['/docs/b/REPORT.md', '/tmp/a/REPORT.md']);
  });

  it('a replayed ../ write lands on the record already repaired to its full location', async () => {
    const repaired = await add(ext('play.html', join(projectRoot, '..', 'x', 'play.html'), { type: 'create', author: 'agent', toolUseId: 'toolu_1' }));
    const replay = await add(ext('play.html', '../x/play.html', { type: 'create', author: 'agent', toolUseId: 'toolu_1' }));
    expect(replay).toMatchObject({ artifactId: repaired.artifactId, deduped: true });
    expect((await get(projectRoot)).artifacts).toHaveLength(1);
  });

  describe('re-opening a conversation replays every tool call', () => {
    const base = V('docs/plan.md', { sessionId: 'sess-1', type: 'edit' });

    it('the same tool call twice is ONE version and leaves the file byte-identical; another call or another session is a new one', async () => {
      const first = await add({ ...base, toolUseId: 'toolu_A' });
      const bytes = readFileSync(SC(projectRoot), 'utf8');
      expect(await add({ ...base, toolUseId: 'toolu_A' })).toEqual({ committed: true, artifactId: first.artifactId, deduped: true });
      expect(readFileSync(SC(projectRoot), 'utf8')).toBe(bytes);
      expect((await get(projectRoot)).artifacts[0].versions[0].toolUseId).toBe('toolu_A');
      await add({ ...base, toolUseId: 'toolu_B' });
      await add({ ...base, sessionId: 'sess-2', toolUseId: 'toolu_A' });
      expect((await get(projectRoot)).artifacts[0].versions).toHaveLength(3);
    });

    it('a duplicate inside one batch is deduped against the version appended earlier in it', async () => {
      const [r1, r2] = await Promise.all([add({ ...base, toolUseId: 'toolu_A' }), add({ ...base, toolUseId: 'toolu_A' })]);
      expect(r1.artifactId).toBe(r2.artifactId);
      expect([r1.deduped, r2.deduped].filter(Boolean)).toHaveLength(1);
      expect((await get(projectRoot)).artifacts[0].versions).toHaveLength(1);
    });

    it('callers with no tool id always append; the conversation id is stamped only when known', async () => {
      await add(base);
      await add(base);
      let vs = (await get(projectRoot)).artifacts[0].versions;
      expect(vs).toHaveLength(2);
      expect(vs[0]).not.toHaveProperty('toolUseId');
      await add({ ...base, toolUseId: 'toolu_C', conversationId: 'claude-X' });
      await add({ ...base, toolUseId: 'toolu_D' });
      vs = (await get(projectRoot)).artifacts[0].versions;
      expect(vs[2].conversationId).toBe('claude-X');
      expect(vs[3]).not.toHaveProperty('conversationId');
    });
  });

  it('removing a record forgets it without touching disk files, and an unknown id says so', async () => {
    writeFileSync(join(projectRoot, 'a.md'), 'keep me');
    const { artifactId } = await add(V('a.md'));
    expect(await removeArtifactRecord(projectRoot, 'nope')).toEqual({ ok: false, error: 'artifact-not-found' });
    expect((await removeArtifactRecord(projectRoot, artifactId!)).ok).toBe(true);
    expect((await get(projectRoot)).artifacts).toHaveLength(0);
    expect(readFileSync(join(projectRoot, 'a.md'), 'utf8')).toBe('keep me');
  });
});

describe('two writers at once never lose a record', () => {
  it('concurrent appends all land, including two FIRST-EVER writes from separate instances and a corrupt file being replaced', async () => {
    await add(V('a.md'));
    await Promise.all([add(V('b.md')), add(V('c.md'))]);
    expect((await get(projectRoot)).artifacts).toHaveLength(3);
    // appendVersionsDirect, not appendVersion (which coalesces same-process callers): a second YouCoded instance still races here.
    for (let i = 0; i < 3; i++) {
      const root = fresh('create-race');
      const [a, b] = await Promise.all([
        appendVersionsDirect(root, sample.projectId, sample.name, [V('a.md')]),
        appendVersionsDirect(root, sample.projectId, sample.name, [V('b.md')]),
      ]);
      expect([a[0].committed, b[0].committed]).toEqual([true, true]);
      expect((await get(root)).artifacts.map((x) => x.path).sort()).toEqual(['a.md', 'b.md']);
    }
    // Corruption recovery deliberately overwrites what is on disk, so the must-not-exist rule must not catch it.
    const bad = fresh('corrupt');
    mkdirSync(join(bad, '.youcoded'), { recursive: true });
    writeFileSync(SC(bad), '{ this is not json');
    expect((await appendVersionsDirect(bad, sample.projectId, sample.name, [V('a.md')]))[0].committed).toBe(true);
    expect((await get(bad)).artifacts.map((x) => x.path)).toEqual(['a.md']);
  });

  // WHY: a same-millisecond CAS ABA once lost a record (needs both writes inside one ms); 60 iterations make it fail every run.
  it('same-millisecond concurrent appends never lose a record', async () => {
    for (let i = 0; i < 60; i++) {
      const root = fresh('aba');
      await appendVersion(root, sample.projectId, sample.name, V('a.md'));
      await Promise.all([
        appendVersionsDirect(root, sample.projectId, sample.name, [V('b.md')]),
        appendVersionsDirect(root, sample.projectId, sample.name, [V('c.md')]),
      ]);
      expect((await get(root)).artifacts.map((a) => a.path).sort()).toEqual(['a.md', 'b.md', 'c.md']);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // WHY: the tracker fires one append per replayed tool call (~1,000 for a long session); each used to parse and rewrite the whole file.
  it('a burst of 300 appends is applied in a handful of read/write cycles, and a failed batch rejects its callers but not the queue', async () => {
    const N = 300;
    const readSpy = vi.spyOn(fsPromises, 'readFile');
    const results = await Promise.all(Array.from({ length: N }, (_, i) =>
      add(V(`docs/f${i % 50}.md`, { sessionId: 'sess-burst', type: i % 2 ? 'edit' : 'create', toolUseId: `toolu_${i}` }))));
    expect(results.every((r) => r.committed && r.artifactId)).toBe(true);
    const sc = await get(projectRoot);
    expect(sc.artifacts).toHaveLength(50);
    expect(sc.artifacts.reduce((n, a) => n + a.versions.length, 0)).toBe(N);
    expect(readSpy.mock.calls.filter((c) => String(c[0]).endsWith('artifacts.json')).length).toBeLessThan(N / 10);   // "not N" is the point
    readSpy.mockRestore();

    _resetSidecarCacheForTests();   // a cold cache, so the injected read failure is actually hit
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await expect(add(V('x.md'))).rejects.toThrow('EIO');
    expect((await add(V('y.md'))).committed).toBe(true);
  });
});

describe('the one-time repair of outside files stored with a relative path', () => {
  const legacy = () => ({
    $schema: SIDECAR_SCHEMA_VERSION, projectId: 'p', name: 'proj',
    createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z',
    artifacts: [{ id: 'art_A', path: 'play.html', kind: 'external' as const, absolutePath: 'flappy-bird/play.html',
      lastModified: '2026-08-13T00:00:00.000Z', status: 'active' as const, versions: [], comments: [], tags: [] }],
    manualExcludes: [], manualIncludes: [],
  });
  const backups = () => readdirSync(join(projectRoot, '.youcoded')).filter((f) => f.includes('.bak'));

  it('repairs, announces it, backs the exact old bytes up under a fixed name, and does nothing the second time even with a cold memo', async () => {
    await writeSidecar(projectRoot, null, legacy() as any);
    const preBytes = readFileSync(SC(projectRoot), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await runSidecarMigration(projectRoot);
    const said = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    warn.mockRestore();
    expect(first).toMatchObject({ migrated: true, reclassified: 1, merged: 0 });
    // A repair that rewrites history must announce what it rewrote and where the backup is.
    expect(said).toContain('1 record(s) reclassified');
    expect(said).toContain('flappy-bird/play.html -> flappy-bird/play.html');
    expect(said).toContain('.pre-migration.bak');
    expect(backups().filter((f) => f.startsWith('artifacts.json.pre-migration'))).toEqual(['artifacts.json.pre-migration.bak']);
    expect(readFileSync(join(projectRoot, '.youcoded/artifacts.json.pre-migration.bak'), 'utf8')).toBe(preBytes);
    const after = await get(projectRoot);
    expect(after.artifacts[0]).toMatchObject({ path: 'flappy-bird/play.html', kind: 'internal', absolutePath: null });

    expect(await runSidecarMigration(projectRoot)).toMatchObject({ migrated: false, reclassified: 0 });
    // WHY: a brand-new empty memo means the repaired file on disk is what must decline (else every list call rewrites it).
    vi.resetModules();
    const cold = await import('../../src/main/artifacts/artifact-store');
    expect(await cold.runSidecarMigration(projectRoot)).toEqual({ migrated: false, reclassified: 0, merged: 0 });
    expect((await get(projectRoot)).updatedAt).toBe(after.updatedAt);
  });

  it('leaves a clean file alone, never overwrites an older backup, and never throws when the backup copy fails', async () => {
    const clean = legacy();
    clean.artifacts[0] = { ...clean.artifacts[0], kind: 'internal' as any, absolutePath: null as unknown as string };
    await writeSidecar(projectRoot, null, clean as any);
    expect((await runSidecarMigration(projectRoot)).migrated).toBe(false);
    expect(backups()).toHaveLength(0);

    // The backup is the only way back from a bad migration: a retry must never clobber the OLDEST copy.
    const keep = fresh('keepbak');
    mkdirSync(join(keep, '.youcoded'));
    await writeSidecar(keep, null, legacy() as any);
    writeFileSync(join(keep, '.youcoded/artifacts.json.pre-migration.bak'), 'SENTINEL-PRE-EXISTING-BACKUP');
    expect((await runSidecarMigration(keep)).migrated).toBe(true);
    expect(readFileSync(join(keep, '.youcoded/artifacts.json.pre-migration.bak'), 'utf8')).toBe('SENTINEL-PRE-EXISTING-BACKUP');

    // WHY: it runs inside read-only list handlers with no .catch, so ENOSPC/EACCES must report "nothing migrated", not throw or retry.
    const bad = fresh('failbak');
    mkdirSync(join(bad, '.youcoded'));
    await writeSidecar(bad, null, legacy() as any);
    const copySpy = vi.spyOn(fsPromises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(runSidecarMigration(bad)).resolves.toEqual({ migrated: false, reclassified: 0, merged: 0 });
    expect((await get(bad)).artifacts[0].kind).toBe('external');   // no half-done rewrite
    await runSidecarMigration(bad);
    expect(copySpy).toHaveBeenCalledTimes(1);   // memoized on failure too
  });

  describe('files the agent wrote through ../', () => {
    let parent: string, sibling: string;
    beforeEach(() => {
      // `parent` stands in for the home folder: only folders strictly below home can vouch for a `../` record.
      parent = fresh('dotdot');
      projectRoot = join(parent, 'proj');
      sibling = join(parent, 'notes');
      mkdirSync(join(projectRoot, '.youcoded'), { recursive: true });
      mkdirSync(join(projectRoot, 'sub'), { recursive: true });
      mkdirSync(join(sibling, '.ssh'), { recursive: true });
      writeFileSync(join(sibling, 'plan.md'), 'plan');
      writeFileSync(join(sibling, '.ssh', 'id_rsa'), 'PRIVATE');
      writeFileSync(join(projectRoot, 'here.md'), 'here');
    });
    const rec = (id: string, rel: string) => ({ id, path: rel.split('/').pop()!, kind: 'external' as const, absolutePath: rel,
      lastModified: '2026-08-13T00:00:00.000Z', status: 'active' as const, versions: [], comments: [], tags: [] });
    const sidecarOf = (...artifacts: any[]) => ({ ...legacy(), artifacts }) as any;

    it('is repaired only inside a saved project folder: its real path, or internal when it lands back inside; the rest stays untouched', async () => {
      const ok = await repairRelativeExternals(sidecarOf(rec('a', '../notes/plan.md')), projectRoot, [sibling], parent);
      expect(ok.repaired).toHaveLength(1);
      expect(ok.sidecar.artifacts[0]).toMatchObject({ kind: 'external', path: 'plan.md' });
      expect(ok.sidecar.artifacts[0].absolutePath).toMatch(/\/notes\/plan\.md$/);
      expect((await repairRelativeExternals(sidecarOf(rec('a', 'sub/../here.md')), projectRoot, [], parent)).sidecar.artifacts[0])
        .toMatchObject({ kind: 'internal', path: 'here.md', absolutePath: null });
      const input = sidecarOf(rec('a', '../notes/plan.md'));
      const none = await repairRelativeExternals(input, projectRoot, [], parent);
      expect(none.repaired).toEqual([]);
      expect(none.sidecar.artifacts[0]).toEqual(input.artifacts[0]);
    });

    it('is retried when the saved-folder list changes, not only once per launch', async () => {
      await writeSidecar(projectRoot, null, sidecarOf(rec('a', '../notes/plan.md')));
      let saved: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await runSidecarMigration(projectRoot, () => saved, parent)).toMatchObject({ migrated: false });
      saved = [sibling];
      expect(await runSidecarMigration(projectRoot, () => saved, parent)).toMatchObject({ migrated: true });
      expect((await get(projectRoot)).artifacts[0].absolutePath).toMatch(/\/notes\/plan\.md$/);
    });

    it('never vouches for a secret: not because home is saved as a project, nor for a planted record inside a saved folder', async () => {
      writeFileSync(join(parent, '.git-credentials'), 'https://u:token@github.com');
      const home = await repairRelativeExternals(sidecarOf(rec('a', '../notes/plan.md'), rec('b', '../.git-credentials')), projectRoot, [parent], parent);
      expect(home.repaired).toEqual([]);
      const planted = await repairRelativeExternals(sidecarOf(rec('evil', '../notes/.ssh/id_rsa')), projectRoot, [sibling], parent);
      expect(planted.repaired).toEqual([]);
      expect(planted.sidecar.artifacts[0].absolutePath).toBe('../notes/.ssh/id_rsa');
    });
  });
});

describe('renaming a file from its record', () => {
  it('refuses an outside record whose path is relative, without touching the disk, but renames a genuinely absolute one', async () => {
    // WHY: a RELATIVE path must never reach fs.access/rename, which would resolve it against the process cwd (a mutation outside the project).
    const { artifactId } = await add(ext('play.html', 'flappy-bird/play.html', { type: 'create', author: 'agent' }));
    const accessSpy = vi.spyOn(fsPromises, 'access');
    const renameSpy = vi.spyOn(fsPromises, 'rename');
    expect(await renameArtifact(projectRoot, artifactId!, 'renamed')).toEqual({ ok: false, error: 'no-path' });
    expect(accessSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect((await get(projectRoot)).artifacts[0].absolutePath).toBe('flappy-bird/play.html');
    vi.restoreAllMocks();

    const filePath = join(projectRoot, 'outside.txt');
    writeFileSync(filePath, 'hello');
    const abs = await add(ext('outside.txt', filePath, { type: 'create', author: 'agent' }));
    expect((await renameArtifact(projectRoot, abs.artifactId!, 'renamed-outside')).ok).toBe(true);
    const moved = (await get(projectRoot)).artifacts.find((a) => a.id === abs.artifactId)!;
    expect(moved.absolutePath).toBe(join(projectRoot, 'renamed-outside.txt').replace(/\\/g, '/'));
  });
});

// WHY: appends reuse the shared parsed copy (a 27 MB file re-parsed per cycle froze the app); the reuse must never hide an outside
// change or edit what readers hold, and the bytes must still parse to the same data.
describe('the shared parsed copy', () => {
  it('parses the file once across many appends, picks up another writer\'s change, and never edits what a reader holds', async () => {
    await add(V('a.md', { type: 'edit' }));
    const parse = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 5; i++) await add(V(`f${i}.md`, { type: 'edit' }));
    expect(parse.mock.calls.filter(([t]) => typeof t === 'string' && t.length > 200)).toHaveLength(0);
    parse.mockRestore();

    const held = (await readSidecarShared(projectRoot)) as ProjectSidecar;
    const heldBefore = JSON.stringify(held);
    await add(V('a.md', { type: 'edit' }));
    expect(JSON.stringify(held)).toBe(heldBefore);

    const onDisk = JSON.parse(readFileSync(SC(projectRoot), 'utf8'));
    onDisk.artifacts.push({ id: 'EXT', path: 'external.md', kind: 'internal', absolutePath: null, lastModified: 'x', status: 'active', versions: [], comments: [], tags: [] });
    onDisk.updatedAt = new Date(Date.now() + 5000).toISOString();
    writeFileSync(SC(projectRoot), JSON.stringify(onDisk));
    await add(V('b.md', { type: 'edit' }));
    expect(JSON.parse(readFileSync(SC(projectRoot), 'utf8')).artifacts.map((a: any) => a.path)).toEqual(expect.arrayContaining(['a.md', 'b.md', 'external.md']));
  });

  it('writes compact JSON that reads back to the same data as the indented form', async () => {
    await add(V('a.md', { type: 'edit' }));
    await add(V('a.md', { type: 'edit' }));
    const text = readFileSync(SC(projectRoot), 'utf8');
    expect(text).not.toMatch(/\n\s/);
    const sc = await get(projectRoot);
    expect(sc.artifacts[0].versions).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(sc, null, 2))).toEqual(JSON.parse(text));
  });

  describe('another process replacing the file right after our write', () => {
    it('is not cached under their stat, and the next append still commits', async () => {
      await add(V('a.md'));
      const file = SC(projectRoot);
      const current = JSON.parse(readFileSync(file, 'utf8'));
      const theirs = { ...current, updatedAt: new Date(Date.now() + 60_000).toISOString(), artifacts: [...current.artifacts, { ...current.artifacts[0], id: 'THEIRS', path: 'theirs.md' }] };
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
      await add(V('b.md'));
      vi.restoreAllMocks();
      expect(((await readSidecarShared(projectRoot)) as ProjectSidecar).artifacts.some((a) => a.id === 'THEIRS')).toBe(true);
      expect((await add(V('c.md'))).committed).toBe(true);
      expect((await get(projectRoot)).artifacts.some((a) => a.path === 'c.md')).toBe(true);
    });

    it('a refused write drops the cached copy', async () => {
      await add(V('a.md'));
      const cached = (await readSidecarShared(projectRoot)) as ProjectSidecar;
      expect((await writeSidecar(projectRoot, '1999-01-01T00:00:00.000Z', { ...cached })).committed).toBe(false);
      const parse = vi.spyOn(JSON, 'parse');
      await readSidecarShared(projectRoot);
      expect(parse.mock.calls.some(([t]) => typeof t === 'string' && t.length > 100)).toBe(true);   // had to re-read: nothing was cached
    });
  });
});
