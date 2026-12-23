// Matching and artifactify-args logic for FilepathToken, testable without React.
import { canonicalize } from '../../shared/artifacts/canonicalize';
import type { ArtifactRecord } from '../../shared/artifacts/types';

function artifactPath(a: ArtifactRecord): string {
  const p = (a.kind === 'internal' ? a.path : a.absolutePath) ?? '';
  return p.replace(/\\/g, '/').toLowerCase();
}

function isAbsoluteClick(normalised: string): boolean {
  return normalised.startsWith('/') || /^[a-z]:\//.test(normalised);
}

/**
 * Exact matches beat suffix matches, so a same-named file elsewhere cannot shadow one. Suffix matching stays
 * because paths are often given relative to a subdirectory.
 */
export function findBestMatch(
  list: ArtifactRecord[],
  clickedPath: string,
  cwd?: string
): ArtifactRecord | undefined {
  const norm = clickedPath.replace(/\\/g, '/').toLowerCase();
  // An ABSOLUTE path names one place: with the session folder known, demand an exact full-path match.
  if (cwd) {
    const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const absOf = (a: ArtifactRecord): string => {
      const p = artifactPath(a);
      if (!p) return '';
      return a.kind === 'internal' ? `${root}/${p}` : p;
    };
    if (isAbsoluteClick(norm)) return list.find((a) => absOf(a) === norm);
    // Relative and `~/` clicks: a record's FULL path must end with what was clicked, never the reverse, or a root
    // file of the same name would match. A `~` path cannot be expanded here.
    const tail = norm.replace(/^~\//, '').replace(/^\.\//, '');
    if (!tail || tail === '~') return undefined;
    if (!norm.startsWith('~')) {
      const exact = list.find((a) => absOf(a) === `${root}/${tail}`);
      if (exact) return exact;
    }
    return list.find((a) => {
      const abs = absOf(a);
      return abs !== '' && abs.endsWith(`/${tail}`);
    });
  }
  return (
    list.find((a) => artifactPath(a) === norm) ??
    list.find((a) => {
      const p = artifactPath(a);
      return p.length > 0 && (norm.endsWith('/' + p) || p.endsWith('/' + norm));
    })
  );
}

export interface ArtifactifyArgs {
  path: string;
  kind: 'internal' | 'external';
  absolutePath: string | null;
  type: 'read';
  author: 'user';
}

/** The one matcher for a tool's absolute path against the session's artifacts. */
export function matchSessionArtifact(arts: ArtifactRecord[], absPath: string, cwd?: string): ArtifactRecord | undefined {
  if (!absPath) return undefined;
  const norm = absPath.replace(/\\/g, '/');
  // Same exact-match rule as findBestMatch.
  if (cwd) {
    const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const want = norm.toLowerCase();
    return arts.find((a) => {
      const p = ((a.kind === 'internal' ? a.path : a.absolutePath) ?? '').replace(/\\/g, '/').toLowerCase();
      if (!p) return false;
      return (a.kind === 'internal' ? `${root}/${p}` : p) === want;
    });
  }
  return arts.find((a) => {
    const aPath = (a.kind === 'internal' ? a.path : a.absolutePath) ?? '';
    const an = aPath.replace(/\\/g, '/');
    return an === norm || norm.endsWith('/' + an) || an.endsWith('/' + norm);
  });
}

/**
 * appendVersion args for an untracked clicked path: under cwd is internal, else external. canonicalize() resolves
 * `..` so it cannot be misclassified. null for `~/`: a literal `~` must not be saved.
 */
export function buildArtifactifyArgs(clickedPath: string, cwd: string): ArtifactifyArgs | null {
  const norm = clickedPath.replace(/\\/g, '/');
  if (norm.startsWith('~')) return null;
  const isAbs = /^[a-zA-Z]:\//.test(norm) || norm.startsWith('/');
  const cwdFwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = isAbs ? norm : `${cwdFwd}/${norm}`;
  const canonAbs = canonicalize(abs, null); // resolves . and .., lowercases the drive
  const canonRoot = canonicalize(cwdFwd, null);
  if (canonAbs === canonRoot || canonAbs.startsWith(canonRoot + '/')) {
    return {
      path: canonAbs === canonRoot ? '' : canonAbs.slice(canonRoot.length + 1),
      kind: 'internal',
      absolutePath: null,
      type: 'read',
      author: 'user',
    };
  }
  const basename = canonAbs.split('/').pop() || canonAbs;
  return { path: basename, kind: 'external', absolutePath: canonAbs, type: 'read', author: 'user' };
}
