import * as path from 'path';

// Comparing a branch against master must not also compare two graders:
// assertions/judge/report load from this checkout, only the worker loads the cell's
// `dist`. __dirname is this build's own path.
const OWN_DIST_ROOT = path.resolve(__dirname, '..', '..', '..');

/** Grader root: always this checkout. The argument is deliberately ignored. */
export function graderRoot(_cell: { dist: string }): string {
  return OWN_DIST_ROOT;
}

/** Harness under test: the cell's `dist`. */
export function harnessRoot(cell: { dist: string }): string {
  return cell.dist;
}
