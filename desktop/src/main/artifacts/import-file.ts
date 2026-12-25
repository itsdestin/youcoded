// Copies or moves a picked file INTO a project folder. Containment and protected paths come from
// authorizeArtifactWrite (do not re-inline). Never overwrites undisclosed files, never unlinks before the copy is
// verified, writes via temp file + rename.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { authorizeArtifactWrite } from './write-authorization';
import { originalFileName } from '../../shared/upload-name';
import { invalidateDiscoveryCache } from './project-file-discovery';
import { renameReplacing } from './cas-write';

export type ImportMode = 'move' | 'copy';
export type CollisionMode = 'replace' | 'keep-both' | 'skip';

export type ImportFileResult =
  // 'already-in-place': the source IS the destination. No reason = the user chose skip.
  | { ok: true; skipped: true; reason?: 'already-in-place'; relPath?: string }
  | { ok: true; skipped: false; relPath: string }
  | { ok: false; error: string; detail?: string };

const exists = async (p: string): Promise<boolean> => {
  try { await fs.promises.access(p); return true; } catch { return false; }
};

// Same file by identity, not string (symlinked folders, Windows casing, hardlinks).
async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    const [ra, rb] = await Promise.all([fs.promises.realpath(a), fs.promises.realpath(b)]);
    if (ra === rb) return true;
    // bigint: Windows file ids exceed 2^53 and Number would round two files equal.
    const opts = { bigint: true } as const;
    const [sa, sb] = await Promise.all([fs.promises.stat(ra, opts), fs.promises.stat(rb, opts)]);
    // ino 0 means unknown, not equal.
    return sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch { return false; }
}

async function freeName(destDir: string, base: string): Promise<string> {
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!(await exists(path.join(destDir, candidate)))) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

export async function importFile(args: {
  projectRoot: string;
  sourcePath: string;
  destDir: string;
  mode: ImportMode;
  onCollision: CollisionMode;
  /** Collisions the user was shown; 'replace' applies only to these. Omit to apply it to every collision. */
  disclosedCollisions?: string[];
}): Promise<ImportFileResult> {
  const { projectRoot, sourcePath, destDir, mode, onCollision, disclosedCollisions } = args;

  try {
    const st = await fs.promises.stat(sourcePath);
    if (!st.isFile()) return { ok: false, error: 'ENOTFILE', detail: sourcePath };
  } catch (e: any) {
    return { ok: false, error: e.code ?? 'ENOENT', detail: sourcePath };
  }

  // Check containment before probing for collisions, or "skipped" reveals whether files outside the project exist. The
  // final path is authorized again before the write.
  const dirAuth = await authorizeArtifactWrite({
    projectRoot, fullPath: destDir, mustStayInRoot: true,
  });
  if (!dirAuth.ok) return { ok: false, error: dirAuth.error, detail: (dirAuth as any).path };

  let name = originalFileName(sourcePath);
  const naturalDest = path.join(destDir, name);
  const collided = await exists(naturalDest);
  if (collided) {
    // DATA LOSS GUARD: the source may be the destination; a move would then unlink the only copy.
    if (await isSameFile(sourcePath, naturalDest)) {
      return {
        ok: true, skipped: true, reason: 'already-in-place',
        relPath: path.relative(projectRoot, naturalDest),
      };
    }

    // The dialog's collision list skips noise files and is capped; an unlisted collision was never consented to, so
    // keep both.
    let effective = onCollision;
    if (effective === 'replace' && disclosedCollisions && !disclosedCollisions.includes(name)) {
      effective = 'keep-both';
    }
    if (effective === 'skip') return { ok: true, skipped: true };
    if (effective === 'keep-both') name = await freeName(destDir, name);
  }

  const destPath = path.join(destDir, name);

  // This gates the write. confirmed is NOT passed: the Move/Copy dialog is not the protected-path confirm, so writing
  // .claude/ or a dotenv must be refused.
  const auth = await authorizeArtifactWrite({
    projectRoot, fullPath: destPath, mustStayInRoot: true,
  });
  if (!auth.ok) return { ok: false, error: auth.error, detail: (auth as any).path };

  // Temp file + rename: copyFile truncates first, so a failed copy would destroy an existing file. The temp name omits
  // the destination name so long names cannot exceed 255 bytes.
  const tmpPath = path.join(destDir, `.youcoded-import-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`);
  const dropTmp = async () => { await fs.promises.unlink(tmpPath).catch(() => {}); };

  try {
    await fs.promises.copyFile(sourcePath, tmpPath);
  } catch (e: any) {
    await dropTmp();
    return { ok: false, error: e.code ?? 'COPY_FAILED', detail: e.message };
  }

  // A short write must cost neither the source nor the existing file.
  try {
    const [s, d] = await Promise.all([
      fs.promises.stat(sourcePath), fs.promises.stat(tmpPath),
    ]);
    if (s.size !== d.size) {
      await dropTmp();
      return { ok: false, error: 'COPY_INCOMPLETE', detail: `${d.size} of ${s.size} bytes` };
    }
  } catch (e: any) {
    await dropTmp();
    return { ok: false, error: e.code ?? 'VERIFY_FAILED', detail: e.message };
  }

  try {
    await renameReplacing(tmpPath, destPath);
  } catch (e: any) {
    await dropTmp();
    return { ok: false, error: e.code ?? 'RENAME_FAILED', detail: e.message };
  }

  if (mode === 'move') {
    try {
      await fs.promises.unlink(sourcePath);
    } catch (e: any) {
      // The file IS in the project: say so.
      invalidateDiscoveryCache(projectRoot);
      return { ok: false, error: 'MOVE_SOURCE_NOT_REMOVED', detail: e.message };
    }
  }

  invalidateDiscoveryCache(projectRoot);
  return { ok: true, skipped: false, relPath: path.relative(projectRoot, destPath) };
}
