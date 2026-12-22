// TWO slug encodings, ON PURPOSE; do not unify (guard: tests/slug-encoding.test.ts, anchored to real CC folders).
// ccProjectSlug mirrors Claude Code's folder naming bug-for-bug: use it for any directory CC created.
// nativeStoreSlug is FROZEN for app-private data: changing it orphans transcripts and Always-allow rules.

export const CC_SLUG_MAX = 200;

// CC's rolling hash. Adding an int32-min guard would make slugs differ from CC's.
export function ccHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// The drive-uppercase step is ours (our canonicalizer emits `c:/…`), not CC's: without it, project filtering is
// empty on Windows. The hash uses the normalized path.
export function ccProjectSlug(cwd: string): string {
  const p = cwd.replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
  const slug = p.replace(/[^a-zA-Z0-9]/g, '-');
  return slug.length <= CC_SLUG_MAX ? slug : `${slug.slice(0, CC_SLUG_MAX)}-${ccHash(p)}`;
}

// FROZEN. Not CC's rule; never "fix" it to match.
export function nativeStoreSlug(cwd: string): string {
  return cwd
    .replace(/\\/g, '/')
    .replace(/:/g, '-')
    .replace(/\//g, '-')
    .replace(/ /g, '-');
}
