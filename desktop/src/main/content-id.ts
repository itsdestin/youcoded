// Content fingerprint ("contentId") for a shared Page. Design: 2026-12-10 pages sharing, 2.3.
//
// WHY main-only and not in shared/: shared/ is bundled into the renderer, where node:crypto is not
// available, and this hash is the integrity check (a weak hash like theme-fingerprint.ts is wrong
// here). The renderer never computes it.
// WHY a twin: wecoded-marketplace/scripts/pages/content-id.mjs computes the same id in CI; both are
// tested against the same vectors (tests/fixtures/pages-sharing/content-id-vectors.json).
//
// Algorithm v1: sha256("yc-content-v1\0" || for each file sorted by UTF-8 bytes of its path:
// u64be(len(path)) || path || u64be(len(bytes)) || bytes), written "sha256:<hex>". Bytes are used
// exactly as given (no newline normalisation).
import { createHash } from 'node:crypto';

export const CONTENT_ID_PREFIX = 'yc-content-v1\0';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Why a package path is unsafe, or null. ASCII [A-Za-z0-9._-] and "/" only. */
export function pathProblem(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0) return 'empty path';
  if (p.length > 120) return 'path longer than 120 characters';
  if (!/^[A-Za-z0-9._\-/]+$/.test(p)) return 'path has a character outside A-Z a-z 0-9 . _ - /';
  if (p.startsWith('/')) return 'absolute path';
  for (const seg of p.split('/')) {
    if (seg === '') return 'empty path segment';
    if (seg === '.' || seg === '..') return 'dot segment';
    if (seg.endsWith('.')) return 'segment ends in a dot (Windows trims it)';
    if (WINDOWS_RESERVED.test(seg.split('.')[0])) return 'Windows reserved name';
  }
  return null;
}

/** A dot-file, or a file inside a dot-folder, never travels. */
export function isDotPath(p: string): boolean {
  return p.split('/').some((s) => s.startsWith('.'));
}

function u64be(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

/** data.json and well-formed dot-files are skipped (local state); any other unsafe path throws. */
export function contentId(files: { path: string; bytes: Uint8Array }[]): string {
  const kept: { path: Buffer; bytes: Buffer }[] = [];
  for (const f of files) {
    // WHY the pathProblem guard: a dot path that is also unsafe ("..", non-ASCII) must throw, not vanish.
    if (f.path === 'data.json' || (isDotPath(f.path) && !pathProblem(f.path))) continue;
    const bad = pathProblem(f.path);
    if (bad) throw new Error(`content id: ${bad}: ${JSON.stringify(f.path)}`);
    kept.push({ path: Buffer.from(f.path, 'utf8'), bytes: Buffer.from(f.bytes) });
  }
  kept.sort((a, b) => Buffer.compare(a.path, b.path));
  const h = createHash('sha256');
  h.update(CONTENT_ID_PREFIX);
  for (const f of kept) {
    h.update(u64be(f.path.length)); h.update(f.path);
    h.update(u64be(f.bytes.length)); h.update(f.bytes);
  }
  return 'sha256:' + h.digest('hex');
}
