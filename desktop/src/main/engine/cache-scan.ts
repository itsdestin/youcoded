// GGUF cache scan — the engine-off view of "what local models exist". Ids MUST match the router's GET /models
// (pinned by test-engine/probe-models.mjs, docs/engine-dependencies.md). The router lists a split set as one row
// per file (listModels drops the followers) and scans only at boot, so a row here is not proof it is servable.
import * as fs from 'fs';
import * as path from 'path';
import type { EngineModel } from '../../shared/engine-types';
import { MANIFEST_SUFFIX } from '../models/download-manifest';
import { isVisionProjectorFile } from '../models/quant-parser';

// llama.cpp split-GGUF convention: <name>-00001-of-000NN.gguf. The model is
// addressed through its FIRST part; other parts are the same model's payload.
export const PART_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

export function ggufIdFromFileName(fileName: string): string {
  return fileName.replace(/\.gguf$/i, '');
}

/** One download's footprint on disk, in whatever state it is in. */
export interface LocalDownload {
  modelId: string;         // first-part id — what models:delete takes
  firstFileName: string;   // basename incl. .gguf — the manifest key
  partsDeclared: number;   // from the -of-000NN suffix; 1 for single-file
  partsPresent: number;    // published .gguf files found for this set
  bytesPublished: number;
  bytesPartial: number;
  hasPartial: boolean;
  // A manifest FILE exists (parsed by engine-manager, not here). Presence alone
  // says nothing about whether the download finished — the manifest survives
  // completion now, and its `completedAt` is what answers that.
  hasManifest: boolean;
  /** The one-level subdirectory of the cache dir this download lives in, or
   *  null when it sits flat. A vision model gets its own folder: the engine
   *  only pairs the projector when the two sit together. */
  subdir: string | null;
  /** A published `mmproj*.gguf` sits beside the weights, so the engine will
   *  load this model with `--mmproj` and it can look at images. */
  hasProjector: boolean;
  /** Bytes of that published projector; 0 when there is none. Kept OUT of
   *  `bytesPublished`, which stays "the model's own weights" — the number the
   *  engine-off model list reports as a model's size. */
  visionBytes: number;
}

/** A download is usable only when every declared part is published. A stray
 *  .partial or manifest alongside a full set does NOT demote it — publication
 *  is an atomic rename, so the file count is the authority. */
export function isComplete(d: LocalDownload): boolean {
  return d.partsPresent >= d.partsDeclared;
}

/** Every GGUF download, complete or not (the Settings view). A split set groups under its first part; a
 *  manifest with no bytes yet counts too. ONE level of subfolders only, as llama-server does. */
export function scanLocalDownloads(cacheDir: string): LocalDownload[] {
  const out: LocalDownload[] = [];
  out.push(...scanOneDir(cacheDir, null));
  for (const ent of readDirents(cacheDir)) {
    if (!ent.isDirectory()) continue;
    out.push(...scanOneDir(path.join(cacheDir, ent.name), ent.name));
  }
  return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
}

/** scanLocalDownloads without blocking the main thread; the engine's model poll (every 10 s, 400 ms while
 *  loading) must use this. Parity is pinned by cache-scan.test.ts. */
export async function scanLocalDownloadsAsync(cacheDir: string): Promise<LocalDownload[]> {
  const out: LocalDownload[] = [];
  const top = await readDirentsAsync(cacheDir);
  out.push(...await scanOneDirAsync(cacheDir, null, top));
  const folders = top.filter((ent) => ent.isDirectory());
  const perFolder = await Promise.all(folders.map((ent) => scanOneDirAsync(path.join(cacheDir, ent.name), ent.name)));
  for (const rows of perFolder) out.push(...rows);
  return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
}

async function readDirentsAsync(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return []; // cache dir not created yet — no downloads, not an error
  }
}

/** The async twin of scanOneDir: gathers the same (name, size) list, then
 *  folds it with the SAME foldOneDir. `listed` lets the top-level call reuse
 *  the directory listing it already read. */
async function scanOneDirAsync(dirAbs: string, subdir: string | null, listed?: fs.Dirent[]): Promise<LocalDownload[]> {
  const candidates = (listed ?? await readDirentsAsync(dirAbs)).filter((ent) => ent.isFile() && isCacheFile(ent.name));
  const sized = await Promise.all(candidates.map(async (ent) => {
    try { return { name: ent.name, sizeBytes: (await fs.promises.stat(path.join(dirAbs, ent.name))).size }; }
    catch { return null; } // raced delete
  }));
  return foldOneDir(sized.filter((f): f is SizedFile => f !== null), subdir);
}

/** A file this scan cares about: published weights, an in-flight .partial, or
 *  a download manifest. Notes, .tmp and anything else are ignored. */
export function isCacheFile(name: string): boolean {
  return /\.gguf$/i.test(name) || /\.gguf\.partial$/i.test(name) || name.endsWith(`.gguf${MANIFEST_SUFFIX}`);
}

export interface SizedFile { name: string; sizeBytes: number }

function readDirents(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // cache dir not created yet — no downloads, not an error
  }
}

/** The scan of ONE directory: the cache dir itself (subdir null) or one model
 *  folder inside it. A folder holds exactly one model as far as the engine is
 *  concerned, so its rows are folded into one before they are returned. */
function scanOneDir(dirAbs: string, subdir: string | null): LocalDownload[] {
  const files: SizedFile[] = [];
  for (const ent of readDirents(dirAbs)) {
    if (!ent.isFile() || !isCacheFile(ent.name)) continue;   // notes, .tmp, anything else
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(path.join(dirAbs, ent.name)).size; } catch { continue; } // raced delete
    files.push({ name: ent.name, sizeBytes });
  }
  return foldOneDir(files, subdir);
}

/** The pure half of scanning one directory: group its (name, size) list into
 *  download rows. Shared by scanOneDir and scanOneDirAsync so the two can never
 *  disagree about what a folder holds. */
export function foldOneDir(files: SizedFile[], subdir: string | null): LocalDownload[] {
  const sets = new Map<string, LocalDownload>();
  // The projector is tracked apart from the sets on purpose — see hasProjector.
  let projectorBytes = 0;
  let projectorPartialBytes = 0;
  let hasProjector = false;
  for (const { name, sizeBytes } of files) {
    const published = /\.gguf$/i.test(name);
    const partial = /\.gguf\.partial$/i.test(name);
    const manifest = name.endsWith(`.gguf${MANIFEST_SUFFIX}`);
    // The final filename this entry belongs to ('X.gguf.partial' -> 'X.gguf',
    // 'X.gguf.download.json' -> 'X.gguf').
    const finalName = partial ? name.replace(/\.partial$/i, '')
      : manifest ? name.slice(0, -MANIFEST_SUFFIX.length)
      : name;
    // A vision projector is NOT a model and NOT one of the weight set's parts.
    // The router never lists it (it pairs it onto the model beside it), so
    // letting it through here would invent a model row nothing can serve, and —
    // worse — a `mmproj-…-00001-of-00002`-shaped name could be counted as a
    // published part of the set it sits next to.
    if (isVisionProjectorFile(finalName)) {
      if (published) { hasProjector = true; projectorBytes += sizeBytes; }
      else if (partial) { projectorPartialBytes += sizeBytes; }
      continue;
    }
    const part = PART_RE.exec(finalName);
    const firstFileName = part ? finalName.replace(PART_RE, `-00001-of-${part[2]}.gguf`) : finalName;
    let set = sets.get(firstFileName);
    if (!set) {
      set = {
        modelId: ggufIdFromFileName(firstFileName),
        firstFileName,
        partsDeclared: part ? Number(part[2]) : 1,
        partsPresent: 0,
        bytesPublished: 0,
        bytesPartial: 0,
        hasPartial: false,
        hasManifest: false,
        subdir,
        hasProjector: false,
        visionBytes: 0,
      };
      sets.set(firstFileName, set);
    }
    if (published) { set.partsPresent += 1; set.bytesPublished += sizeBytes; }
    else if (partial) { set.hasPartial = true; set.bytesPartial += sizeBytes; }
    else { set.hasManifest = true; }
  }
  const rows = [...sets.values()].sort((a, b) => a.firstFileName.localeCompare(b.firstFileName));
  if (subdir === null) return rows;
  if (rows.length === 0) {
    // No weights: nothing to list, except a lone projector (an incomplete download), which must be listed
    // or the user can never delete it.
    if (projectorBytes === 0 && projectorPartialBytes === 0) return [];
    return [{
      modelId: subdir,
      firstFileName: `${subdir}.gguf`,   // where its manifest would be, if it had one
      partsDeclared: 1,
      partsPresent: 0,                    // no weights → never complete, never offered
      bytesPublished: 0,
      bytesPartial: projectorPartialBytes,
      hasPartial: projectorPartialBytes > 0,
      hasManifest: false,
      subdir,
      hasProjector: projectorBytes > 0,
      visionBytes: projectorBytes,
    }];
  }
  // The engine names a folder's model by the FOLDER, so any other id would not answer. The whole folder is one
  // footprint (what deleteModel removes). Only the FIRST set's manifest is read: keep one set per folder.
  const primary = rows[0];
  for (const extra of rows.slice(1)) {
    primary.bytesPublished += extra.bytesPublished;
    primary.bytesPartial += extra.bytesPartial;
    primary.hasPartial = primary.hasPartial || extra.hasPartial;
    primary.hasManifest = primary.hasManifest || extra.hasManifest;
  }
  primary.modelId = subdir;
  primary.hasProjector = hasProjector;
  primary.visionBytes = projectorBytes;
  // A projector still arriving is in-flight bytes of THIS download.
  primary.bytesPartial += projectorPartialBytes;
  if (projectorPartialBytes > 0) primary.hasPartial = true;
  return [primary];
}

/** Ids of COMPLETE models with a published vision projector (what the router loads with `--mmproj`). Used
 *  only when the router gave no answer yet (not re-scanned, or off): else a new session settles as text-only
 *  and drops pictures. An explicit router answer always wins. */
export function visionModelIdsOnDisk(cacheDir: string): Set<string> {
  return new Set(
    scanLocalDownloads(cacheDir).filter((d) => isComplete(d) && d.hasProjector).map((d) => d.modelId),
  );
}

/** The engine-off view: complete downloads only. Every model list downstream (including the picker) relies
 *  on incomplete sets being omitted here. */
export function scanGgufCache(cacheDir: string): EngineModel[] {
  return toEngineModels(scanLocalDownloads(cacheDir));
}

function toEngineModels(downloads: LocalDownload[]): EngineModel[] {
  return downloads
    .filter(isComplete)
    .map((d) => ({
      id: d.modelId,
      sizeBytes: d.bytesPublished,
      loaded: false,
      state: 'unloaded' as const, // cache scan = engine-off view; nothing is resident
    }));
}

/** scanGgufCache without blocking — for the engine's model poll. Same filter,
 *  same shape; see scanLocalDownloadsAsync. */
export async function scanGgufCacheAsync(cacheDir: string): Promise<EngineModel[]> {
  return toEngineModels(await scanLocalDownloadsAsync(cacheDir));
}
