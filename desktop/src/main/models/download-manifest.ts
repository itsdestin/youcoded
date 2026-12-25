// Sidecar recording WHERE a download came from. Written before the first byte and
// kept after it finishes (repo and projector are needed later): `completedAt`, not
// existence, says it is done. Deleted only with the model, when unreadable, or
// when its files have vanished.
import * as fs from 'fs';
import * as path from 'path';
import type { DownloadManifest, ManifestVisionFile, QuantOption } from '../../shared/model-manager-types';

/** Exported so cache-scan can recognise a manifest. */
export const MANIFEST_SUFFIX = '.download.json';

/** Keyed to the FIRST file's basename, the id models:delete uses. */
export function manifestPathFor(dir: string, firstFileBasename: string): string {
  return path.join(dir, `${firstFileBasename}${MANIFEST_SUFFIX}`);
}

/** A vision model gets folder `<cacheDir>/<id>/` (llama-server pairs a model with
 *  `mmproj*.gguf` only that way and names it by the folder, so the name must be the
 *  flat id). Text-only models stay flat. */
export function downloadDirFor(
  cacheDir: string, quant: { files: string[]; visionFile?: ManifestVisionFile }
): string {
  if (!quant.visionFile) return cacheDir;
  return path.join(cacheDir, path.basename(quant.files[0]).replace(/\.gguf$/i, ''));
}

/** An installed model's folder if it has one, else the cache dir. */
export function installedDirFor(cacheDir: string, modelId: string): string {
  const folder = path.join(cacheDir, modelId);
  try { if (fs.statSync(folder).isDirectory()) return folder; } catch { /* flat */ }
  return cacheDir;
}

export function writeManifest(dir: string, repo: string, quant: QuantOption, startedAt: number): void {
  const firstFileBasename = path.basename(quant.files[0]);
  writeAtomic(manifestPathFor(dir, firstFileBasename), buildManifest(repo, quant, startedAt, readManifest(dir, firstFileBasename)));
}

/** Async: a sync write to a stalled external drive freezes every window. */
export async function writeManifestAsync(dir: string, repo: string, quant: QuantOption, startedAt: number): Promise<void> {
  const firstFileBasename = path.basename(quant.files[0]);
  await writeAtomicAsync(manifestPathFor(dir, firstFileBasename), buildManifest(repo, quant, startedAt, await readManifestAsync(dir, firstFileBasename)));
}

function buildManifest(repo: string, quant: QuantOption, startedAt: number, prior: DownloadManifest | null): DownloadManifest {
  // Keep the known projector from a prior manifest; `completedAt` is dropped on
  // purpose because this download is in flight again.
  const manifest: DownloadManifest = {
    v: 1,
    repo,
    quant: quant.quant,
    files: quant.files,
    totalSizeBytes: quant.totalSizeBytes,
    sha256ByFile: quant.sha256ByFile,
    startedAt,
    // The fallback to the prior projector is same-publisher ONLY: accounts publish
    // identical filenames, so it could 404 or mismatch the weights.
    ...(quant.visionFile
      ? { visionFile: quant.visionFile }
      : prior?.visionFile && prior.repo === repo ? { visionFile: prior.visionFile } : {}),
  };
  return manifest;
}

/** Record for a download that predates manifests (manifest-backfill.ts, the only
 *  writer of `repo: null`). Overwrites only an earlier backfill's "not found":
 *  a real download may have started during the lookup, and stamping it complete
 *  would take away its Resume. Returns whether it wrote. */
export function writeBackfillManifest(
  dir: string, firstFileBasename: string, manifest: DownloadManifest
): boolean {
  const target = manifestPathFor(dir, firstFileBasename);
  if (fs.existsSync(target)) {
    const prior = readManifest(dir, firstFileBasename);
    // Unreadable is not a known miss: leave it.
    if (!prior || prior.repo !== null || prior.completedAt == null) return false;
  }
  writeAtomic(target, manifest);
  return true;
}

/** Stamp a manifest finished. Missing/unreadable is a no-op; an existing stamp is
 *  kept. Read-modify-write: two app instances sharing a cache dir can lose an update. */
export function markManifestComplete(
  cacheDir: string, firstFileBasename: string, completedAt: number
): void {
  const manifest = readManifest(cacheDir, firstFileBasename);
  if (!manifest || manifest.completedAt != null) return;
  writeAtomic(manifestPathFor(cacheDir, firstFileBasename), { ...manifest, completedAt });
}

/** Async form of markManifestComplete. */
export async function markManifestCompleteAsync(dir: string, firstFileBasename: string, completedAt: number): Promise<void> {
  const manifest = await readManifestAsync(dir, firstFileBasename);
  if (!manifest || manifest.completedAt != null) return;
  await writeAtomicAsync(manifestPathFor(dir, firstFileBasename), { ...manifest, completedAt });
}

/** Remembered so a paused download still reads as paused after a restart, not as interrupted. A resume
 *  writes a fresh manifest without it. */
export async function markManifestPausedAsync(dir: string, firstFileBasename: string, pausedAt: number): Promise<void> {
  const manifest = await readManifestAsync(dir, firstFileBasename);
  if (!manifest || manifest.completedAt != null) return;
  await writeAtomicAsync(manifestPathFor(dir, firstFileBasename), { ...manifest, pausedAt });
}

/** Every byte the download fetches: the weights and, for a vision model, its projector. One total for
 *  the live progress bar and the stopped row, so neither the size nor the percent jumps on pause. */
export function downloadTotalBytes(manifest: DownloadManifest): number {
  return manifest.totalSizeBytes + (manifest.visionFile?.size ?? 0);
}

/** A manifest with no `completedAt` is an unfinished, resumable download. */
export function isManifestComplete(manifest: DownloadManifest | null): boolean {
  return manifest != null && manifest.completedAt != null;
}

function writeAtomic(target: string, manifest: DownloadManifest): void {
  // Write-then-rename so a crash leaves no half file. Per-process temp name: dev and
  // built app share the cache dir (scripts/ast-grep/atomic-tmp-name-per-process).
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, target);
}

async function writeAtomicAsync(target: string, manifest: DownloadManifest): Promise<void> {
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(manifest, null, 2));
  await fs.promises.rename(tmp, target);
}

/** Null if absent, unreadable, malformed or from a future version. */
export function readManifest(cacheDir: string, firstFileBasename: string): DownloadManifest | null {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPathFor(cacheDir, firstFileBasename), 'utf8'));
  } catch {
    return null;
  }
  return validateManifest(raw);
}

/** Async readManifest for slow external drives; same validator. */
export async function readManifestAsync(dir: string, firstFileBasename: string): Promise<DownloadManifest | null> {
  let raw: any;
  try {
    raw = JSON.parse(await fs.promises.readFile(manifestPathFor(dir, firstFileBasename), 'utf8'));
  } catch {
    return null;
  }
  return validateManifest(raw);
}

function validateManifest(raw: any): DownloadManifest | null {
  if (raw?.v !== 1) return null;
  // null is valid (backfill found no repo); rejecting it would sweep the record and
  // repeat the search.
  if (raw.repo !== null && (typeof raw.repo !== 'string' || !raw.repo)) return null;
  if (typeof raw.quant !== 'string' || !raw.quant) return null;
  if (!Array.isArray(raw.files) || raw.files.length === 0) return null;
  if (!raw.files.every((f: unknown) => typeof f === 'string')) return null;
  if (typeof raw.totalSizeBytes !== 'number' || !Number.isFinite(raw.totalSizeBytes)) return null;
  if (typeof raw.sha256ByFile !== 'object' || raw.sha256ByFile === null) return null;
  if (typeof raw.startedAt !== 'number') return null;
  // Optional (old manifests lack them); a wrong type is corruption.
  if (raw.completedAt !== undefined && typeof raw.completedAt !== 'number') return null;
  if (raw.repoCheckedAt !== undefined && typeof raw.repoCheckedAt !== 'number') return null;
  if (raw.visionFile !== undefined) {
    const v = raw.visionFile;
    if (typeof v !== 'object' || v === null) return null;
    if (typeof v.path !== 'string' || !v.path) return null;
    if (typeof v.size !== 'number' || !Number.isFinite(v.size)) return null;
    if (v.sha256 !== null && typeof v.sha256 !== 'string') return null;
  }
  return raw as DownloadManifest;
}

export function removeManifest(cacheDir: string, firstFileBasename: string): void {
  fs.rmSync(manifestPathFor(cacheDir, firstFileBasename), { force: true });
  // Sweep temps from any process: the name carries its pid, so match the prefix.
  const prefix = `${firstFileBasename}${MANIFEST_SUFFIX}.`;
  let names: string[] = [];
  try { names = fs.readdirSync(cacheDir); } catch { return; }
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith('.tmp')) {
      fs.rmSync(path.join(cacheDir, name), { force: true });
    }
  }
}
