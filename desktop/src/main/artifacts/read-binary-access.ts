// Access rules for artifacts:read-binary, which remote browsers reach. Pure; the handler does the I/O. Defense in
// depth: reads are limited to project folders and tracked artifacts, minus secret locations.

// Shared with the write boundary so the two cannot drift (see protectedReadPath for how they differ).
import {
  SENSITIVE_SEGMENTS,
  SENSITIVE_BASENAMES,
  SENSITIVE_SUBPATHS,
  isDotenvBasename,
} from '../../shared/artifacts/editable-path-policy';

export function isSensitivePath(canonicalPath: string): boolean {
  const parts = canonicalPath.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (isDotenvBasename(base)) return true;
  if (parts.some((seg) => SENSITIVE_SEGMENTS.has(seg))) return true;
  return SENSITIVE_SUBPATHS.some((sub) => canonicalPath.includes(sub));
}

/** Both inputs canonical. */
export function isUnderRoot(canonicalPath: string, canonicalRoot: string): boolean {
  return canonicalPath === canonicalRoot || canonicalPath.startsWith(canonicalRoot + '/');
}

export type BinaryReadVerdict = 'allowed' | 'sensitive' | 'outside-roots';

/** trackedCanonicalPaths: tracked externals and manual includes, which may sit outside every root. */
export function evaluateBinaryRead(
  canonicalPath: string,
  canonicalRoots: string[],
  trackedCanonicalPaths: Set<string>
): BinaryReadVerdict {
  if (isSensitivePath(canonicalPath)) return 'sensitive';
  if (canonicalRoots.some((r) => isUnderRoot(canonicalPath, r))) return 'allowed';
  if (trackedCanonicalPaths.has(canonicalPath)) return 'allowed';
  return 'outside-roots';
}
