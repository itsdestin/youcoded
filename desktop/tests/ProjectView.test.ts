import { describe, it, expect, vi } from 'vitest';
import {
  runProjectRemove,
  describeImportFailure,
  importResultTitle,
  matchProjectByPath,
} from '../src/renderer/components/project-view/ProjectView';

// Project view opens on the focused conversation's folder, else projects[0]. matchProjectByPath decides:
// on Windows the index path and session cwd can differ in separators and case, and a miss is silent.
describe('matchProjectByPath', () => {
  const P = (path: string) => ({ path });

  it('finds the project whose folder is the cwd', () => {
    const projects = [P('/home/d/alpha'), P('/home/d/beta')];
    expect(matchProjectByPath(projects, '/home/d/beta')).toBe(projects[1]);
  });

  it('matches a Windows cwd against a forward-slash indexed path', () => {
    const projects = [P('C:/Users/d/proj')];
    expect(matchProjectByPath(projects, 'C:\\Users\\d\\proj')).toBe(projects[0]);
  });

  it('matches a lowercased indexed path (canonicalized Windows entries)', () => {
    const projects = [P('c:/users/d/proj')];
    expect(matchProjectByPath(projects, 'C:\\Users\\d\\proj')).toBe(projects[0]);
  });

  it('matches a canonical indexed path when the folder name has capitals or a trailing slash', () => {
    const projects = [P('c:/Users/Destin/MyProj')];
    expect(matchProjectByPath(projects, 'C:\\Users\\Destin\\MyProj')).toBe(projects[0]);
    expect(matchProjectByPath(projects, 'C:\\Users\\Destin\\MyProj\\')).toBe(projects[0]);
  });

  // Both of these hand the caller its projects[0] fallback rather than a wrong
  // project — a conversation can live in a folder that was never saved as a
  // project, and the welcome screen has no focused conversation at all.
  it('returns null when the cwd is not an indexed project', () => {
    expect(matchProjectByPath([P('/home/d/alpha')], '/home/d/somewhere-else')).toBeNull();
  });

  it('returns null when there is no focused conversation', () => {
    expect(matchProjectByPath([P('/home/d/alpha')], undefined)).toBeNull();
  });

  it('returns null against an empty index', () => {
    expect(matchProjectByPath([], '/home/d/alpha')).toBeNull();
  });
});

// "+ Add file" result wording (docs/error-message-standards.md): unknown codes carry the real code and
// detail, never a guessed cause; the sentence names the file picked, not a refused destination folder; and
// the title is not "Import failed" over a partial success or no-op.
describe('describeImportFailure', () => {
  describe('needs-confirm', () => {
    it('names the picked file AND the protected destination', () => {
      const msg = describeImportFailure(
        { error: 'needs-confirm', detail: '/home/d/proj/.claude' },
        '/home/d/Downloads/settings.json',
      );
      expect(msg).toContain('settings.json');
      expect(msg).toContain('/home/d/proj/.claude');
      // A refused import must say so (as opposed to the half-success case below).
      expect(msg).toMatch(/not imported/i);
    });

    it('gives a different line per file in a batch', () => {
      // The destination is the same folder for every file in a batch, so a
      // message built from `detail` alone printed identical lines.
      const lines = ['/a/one.md', '/a/two.md'].map((s) =>
        describeImportFailure({ error: 'needs-confirm', detail: '/home/d/proj/.claude' }, s));
      expect(new Set(lines).size).toBe(2);
    });

    it('says what to do instead, not that the dialog is missing a step', () => {
      const msg = describeImportFailure({ error: 'needs-confirm', detail: '/p/.env' }, '/a/.env');
      expect(msg).toContain('file manager');
      expect(msg).not.toMatch(/dialog|confirmation/);
    });

    it('stays truthful when no source is available', () => {
      const msg = describeImportFailure({ error: 'needs-confirm', detail: '/p/.env' });
      expect(msg).toContain('/p/.env');
    });
  });

  describe('MOVE_SOURCE_NOT_REMOVED', () => {
    it('reports the PARTIAL outcome — the copy landed, the original stayed', () => {
      const msg = describeImportFailure(
        { error: 'MOVE_SOURCE_NOT_REMOVED', detail: 'EPERM: operation not permitted' },
        '/home/d/Downloads/budget.xlsx',
      );
      expect(msg).toContain('budget.xlsx');
      // The real OS error is surfaced, not paraphrased into a guess.
      expect(msg).toContain('EPERM: operation not permitted');
      // It must NOT claim the import failed outright — half of it succeeded.
      expect(msg).not.toMatch(/not imported/i);
    });

    it('leaves no dangling parenthetical or placeholder when main reported no detail', () => {
      const msg = describeImportFailure({ error: 'MOVE_SOURCE_NOT_REMOVED' }, '/a/notes.md');
      expect(msg).toContain('notes.md');
      expect(msg).not.toMatch(/\(\s*\)|undefined|null/);
    });
  });

  describe('fallthrough (every other code)', () => {
    it('surfaces the REAL code and detail rather than guessing a cause', () => {
      const msg = describeImportFailure({ error: 'ENOSPC', detail: 'no space left on device' }, '/a/big.iso');
      expect(msg).toContain('big.iso');
      expect(msg).toContain('ENOSPC');
      expect(msg).toContain('no space left on device');
    });

    it('still returns the bare code when there is no detail', () => {
      expect(describeImportFailure({ error: 'COPY_INCOMPLETE' })).toBe('COPY_INCOMPLETE');
    });

    it('does not invent wording for a code it has never seen', () => {
      // A future code must pass through verbatim — anything else would be a
      // hardcoded guess at a cause nobody verified.
      const msg = describeImportFailure({ error: 'EXDEV', detail: 'cross-device link' });
      expect(msg).toBe('EXDEV: cross-device link');
    });
  });
});

describe('importResultTitle', () => {
  it('says failed only when something actually failed', () => {
    expect(importResultTitle({ hardFailures: 1, partial: 0, alreadyInPlace: 0 })).toBe('Import failed');
  });

  it('calls a half-done move partly finished, not failed', () => {
    // The body reads "copied into the project, but the original could not be
    // removed" — titling that "Import failed" contradicted its own text.
    expect(importResultTitle({ hardFailures: 0, partial: 1, alreadyInPlace: 0 }))
      .toBe('Import partly finished');
  });

  it('calls a self-import no-op nothing to import', () => {
    expect(importResultTitle({ hardFailures: 0, partial: 0, alreadyInPlace: 2 }))
      .toBe('Nothing to import');
  });

  it('a real failure outranks a partial or a no-op in the same batch', () => {
    expect(importResultTitle({ hardFailures: 1, partial: 1, alreadyInPlace: 1 })).toBe('Import failed');
    expect(importResultTitle({ hardFailures: 0, partial: 1, alreadyInPlace: 1 }))
      .toBe('Import partly finished');
  });
});

// After a successful remove, a rejected folders.remove() or refresh must not leave the dialog stuck open.
describe('runProjectRemove', () => {
  const steps = (over: Partial<Parameters<typeof runProjectRemove>[0]> = {}) => ({
    removeSynced: null,
    removeFolder: vi.fn(async () => true),
    deleteSidecar: null,
    listProjects: vi.fn(async () => ({ ok: true, projects: [{ path: '/b' }] })),
    ...over,
  });

  it('a synced project already removed everywhere closes the confirm even if the follow-ups fail', async () => {
    const out = await runProjectRemove(steps({
      removeSynced: async () => ({ ok: true }),
      removeFolder: async () => { throw new Error('ipc'); },
      listProjects: async () => { throw new Error('ipc'); },
    }));
    expect(out).toEqual({ error: null, projects: null }); // null → the removed one leaves the screen
  });

  it('a failed list refresh after a plain folder was removed still closes the confirm', async () => {
    expect(await runProjectRemove(steps({ listProjects: async () => { throw new Error('ipc'); } }))).toEqual({ error: null, projects: null });
  });

  it('a plain folder that could not be removed keeps the confirm open with a sentence, never an empty line', async () => {
    const out = await runProjectRemove(steps({ removeFolder: async () => { throw new Error('ipc'); } }));
    expect(out.error).toMatch(/removed/i);
  });

  it("a synced remove that fails shows the service's own words and changes nothing else", async () => {
    const s = steps({ removeSynced: async () => ({ ok: false, error: 'Sync is still starting up — try again in a moment' }) });
    const out = await runProjectRemove(s);
    expect(out.error).toBe('Sync is still starting up — try again in a moment');
    expect(s.removeFolder).not.toHaveBeenCalled();
  });

  it('a synced remove that rejects, or answers with no words, still shows a sentence', async () => {
    // WHY: an empty reply must still produce SOME sentence (not blank, not undefined), distinct from a thrown error's own text.
    const blank = (await runProjectRemove(steps({ removeSynced: async () => ({ ok: false, error: '' }) }))).error;
    expect(typeof blank).toBe('string');
    expect(blank?.trim().length).toBeGreaterThan(0);
    expect((await runProjectRemove(steps({ removeSynced: async () => { throw new Error('boom'); } }))).error).toBe('boom');
  });

  it('the happy path hands back the fresh list', async () => {
    expect(await runProjectRemove(steps())).toEqual({ error: null, projects: [{ path: '/b' }] });
  });
});
