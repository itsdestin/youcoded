// Model folders OUTSIDE the app's own cache dir (card #333: an external drive, a shared models folder).
//
// WHY this is its own module and not more cache-scan: the app's own folder is scanned ONE level deep
// because that is exactly what `--models-dir` does, and its behaviour is byte-for-byte contract. An added
// folder is different in every way that matters: it can be deep, it can be slow (a USB drive), it can
// vanish at any moment, and the router never sees it - the app serves its models by writing one preset
// section per model (`model = <absolute path>`, probed: test-engine/probe-external-models.mjs). So this
// scan may be as deep as it likes, must be bounded and async, and decides ids itself.
//
// NOTHING here touches a file. Reading and listing only; deleting is engine-manager's, and removes only
// the `files` list this scan produced.
import * as fs from 'fs';
import * as path from 'path';
import type { DownloadManifest, InstalledLocalModel } from '../../shared/model-manager-types';
import { MANIFEST_SUFFIX, readManifestAsync } from '../models/download-manifest';
import { isHelperGgufFile, isVisionProjectorFile, parseGgufName, quantDescription } from '../models/quant-parser';
import { isWritablePresetPath } from './model-presets';
import { PART_RE, foldOneDir, ggufIdFromFileName, isCacheFile, type SizedFile } from './cache-scan';

/** How far a scan goes. Generous for any real model folder, small enough that a drive root cannot hang us.
 *  Hitting a limit never loses or deletes anything - the scan just reports what it found so far. */
export const SCAN_LIMITS = { maxDepth: 5, maxDirs: 4000, maxEntries: 20000, dirsInFlight: 2 } as const;

interface ExternalFile { path: string; name: string; sizeBytes: number }

/** One model found in an added folder. */
export interface ExternalModel {
  id: string;                  // filename minus .gguf (a split set: its first part)
  folderPath: string;          // the added folder this was found under
  dir: string;                 // the directory holding the files (== the manifest's directory)
  firstFileName: string;
  firstPath: string;           // what the preset's `model =` points at
  parts: number;
  partsPresent: number;
  complete: boolean;
  bytesPublished: number;
  bytesPartial: number;
  hasPartial: boolean;
  projectorPath: string | null; // the paired vision file, if any
  visionBytes: number;
  /** EVERY file a delete removes - parts, .partials, the manifest, the paired projector - and nothing else. */
  files: ExternalFile[];
  manifest: DownloadManifest | null;
}

export interface FolderScan {
  connected: boolean;
  models: ExternalModel[];
  truncated: boolean;
  /** Models found but not servable because a path character would corrupt the preset file. */
  skippedUnservable: number;
}

/** A path the preset file can carry. llama.cpp cuts a value at the first `#` or `;` (silently: wrong path,
 *  no error) and a line break would make the whole file unparsable, which is fatal for EVERY model at the
 *  next spawn (model-presets.ts header). So such a model is simply not served. */
export function isServablePath(p: string): boolean {
  // ONE rule, kept in model-presets.ts beside the file it protects (leading/trailing space is trimmed
  // silently by the parser, NUL and line breaks break it, # and ; cut the value).
  return isWritablePresetPath(p);
}

/** What the folder is called in the app: the drive's own label when the path says it (Linux/macOS mount
 *  points carry it), else the folder's name. Computed once when the folder is added and kept, so an
 *  unplugged drive can still be named. */
export function driveNameFor(folder: string): string {
  const norm = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  const mount = /^\/(?:run\/media|media)\/[^/]+\/([^/]+)/.exec(norm) ?? /^\/Volumes\/([^/]+)/.exec(norm) ?? /^\/mnt\/([^/]+)/.exec(norm);
  if (mount) return mount[1];
  const base = norm.split('/').pop() ?? '';
  if (!base || /^[A-Za-z]:$/.test(base)) return /^[A-Za-z]:/.test(norm) ? `Drive ${norm.slice(0, 2).toUpperCase()}` : (norm || folder);
  return base;
}

/** Folders whose children are mount points. */
const MOUNT_CONTAINER = /^\/(?:mnt|Volumes)$|^\/media(?:\/[^/]+)?$|^\/run\/media\/[^/]+$/;

const SKIP_DIR = /^(\.|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$)/i;

/** The name a file belongs to once its `.partial` / manifest suffix is off. */
function finalNameOf(name: string): string {
  if (/\.gguf\.partial$/i.test(name)) return name.replace(/\.partial$/i, '');
  if (name.endsWith(`.gguf${MANIFEST_SUFFIX}`)) return name.slice(0, -MANIFEST_SUFFIX.length);
  return name;
}
/** The first-part filename that names a file's model set (a split part maps to part 1). */
function setKeyOf(name: string): string {
  const fin = finalNameOf(name);
  const part = PART_RE.exec(fin);
  return part ? fin.replace(PART_RE, `-00001-of-${part[2]}.gguf`) : fin;
}

/** Pair a directory's projectors with its models. One model -> it gets the projector; several -> by NAME:
 *  every model whose parsed base name is part of the projector's name, the longest match(es) winning.
 *  Two quants of one model therefore BOTH get the projector (both load with vision).
 *  A projector joins a model's delete list ONLY when that model is its sole user: deleting one quant must
 *  never take away the vision file its sibling still needs (review 1, finding 1). */
function pairProjectors(models: ExternalModel[], projectors: ExternalFile[]): void {
  if (projectors.length === 0 || models.length === 0) return;
  const sorted = [...projectors].sort((a, b) => a.name.localeCompare(b.name));
  const users = new Map<ExternalFile, ExternalModel[]>();
  for (const p of sorted) {
    let matched: ExternalModel[] = [];
    if (models.length === 1) matched = [models[0]];
    else {
      const pn = p.name.toLowerCase();
      let bestLen = 0;
      for (const m of models) {
        const base = (parseGgufName(m.firstFileName)?.base ?? ggufIdFromFileName(m.firstFileName)).toLowerCase();
        if (!pn.includes(base)) continue;
        if (base.length > bestLen) { bestLen = base.length; matched = [m]; } else if (base.length === bestLen) matched.push(m);
      }
    }
    const free = matched.filter((m) => m.projectorPath === null);   // a model has at most one projector
    for (const m of free) { m.projectorPath = p.path; m.visionBytes = p.sizeBytes; }
    if (free.length) users.set(p, free);
  }
  for (const [p, list] of users) if (list.length === 1) list[0].files.push(p);
}

async function scanDirectory(dirAbs: string, folderPath: string, entries: fs.Dirent[]): Promise<ExternalModel[]> {
  const candidates = entries.filter((e) => e.isFile() && isCacheFile(e.name));
  const sized = (await Promise.all(candidates.map(async (e) => {
    try { return { name: e.name, sizeBytes: (await fs.promises.stat(path.join(dirAbs, e.name))).size }; }
    catch { return null; } // raced delete / unplugged mid-scan
  }))).filter((f): f is SizedFile => f !== null);
  const projectors: ExternalFile[] = [];
  const modelFiles: SizedFile[] = [];
  for (const f of sized) {
    const fin = finalNameOf(f.name);
    if (isVisionProjectorFile(fin)) {
      // Only a PUBLISHED projector counts. A projector's .partial/manifest are not a model's files.
      if (/\.gguf$/i.test(f.name)) projectors.push({ path: path.join(dirAbs, f.name), name: f.name, sizeBytes: f.sizeBytes });
      continue;
    }
    // A drafter/helper never becomes a model, and is never deleted with one.
    if (isHelperGgufFile(fin)) continue;
    modelFiles.push(f);
  }
  const downloads = foldOneDir(modelFiles, null);
  const out: ExternalModel[] = [];
  for (const d of downloads) {
    const mine = modelFiles.filter((f) => setKeyOf(f.name) === d.firstFileName);
    const m: ExternalModel = {
      id: d.modelId, folderPath, dir: dirAbs, firstFileName: d.firstFileName,
      firstPath: path.join(dirAbs, d.firstFileName),
      parts: d.partsDeclared, partsPresent: d.partsPresent, complete: d.partsPresent >= d.partsDeclared,
      bytesPublished: d.bytesPublished, bytesPartial: d.bytesPartial, hasPartial: d.hasPartial,
      projectorPath: null, visionBytes: 0,
      files: mine.map((f) => ({ path: path.join(dirAbs, f.name), name: f.name, sizeBytes: f.sizeBytes })),
      manifest: d.hasManifest ? await readManifestAsync(dirAbs, d.firstFileName) : null,
    };
    out.push(m);
  }
  pairProjectors(out, projectors);
  return out;
}

/** Walk an added folder. Async, bounded (SCAN_LIMITS), never follows a link (`Dirent.isFile()` and
 *  `isDirectory()` are both false for one - the same rule cache-scan relies on), skips hidden and
 *  recycle-bin folders. Throws only if the ROOT cannot be read (the caller reads that as "not connected"). */
export async function scanModelFolder(root: string, limits = SCAN_LIMITS, mountContainer: RegExp = MOUNT_CONTAINER): Promise<FolderScan> {
  const rootEntries = await fs.promises.readdir(root, { withFileTypes: true });
  // A folder with NOTHING in it that sits on the same device as its parent is a leftover mount point
  // (an fstab/manual mount that is not mounted right now), not a plugged-in empty drive - a mounted drive
  // has its own device. Reading it as "connected, zero models" would wipe the remembered rows (review 1, #2).
  // Only where mount points actually live (/mnt, /media, /run/media/<user>, /Volumes): an empty folder the
  // user made anywhere else is a plain "0 models" (approved), not an unplugged drive.
  if (rootEntries.length === 0 && mountContainer.test(path.dirname(root).replace(/\\/g, '/'))) {
    const [rs, ps] = await Promise.all([fs.promises.stat(root), fs.promises.stat(path.dirname(root))]);
    if (rs.dev === ps.dev) throw new Error('empty mount point');
  }
  const models: ExternalModel[] = [];
  let truncated = false; let dirs = 0; let entriesSeen = 0;
  let level: { dir: string; entries: fs.Dirent[] | null }[] = [{ dir: root, entries: rootEntries }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: { dir: string; entries: fs.Dirent[] | null }[] = [];
    for (let i = 0; i < level.length; i += limits.dirsInFlight) {
      const batch = level.slice(i, i + limits.dirsInFlight);
      const results = await Promise.all(batch.map(async (item) => {
        let entries = item.entries;
        if (!entries) { try { entries = await fs.promises.readdir(item.dir, { withFileTypes: true }); } catch { return { found: [] as ExternalModel[], subs: [] as string[] }; } }
        entriesSeen += entries.length;
        const subs = entries.filter((e) => e.isDirectory() && !SKIP_DIR.test(e.name)).map((e) => path.join(item.dir, e.name));
        return { found: await scanDirectory(item.dir, root, entries), subs };
      }));
      for (const r of results) {
        models.push(...r.found);
        dirs += 1;
        if (depth < limits.maxDepth) for (const s of r.subs) next.push({ dir: s, entries: null });
        else if (r.subs.length) truncated = true;
      }
      if (dirs + next.length > limits.maxDirs || entriesSeen > limits.maxEntries) { truncated = true; next.length = Math.max(0, Math.min(next.length, limits.maxDirs - dirs)); if (entriesSeen > limits.maxEntries) next.length = 0; }
    }
    level = next.sort((a, b) => a.dir.localeCompare(b.dir));
  }
  models.sort((a, b) => a.dir.localeCompare(b.dir) || a.firstFileName.localeCompare(b.firstFileName));
  let skippedUnservable = 0;
  const kept = models.filter((m) => {
    if (m.complete && !isServablePath(m.firstPath)) { skippedUnservable += 1; return false; }
    return true;
  });
  return { connected: true, models: kept, truncated, skippedUnservable };
}

/** Is `p` a directory right now? false for missing, a file, or an unreachable drive. */
export async function isDirectory(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

/** What the app last saw in each added folder, kept in memory. Refreshes are SINGLE-FLIGHT and happen
 *  only when something asks (Settings opening the list, a download/delete finishing, an engine start) -
 *  never on the 10-second model poll and never from the preset writer, which read this synchronously
 *  from memory so a slow drive cannot stall either.
 *
 *  A folder that does not answer within `timeoutMs` is treated as away for that round and its old rows
 *  are kept; the late answer is ignored (nothing awaits it any more). A kernel-hung mount still holds one
 *  of libuv's worker threads until the OS gives up - nothing can cancel that. */
export class ModelFolderIndex {
  private state = new Map<string, FolderScan>();
  private running: Promise<void> | null = null;
  private again = false;
  private wanted: string[] = [];
  private readonly timeoutMs: number;

  constructor(opts: { scan?: (root: string) => Promise<FolderScan>; isDir?: (p: string) => Promise<boolean>; timeoutMs?: number } = {}) {
    this.scan = opts.scan ?? scanModelFolder;
    this.isDir = opts.isDir ?? isDirectory;
    this.timeoutMs = opts.timeoutMs ?? 3000;
  }
  private readonly scan: (root: string) => Promise<FolderScan>;
  private readonly isDir: (p: string) => Promise<boolean>;

  /** The last scan of one folder, or undefined when it has never been scanned. */
  get(folderPath: string): FolderScan | undefined { return this.state.get(folderPath); }

  /** Forget a folder (removed from the list). */
  drop(folderPath: string): void { this.state.delete(folderPath); this.wanted = this.wanted.filter((p) => p !== folderPath); }

  private away(p: string): void {
    const prev = this.state.get(p);
    this.state.set(p, { connected: false, models: prev?.models ?? [], truncated: prev?.truncated ?? false, skippedUnservable: prev?.skippedUnservable ?? 0 });
  }

  private async one(p: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), this.timeoutMs); });
    try {
      const work = (async () => (await this.isDir(p)) ? await this.scan(p) : null)();
      work.catch(() => {}); // a late failure after the timeout must not become an unhandled rejection // benign: a late failure after the timeout must not become an unhandled rejection
      const got = await Promise.race([work, timedOut]);
      if (!this.wanted.includes(p)) return;   // removed while we waited
      if (got === 'timeout' || got === null) this.away(p); else this.state.set(p, got);
    } catch { if (this.wanted.includes(p)) this.away(p); }
    finally { if (timer) clearTimeout(timer); }
  }

  /** Re-scan these folders. A call during a scan joins it and the scan runs once more afterwards, so a
   *  caller always gets a result at least as new as its own request. */
  refresh(folderPaths: readonly string[]): Promise<void> {
    this.wanted = [...folderPaths];
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (const p of [...this.wanted]) await this.one(p);
        } while (this.again);
      } finally { this.running = null; }
    })();
    return this.running;
  }
}

/** One added folder as the list sees it: live from a scan, or remembered while unplugged. */
export interface ResolvedFolder {
  path: string;
  name: string;
  connected: boolean;
  /** Connected: the models found (deduped). Unplugged: empty - use `away`. */
  models: ExternalModel[];
  /** Unplugged: the remembered rows, deduped the same way. */
  away: InstalledLocalModel[];
}

/** Apply "first folder wins": the app's own models, then each added folder in order added. A model whose
 *  id an earlier holder already has is dropped from the list (never touched on disk). */
export function resolveFolders(
  ownIds: Iterable<string>,
  folders: readonly { path: string; name: string; seen: readonly InstalledLocalModel[] }[],
  index: Pick<ModelFolderIndex, 'get'>,
): ResolvedFolder[] {
  const held = new Set<string>(ownIds);
  return folders.map((f) => {
    const scan = index.get(f.path);
    const connected = scan?.connected === true;
    if (connected) {
      const models = scan!.models.filter((m) => { if (held.has(m.id)) return false; held.add(m.id); return true; });
      return { path: f.path, name: f.name, connected: true, models, away: [] };
    }
    const away = f.seen.filter((r) => { if (held.has(r.id)) return false; held.add(r.id); return true; });
    return { path: f.path, name: f.name, connected: false, models: [], away };
  });
}

/** The Installed-list row for a model found in an added folder. Mirrors engine-manager's rows for the app's
 *  own folder, minus the repair/backfill steps (those only ever touch the app's own folder). null = nothing
 *  worth showing (an empty leftover). */
export function toInstalledRow(m: ExternalModel, folder: { path: string; name: string }): InstalledLocalModel | null {
  const inFlight = !m.complete && m.manifest != null && m.manifest.completedAt == null;
  const bytes = m.bytesPublished + m.bytesPartial + m.visionBytes;
  if (!m.complete && bytes === 0 && !inFlight) return null;
  const parsed = parseGgufName(m.firstFileName);
  return {
    id: m.id,
    sizeBytes: bytes,
    quant: (inFlight ? m.manifest?.quant : undefined) ?? parsed?.quant ?? null,
    quantDescription: parsed ? quantDescription(parsed.quant) : null,
    parts: m.parts,
    status: m.complete ? 'complete' : inFlight ? 'unfinished' : 'untraceable',
    partsPresent: m.partsPresent,
    totalSizeBytes: inFlight ? m.manifest!.totalSizeBytes : null,
    repo: m.manifest?.repo ?? null,
    vision: m.projectorPath ? 'ready' : 'none',
    visionBytes: m.projectorPath ? m.visionBytes : null,
    folder: { path: folder.path, name: folder.name, connected: true },
    files: m.files.map((f) => ({ name: f.name, sizeBytes: f.sizeBytes })),
  };
}

/** Why a folder cannot be added, or null when it can. `own` = the app's own folder, `others` = folders
 *  already added. Paths are compared after realpath, case-folded where the file system is case-blind
 *  (Windows, macOS), so `D:\\Models` and `d:\\models\\` are one folder. Refuses a folder that CONTAINS or sits INSIDE
 *  another (the same file would be listed twice, and a delete could reach the app's own models), and
 *  places a scan must never walk: the file-system root, a drive root, the home folder. */
export async function folderRefusal(
  candidate: string, own: string, others: readonly string[], home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (!path.isAbsolute(candidate)) return 'Choose a folder by its full path.';
  let real: string;
  try {
    real = await fs.promises.realpath(candidate);
    if (!(await fs.promises.stat(real)).isDirectory()) return `${candidate} is not a folder.`;
  } catch { return `The folder ${candidate} could not be opened. Check that it exists and the drive is connected.`; }
  const fold = (p: string) => {
    const n = path.resolve(p).replace(/[\\/]+$/, '');
    return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
  };
  const c = fold(real);
  if (path.parse(real).root === real || c === '' ) return 'That is a whole drive. Choose the folder that holds your models.';
  const realHome = await fs.promises.realpath(home).catch(() => home);
  if (c === fold(realHome)) return 'That is your home folder. Choose the folder that holds your models.';
  const sep = platform === 'win32' ? '\\' : '/';
  const within = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);
  const ownReal = fold(await fs.promises.realpath(own).catch(() => own));
  if (within(c, ownReal)) return 'That is already the app\'s own model folder.';
  if (within(ownReal, c)) return 'That folder contains the app\'s own model folder. Choose a folder that does not.';
  for (const o of others) {
    const f = fold(await fs.promises.realpath(o).catch(() => o));
    if (c === f) return 'That folder is already in the list.';
    if (within(c, f) || within(f, c)) return 'That folder overlaps one already in the list.';
  }
  return null;
}
