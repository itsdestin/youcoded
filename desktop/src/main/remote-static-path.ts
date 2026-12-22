import path from 'path';

/**
 * Resolve a request URL path to a file inside `staticDir`, or null when malformed or escaping it.
 * Must never throw: the request handler has nothing to catch it.
 */
export function resolveStaticFile(url: string, staticDir: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.split('?')[0]);
  } catch {
    return null; // malformed percent-encoding
  }
  // Refuse control characters: fs.readFile throws synchronously on a NUL.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(decoded)) return null;
  const safe = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(staticDir, safe);
  return isWithinDir(filePath, staticDir) ? filePath : null;
}

/** True when `target` is `dir` itself or sits inside it, by path segments (not a
 *  string prefix, so `<dir>-x` is outside `<dir>`). */
export function isWithinDir(target: string, dir: string): boolean {
  const rel = path.relative(dir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
