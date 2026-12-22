// Show Review Changes when the file has uncommitted changes or history; counts only when uncommitted.
import type { GitFileStatusResult, GitFileCounts } from '../../shared/git-types';

export function gitFooterState(
  s: GitFileStatusResult | null,
): { show: boolean; counts: GitFileCounts | null; conflicted: boolean } {
  if (!s || !s.ok || !s.isRepo) return { show: false, counts: null, conflicted: false };
  const changed = s.counts !== null;
  // conflicted forces it: a mid-merge file must never read as clean.
  return {
    show: changed || s.hasHistory || s.conflicted,
    counts: changed ? s.counts : null,
    conflicted: s.conflicted,
  };
}
