// desktop/src/main/sync-spaces/repair.ts
// fs helpers for the two-tier corruption repair (orchestration: GitTransport.repair()).
import fs from 'fs';
import path from 'path';

/**
 * Delete every ZERO-BYTE file one level under <gitDir>/objects; returns a count. A power
 * loss leaves empty objects, and git checks existence by name, so `add -A` never rewrites
 * them. Covers pack/ and info/ too.
 */
export function deleteZeroByteObjects(gitDir: string): number {
  const objects = path.join(gitDir, 'objects');
  let removed = 0;
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(objects); } catch { return 0; }
  for (const d of dirs) {
    const dir = path.join(objects, d);
    let entries: string[] = [];
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      entries = fs.readdirSync(dir);
    } catch { continue; }
    for (const f of entries) {
      const p = path.join(dir, f);
      try {
        if (fs.statSync(p).size === 0) { fs.rmSync(p, { force: true }); removed++; }
      } catch { /* raced away / unreadable — the git-level verify catches it */ }
    }
  }
  return removed;
}

/** `<gitDir>.broken-<ISO time>`, colons replaced (Windows paths). */
export function brokenBackupName(gitDir: string, now: Date): string {
  const base = `${gitDir}.broken-${now.toISOString().slice(0, 19).replace(/:/g, '-')}`;
  // (two repairs inside one second: the second must not fail on the first one's folder)
  let name = base;
  for (let i = 2; fs.existsSync(name); i++) name = `${base}-${i}`;
  return name;
}

/** Keep only the newest broken-repo backup: each is a full repo and corruption can recur. */
export function pruneBrokenBackups(gitDir: string): void {
  const parent = path.dirname(gitDir);
  const prefix = `${path.basename(gitDir)}.broken-`;
  let entries: string[] = [];
  try { entries = fs.readdirSync(parent).filter(e => e.startsWith(prefix)); } catch { return; }
  // ISO timestamps sort lexically — newest last.
  entries.sort();
  for (const stale of entries.slice(0, -1)) {
    try { fs.rmSync(path.join(parent, stale), { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}
