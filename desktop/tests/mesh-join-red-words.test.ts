// A red "Sync problem" always has something to say: the label turns red only from a project's listed items, and each of them has a sentence,
// a reason this build has never heard of included.
import { describe, expect, it } from 'vitest';
import { projectProblems } from '../src/renderer/components/mesh/SyncProblems';

const REASONS = [
  'file-over-limit', 'file-kept-changing', 'windows-name', 'transfer-stopped', 'trash-failed', 'history-rebuilt', 'repair-postponed', 'diverged',
  'update-never-arrived', 'large-deletion', 'record-damaged', 'not-started', 'newer-files-elsewhere',
  'project-root-gone:missing', 'project-root-gone:unreadable', 'project-root-gone:empty', 'project-root-gone:other', 'project-root-gone:history-gone', 'a-reason-from-a-newer-app',
];

describe('red sync labels', () => {
  it.each(REASONS)('%s has a sentence to show', (reason) => {
    const p = projectProblems([{ project: 'p', name: 'n', folder: '/w/n', items: [{ reason, at: 0 }], chatIds: [] }], '/w/n', new Map())!;
    expect(p.lines.length).toBeGreaterThan(0);
    for (const line of p.lines) expect(line.trim()).not.toBe('');
  });
  it('a project with nothing listed is not red at all', () => {
    expect(projectProblems([{ project: 'p', name: 'n', folder: '/w/n', items: [], chatIds: [] }], '/w/n', new Map())).toBeNull();
  });
});
