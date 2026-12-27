// The same failure in two projects is two reports; the same failure in the same project is one (review S2).
import { describe, expect, it, vi } from 'vitest';
const logged: string[] = [];
vi.mock('../src/main/logger', () => ({ log: (_l: string, w: string, m: string, x?: { cause?: string }) => { logged.push(`${w}|${m}|${x?.cause ?? ''}`); } }));
import { reportFailure, resetFailureDedupeForTests } from '../src/main/report-failure';

describe('reportFailure dedupe key', () => {
  it('includes the scope and the cause', () => {
    resetFailureDedupeForTests(); logged.length = 0;
    const r = (scope: string, cause: string): void => reportFailure({ what: 'sync a project', where: 'mesh.files', scope, cause: new Error(cause) });
    r('p1', 'project-root-gone:missing'); r('p1', 'project-root-gone:missing');      // same project, same cause: once
    r('p2', 'project-root-gone:missing');                                              // another project: reported
    r('p1', 'project-root-gone:other');                                                // another cause: reported
    expect(logged).toHaveLength(3);
  });
});
