import { describe, it, expect, vi } from 'vitest';
import {
  runProjectRemove,
  describeImportFailure,
  importResultTitle,
  matchProjectByPath,
} from '../src/renderer/components/project-view/ProjectView';

// ── Which project the view opens on ─────────────────────────────────────────
// Project view homes to the FOCUSED conversation's folder every time it opens,
// rather than restoring whatever project was browsed last (the component never
// unmounts, so the old code's `prev` branch made the selection sticky for the
// life of the app run). `matchProjectByPath` is the lookup that decision rests
// on; the open-time effect in ProjectView falls back to projects[0] when it
// returns null.
//
// The spellings matter: a project's `path` comes off the central index, the cwd
// comes off the live session, and on Windows those two can disagree on
// separators and case for the SAME folder. A miss here is invisible — the view
// just silently opens on the wrong project.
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

// ── "+ Add file" import result wording ──────────────────────────────────────
// Pins the "+ Add file" import result WORDING — the project's error-message
// standards surface for this flow (docs/error-message-standards.md). Two rules
// it has to keep obeying:
//   - specific and accurate, or general and non-committal; NEVER a guessed
//     cause. Unknown codes fall through carrying the real code + detail.
//   - the sentence names the file the user picked, not whatever path main
//     happened to refuse (for a destination-folder refusal that path is a
//     FOLDER, and a 3-file batch printed the same folder three times).
// Plus the modal title, which used to read "Import failed" over bodies
// reporting a partial success or a plain no-op.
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

// ── Remove: the confirm closes once the project is gone (final review F8) ────
// After a successful remove, a rejected folders.remove() or list refresh used to leave the
// dialog stuck open with an empty error line, though the project was already gone.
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
