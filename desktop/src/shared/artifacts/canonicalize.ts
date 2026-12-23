/**
 * Canonical form for paths stored in sidecars and used for comparison: forward slashes, lowercase drive letter,
 * no \\?\ prefix, . and .. resolved, no trailing slash, project-internal paths relative.
 * A bare `/` returns `.` (artifact paths are always files, never bare roots).
 */
export function canonicalize(rawPath: string, projectRoot: string | null): string {
  if (!rawPath) return rawPath;

  // Strip \\?\ prefix
  let p = rawPath.replace(/^\\\\\?\\/, '');

  // Normalize separators
  p = p.replace(/\\/g, '/');

  // Lowercase drive letter
  p = p.replace(/^([A-Z]):/, (_, d) => d.toLowerCase() + ':');

  // WHY no Unicode rewrite: ids are turned back into disk paths, and Linux and Windows treat a Mac-made
  // (decomposed) accented name as different from the composed one.

  // Strip trailing slashes (but keep root '/' or 'c:/')
  if (p.length > 1 && !p.endsWith(':/')) {
    p = p.replace(/\/+$/, '');
  }

  // Inside the project root (or already relative): resolve to relative.
  if (projectRoot) {
    const root = canonicalize(projectRoot, null); // canonicalize root absolute
    if (p.startsWith(root + '/')) {
      p = p.slice(root.length + 1);
    }
    // Resolve . and ..
    p = resolveDots(p);
    return p;
  }

  // Resolve . and ..
  p = resolveDots(p);
  return p;
}

function resolveDots(p: string): string {
  const parts = p.split('/');
  const result: string[] = [];
  const isAbsolute = p.startsWith('/');

  for (const part of parts) {
    if (part === '.' || part === '') {
      // Preserve leading / (empty part at start means absolute path)
      if (isAbsolute && result.length === 0) {
        result.push(''); // This will create a leading / when joined
      }
      continue;
    }
    if (part === '..') {
      if (result.length > 0 && result[result.length - 1] !== '..' && result[result.length - 1] !== '') {
        result.pop();
      } else if (!isAbsolute) {
        result.push('..');
      }
      continue;
    }
    result.push(part);
  }
  return result.join('/') || '.';
}
