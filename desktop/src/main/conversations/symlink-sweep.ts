// One-time cleanup of the legacy sync-service's aggregation artifacts:
// aggregateConversations() symlinked every conversation into the home slug, and
// rewriteProjectSlugs() junctioned foreign-device slug dirs. Deleting those
// creators does NOT remove the ~687 links already on disk — this sweep does.
// lstat (never stat) so we NEVER follow a link; remove ONLY slug-level links and
// *.jsonl links directly inside a slug dir.
import fs from 'node:fs';
import path from 'node:path';

export function sweepProjectSymlinks(projectsDir: string): { removed: number; failed: number } {
  let removed = 0, failed = 0;
  let slugs: string[] = [];
  try { slugs = fs.readdirSync(projectsDir); } catch { return { removed, failed }; }
  for (const slug of slugs) {
    const slugPath = path.join(projectsDir, slug);
    try {
      const slugStat = fs.lstatSync(slugPath);
      // A junctioned/symlinked SLUG DIR (rewriteProjectSlugs artifact): remove the link itself.
      if (slugStat.isSymbolicLink()) { removeLink(slugPath); removed++; continue; }
      if (!slugStat.isDirectory()) continue; // stray non-dir at the top level — leave it
      // One level deep only: legacy artifacts are always exactly one level — a
      // whole-slug junction (handled above) or a .jsonl symlink directly inside a
      // slug dir (handled here). No recursion into real subdirs.
      for (const entry of fs.readdirSync(slugPath)) {
        // WHY: the legacy links were all transcripts (*.jsonl). Any other link inside a
        // slug dir (e.g. a user's memory folder link) is theirs and must survive.
        if (!entry.endsWith('.jsonl')) continue;
        const p = path.join(slugPath, entry);
        try {
          // lstat, so a symlink to a dir reports isSymbolicLink() (not isDirectory).
          if (fs.lstatSync(p).isSymbolicLink()) { removeLink(p); removed++; }
        } catch { failed++; } // per-entry isolation — one EACCES must not abort the sweep
      }
    } catch { failed++; }
  }
  return { removed, failed };
}

// unlink works for file symlinks; dir symlinks/junctions on Windows need rmdir.
// NEVER recursive — recursion through a junction deletes the target's contents.
// The rmdirSync fallback can shadow the original unlink error, but the caller's
// {removed, failed} counts are the only observable output, so that's acceptable.
function removeLink(p: string): void {
  try { fs.unlinkSync(p); }
  catch { fs.rmdirSync(p); }
}

// WHY once-only: the legacy links are a finite set from an old release, but this
// used to run every launch, so it also deleted slug-level links the user made later
// (e.g. an old slug pointed at a renamed project). A marker file makes the cleanup
// run a single time. Async fs on purpose: main-process sync calls are ratcheted.
// The marker is written only when nothing failed, so a partial run is retried.
export async function sweepProjectSymlinksOnce(
  projectsDir: string, markerPath: string,
): Promise<{ removed: number; failed: number; skipped: boolean }> {
  try { await fs.promises.access(markerPath); return { removed: 0, failed: 0, skipped: true }; }
  catch { /* benign: no marker yet means the one-time sweep has not run */ }
  const res = sweepProjectSymlinks(projectsDir);
  if (res.failed === 0) {
    try { await fs.promises.writeFile(markerPath, new Date().toISOString() + '\n'); }
    catch { /* benign: without the marker the sweep just runs again next launch */ }
  }
  return { ...res, skipped: false };
}
