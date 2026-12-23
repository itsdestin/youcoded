// Renaming a file opened from a chat link (not in the record file), a change of capitals only, and
// what a refused rename says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, linkSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { appendVersion, readSidecar, renameArtifact } from '../../src/main/artifacts/artifact-store';
import { artifactReducer, initialArtifactState } from '../../src/renderer/state/artifact-tracker';

let tmp: string, root: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rename-found-'));
  root = join(tmp, 'proj');
  mkdirSync(join(root, 'docs'), { recursive: true });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

const track = async (rel: string) => (await appendVersion(root, 'p1', 'proj', { path: rel, kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' })).artifactId!;

describe('renaming a file that has no record', () => {
  it('renames it by its relative path, with no record file or record created', async () => {
    writeFileSync(join(root, 'docs', 'found.md'), 'hi');
    expect(await renameArtifact(root, 'docs/found.md', 'better')).toEqual({ ok: true, newPath: 'docs/better.md' });
    expect(readFileSync(join(root, 'docs', 'better.md'), 'utf8')).toBe('hi');
    expect(existsSync(join(root, '.youcoded'))).toBe(false);
  });

  it('also when the project has a record file that does not list it', async () => {
    await track('other.md');
    writeFileSync(join(root, 'found.md'), 'hi');
    expect(await renameArtifact(root, 'found.md', 'better')).toMatchObject({ ok: true });
    expect((await readSidecar(root) as any).artifacts).toHaveLength(1);
  });

  it('refuses a path outside the project, a protected file and an unknown id', async () => {
    writeFileSync(join(tmp, 'outside.txt'), 'x');
    expect(await renameArtifact(root, '../outside.txt', 'mine')).toEqual({ ok: false, error: 'artifact-not-found' });
    writeFileSync(join(root, '.env'), 'KEY=1');
    expect(await renameArtifact(root, '.env', 'shown')).toEqual({ ok: false, error: 'protected-path' });
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'x');
    expect(await renameArtifact(root, '.git/config', 'mine')).toEqual({ ok: false, error: 'protected-path' });
    expect(await renameArtifact(root, 'docs', 'folder')).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(await renameArtifact(root, 'nope.txt', 'x')).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(existsSync(join(tmp, 'outside.txt'))).toBe(true);
  });

  it('never takes another file’s name', async () => {
    writeFileSync(join(root, 'a.md'), 'a');
    writeFileSync(join(root, 'b.md'), 'b');
    expect(await renameArtifact(root, 'a.md', 'b')).toEqual({ ok: false, error: 'name-taken' });
    expect(readFileSync(join(root, 'b.md'), 'utf8')).toBe('b');
  });
});

describe('changing only the capitals', () => {
  it('is allowed when the "taken" name is the same file', async () => {
    const id = await track('notes.md');
    writeFileSync(join(root, 'notes.md'), 'n');
    // A Mac or Windows disk already shows the new spelling as existing, so the real rename is tested there.
    // Elsewhere, stand that up with a second name for the same file and let the rename behave as it does there.
    if (!existsSync(join(root, 'Notes.md'))) {
      linkSync(join(root, 'notes.md'), join(root, 'Notes.md'));
      const real = fsPromises.rename.bind(fsPromises);
      vi.spyOn(fsPromises, 'rename').mockImplementation(async (from: any, to: any) => {
        if (String(to).endsWith('Notes.md')) rmSync(String(to));
        return real(from, to);
      });
    }
    expect(await renameArtifact(root, id, 'Notes')).toEqual({ ok: true, newPath: 'Notes.md' });
    expect(readdirSync(root).filter((f) => f.endsWith('.md'))).toEqual(['Notes.md']);
  });
});

describe('a refused rename', () => {
  it.each(['EACCES', 'EPERM', 'EROFS'])('says the computer did not allow it (%s)', async (code) => {
    const id = await track('a.md');
    writeFileSync(join(root, 'a.md'), 'a');
    const real = fsPromises.rename.bind(fsPromises);
    vi.spyOn(fsPromises, 'rename').mockImplementation(async (from: any, to: any) => {
      if (String(to).endsWith('b.md')) throw Object.assign(new Error('no'), { code });
      return real(from, to);
    });
    expect(await renameArtifact(root, id, 'b')).toEqual({ ok: false, error: 'permission-denied' });
  });
});

describe('the drawer after renaming a file with no record', () => {
  it('keeps showing it under its new name', () => {
    const rec = (p: string): any => ({ id: p, path: p, kind: 'internal', discovered: true });
    let s = artifactReducer(initialArtifactState, { type: 'SESSION_ARTIFACT_UPSERTED', sessionId: 's', artifact: rec('a.md') });
    s = artifactReducer(s, { type: 'ACTIVE_ARTIFACT_SET', sessionId: 's', artifactId: 'a.md' });
    s = artifactReducer(s, { type: 'SESSION_ARTIFACT_UPSERTED', sessionId: 's', artifact: rec('b.md'), replaces: 'a.md' });
    s = artifactReducer(s, { type: 'SESSION_ARTIFACTS_LOADED', sessionId: 's', artifacts: [] });
    expect(s.activeArtifactBySession.s).toBe('b.md');
    expect(s.sessionArtifacts.s.map((a) => a.path)).toEqual(['b.md']);
  });
});
