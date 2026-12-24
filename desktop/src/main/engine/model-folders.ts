// Model folders outside the app's own cache dir. They can be deep, slow or vanish, and the router never
// scans them (each model is served by a preset section with its absolute path), so scans are bounded and async.
// Read-only: engine-manager deletes, and only the `files` this scan lists.
import * as fs from 'fs';
import * as path from 'path';
import type { DownloadManifest, InstalledLocalModel } from '../../shared/model-manager-types';
import { MANIFEST_SUFFIX, readManifestAsync, downloadTotalBytes } from '../models/download-manifest';
import { isHelperGgufFile, isVisionProjectorFile, parseGgufName, quantDescription } from '../models/quant-parser';
import { isWritablePresetPath } from './model-presets';
import { PART_RE, foldOneDir, ggufIdFromFileName, isCacheFile, type SizedFile } from './cache-scan';

/** How far a scan goes. Generous for any real model folder, small enough that a drive root cannot hang us.
 *  Hitting a limit never loses or deletes anything - the scan just reports what it found so far. */
export const SCAN_LIMITS = { maxDepth: 5, maxDirs: 4000, maxEntries: 20000, dirsInFlight: 2 } as const;

interface ExternalFile { path: string; name: string; sizeBytes: number; mtimeMs?: number /* when last changed, for the unchanged-folder check */ }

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

/** One folder's last read, so an unchanged folder is not read again. `files` are re-stat'ed by name because
 *  a file replaced in place does not change its folder's modification time. */
export interface DirCacheEntry {
  mtimeMs: number;
  entries: number;
  subs: string[];
  models: ExternalModel[];
  files: { path: string; sizeBytes: number; mtimeMs: number }[];
}
export type DirCache = Map<string, DirCacheEntry>;

export interface FolderScan {
  connected: boolean;
  models: ExternalModel[];
  truncated: boolean;
  /** A read failed part-way (drive pulled or flaky): the result must never shrink the remembered list
   *  or the settings file. */
  unreliable?: boolean;
  /** Models found but not servable because a path character would corrupt the preset file. */
  skippedUnservable: number;
}

/** A path the preset file can carry (the rule lives in model-presets.ts). A model that fails it is not
 *  served: a bad preset line can stop EVERY local model at the next spawn. */
export function isServablePath(p: string): boolean {
  return isWritablePresetPath(p);
}

/** The folder's display name: the drive label when a Linux/macOS mount path carries it, else the folder's
 *  name. Stored when the folder is added, so an unplugged drive can still be named. */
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

// node_modules: a models folder inside a project can hold thousands of package folders and no model.
const SKIP_DIR = /^(\.|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$|node_modules$)/i;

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

/** "mmproj-F16.gguf", "mmproj-model-f16.gguf": a projector whose name says nothing about which model it is for. */
function isGenericProjectorName(name: string): boolean {
  const rest = name.toLowerCase().replace(/\.gguf$/, '').replace(/mmproj|projector|model|bf16|fp16|fp32|f16|f32|q8_0|q4_k_m|q4_0/g, '').replace(/[-_. ]+/g, '');
  return rest === '';
}

/** Pair a folder's projectors with its models by name, longest base-name match winning (so two quants both
 *  get it). It joins a delete list only for a SOLE user, so deleting one quant keeps its sibling's vision file. */
function pairProjectors(models: ExternalModel[], projectors: ExternalFile[]): void {
  if (projectors.length === 0 || models.length === 0) return;
  const sorted = [...projectors].sort((a, b) => a.name.localeCompare(b.name));
  const users = new Map<ExternalFile, ExternalModel[]>();
  for (const p of sorted) {
    let matched: ExternalModel[] = [];
    // Only a generic name may attach to the lone model: a named projector left over from a removed model
    // must not be wired into (and deleted with) a stranger.
    if (models.length === 1 && isGenericProjectorName(p.name)) matched = [models[0]];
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

async function scanDirectory(dirAbs: string, folderPath: string, entries: fs.Dirent[], onFail: () => void): Promise<ExternalModel[]> {
  const candidates = entries.filter((e) => e.isFile() && isCacheFile(e.name));
  const mtimes = new Map<string, number>();
  const sized = (await Promise.all(candidates.map(async (e) => {
    try { const st = await fs.promises.stat(path.join(dirAbs, e.name)); mtimes.set(e.name, st.mtimeMs); return { name: e.name, sizeBytes: st.size }; }
    catch { onFail(); return null; } // raced delete / unplugged mid-scan: the look is incomplete
  }))).filter((f): f is SizedFile => f !== null);
  const projectors: ExternalFile[] = [];
  const modelFiles: SizedFile[] = [];
  for (const f of sized) {
    const fin = finalNameOf(f.name);
    if (isVisionProjectorFile(fin)) {
      // Only a PUBLISHED projector counts. A projector's .partial/manifest are not a model's files.
      if (/\.gguf$/i.test(f.name)) projectors.push({ path: path.join(dirAbs, f.name), name: f.name, sizeBytes: f.sizeBytes, mtimeMs: mtimes.get(f.name) });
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
      files: mine.map((f) => ({ path: path.join(dirAbs, f.name), name: f.name, sizeBytes: f.sizeBytes, mtimeMs: mtimes.get(f.name) })),
      manifest: d.hasManifest ? await readManifestAsync(dirAbs, d.firstFileName) : null,
    };
    out.push(m);
  }
  pairProjectors(out, projectors);
  return out;
}

/** Is `root` an unmounted leftover mount point (empty, under a mount folder, same device as its parent)?
 *  Scans and downloads must treat it as not connected, or a model lands on the computer's own disk. */
export async function isLeftoverMountPoint(root: string, entries?: readonly unknown[], mountContainer: RegExp = MOUNT_CONTAINER): Promise<boolean> {
  const listing = entries ?? await fs.promises.readdir(root);
  if (listing.length !== 0 || !mountContainer.test(path.dirname(root).replace(/\\/g, '/'))) return false;
  const [rs, ps] = await Promise.all([fs.promises.stat(root), fs.promises.stat(path.dirname(root))]);
  return rs.dev === ps.dev;
}

/** Walk an added folder. Async, bounded (SCAN_LIMITS), never follows a link (`Dirent.isFile()` and
 *  `isDirectory()` are both false for one - the same rule cache-scan relies on), skips hidden and
 *  recycle-bin folders. Throws only if the ROOT cannot be read (the caller reads that as "not connected"). */
export async function scanModelFolder(root: string, limits = SCAN_LIMITS, mountContainer: RegExp = MOUNT_CONTAINER, cache?: DirCache): Promise<FolderScan> {
  const rootEntries = await fs.promises.readdir(root, { withFileTypes: true });
  // A leftover mount point read as "connected, zero models" would wipe the remembered rows. An empty
  // folder anywhere else is a plain "0 models".
  if (await isLeftoverMountPoint(root, rootEntries, mountContainer)) throw new Error('empty mount point');
  const models: ExternalModel[] = [];
  let truncated = false; let unreliable = false; let dirs = 0; let entriesSeen = 0;
  const onFail = () => { unreliable = true; };
  const fresh: DirCache = new Map();   // this pass's record of every folder it saw (replaces `cache` when done)
  let level: { dir: string; entries: fs.Dirent[] | null }[] = [{ dir: root, entries: rootEntries }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: { dir: string; entries: fs.Dirent[] | null }[] = [];
    for (let i = 0; i < level.length; i += limits.dirsInFlight) {
      const batch = level.slice(i, i + limits.dirsInFlight);
      const results = await Promise.all(batch.map(async (item) => {
        const hit = cache ? await reuseDir(item.dir, cache.get(item.dir)) : null;
        if (hit) {
          fresh.set(item.dir, hit);
          entriesSeen += hit.entries;
          return { found: hit.models, subs: hit.subs };
        }
        let entries = item.entries;
        let before: fs.Stats | null = null;
        if (cache) { try { before = await fs.promises.stat(item.dir); } catch { /* the read below reports it */ } } // benign: a failed stat only means this folder is not cached this time
        if (!entries) { try { entries = await fs.promises.readdir(item.dir, { withFileTypes: true }); } catch { onFail(); return { found: [] as ExternalModel[], subs: [] as string[] }; } }
        entriesSeen += entries.length;
        const subs = entries.filter((e) => e.isDirectory() && !SKIP_DIR.test(e.name)).map((e) => path.join(item.dir, e.name));
        let dirBad = false;
        const found = await scanDirectory(item.dir, root, entries, () => { dirBad = true; onFail(); });
        // Only a clean look is remembered: a half-failed folder must be read again next time.
        if (before && !dirBad) {
          fresh.set(item.dir, {
            mtimeMs: before.mtimeMs, entries: entries.length, subs, models: found,
            files: found.flatMap((m) => m.files).map((f) => ({ path: f.path, sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs ?? -1 })),
          });
        }
        return { found, subs };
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
  if (cache) { cache.clear(); for (const [k, v] of fresh) cache.set(k, v); }
  models.sort((a, b) => a.dir.localeCompare(b.dir) || a.firstFileName.localeCompare(b.firstFileName));
  let skippedUnservable = 0;
  const kept = models.filter((m) => {
    if (m.complete && !isServablePath(m.firstPath)) { skippedUnservable += 1; return false; }
    return true;
  });
  return { connected: true, models: kept, truncated, unreliable, skippedUnservable };
}

/** The cached look at `dir` if it is still true, else null (read it again). True = the folder's own
 *  modification time is unchanged AND every model file recorded there still has its size and time. */
async function reuseDir(dir: string, c: DirCacheEntry | undefined): Promise<DirCacheEntry | null> {
  if (!c) return null;
  try {
    if ((await fs.promises.stat(dir)).mtimeMs !== c.mtimeMs) return null;
    const now = await Promise.all(c.files.map((f) => fs.promises.stat(f.path)));
    for (let i = 0; i < now.length; i++) {
      const was = c.files[i];
      // -1 = the time was never recorded for this file: it cannot be vouched for, so read the folder again.
      if (was.mtimeMs === -1 || now[i].size !== was.sizeBytes || now[i].mtimeMs !== was.mtimeMs) return null;
    }
    return c;
  } catch { return null; } // benign: any failure just means "read the folder again", the safe answer
}

/** Is `p` a directory right now? false for missing, a file, or an unreachable drive. */
export async function isDirectory(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

/** The last scan of each added folder, in memory. Only refresh() reads a drive: the model poll and preset
 *  writer read this synchronously so a slow drive cannot stall them. A folder that exceeds `timeoutMs` shows
 *  as away with its old rows kept; nothing can cancel a hung mount's worker thread. */
export class ModelFolderIndex {
  private state = new Map<string, FolderScan>();
  private running: Promise<void> | null = null;
  private again = false;
  private wanted: string[] = [];
  /** When the last full pass finished (ms since epoch) - lets a plain reader skip a pass that just ran. */
  private lastDone = Number.NEGATIVE_INFINITY;
  /** Timed-out scans still running. Never start another for one: each holds one of libuv's few worker
   *  threads, shared with all async fs in the app. */
  private stuck = new Set<string>();
  private readonly timeoutMs: number;

  constructor(opts: { scan?: (root: string, cache?: DirCache) => Promise<FolderScan>; isDir?: (p: string) => Promise<boolean>; timeoutMs?: number; now?: () => number } = {}) {
    this.scan = opts.scan ?? ((root, cache) => scanModelFolder(root, SCAN_LIMITS, MOUNT_CONTAINER, cache));
    this.isDir = opts.isDir ?? isDirectory;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.now = opts.now ?? Date.now;
  }
  private readonly scan: (root: string, cache?: DirCache) => Promise<FolderScan>;
  /** Per added folder, what each sub-folder looked like last time (in memory only - never saved or synced). */
  private dirCaches = new Map<string, DirCache>();
  /** Counts every change to what the index knows, so a screen can ask "anything new since I last looked?". */
  version = 0;
  private readonly isDir: (p: string) => Promise<boolean>;
  private readonly now: () => number;

  /** The last scan of one folder, or undefined when it has never been scanned. */
  get(folderPath: string): FolderScan | undefined { return this.state.get(folderPath); }

  /** Forget a folder (removed from the list). */
  drop(folderPath: string): void { this.dirCaches.delete(folderPath); this.version++; this.state.delete(folderPath); this.stuck.delete(folderPath); this.wanted = this.wanted.filter((p) => p !== folderPath); }

  private away(p: string): void {
    this.version++;
    const prev = this.state.get(p);
    this.state.set(p, { connected: false, models: prev?.models ?? [], truncated: prev?.truncated ?? false, skippedUnservable: prev?.skippedUnservable ?? 0 });
  }

  /** Take a finished scan. An `unreliable` one keeps what was known before. */
  private take(p: string, got: FolderScan): void {
    this.version++;
    const prev = this.state.get(p);
    if (got.unreliable && prev?.connected) { this.state.set(p, { ...prev, unreliable: true }); return; }
    this.state.set(p, got);
  }

  private cacheFor(p: string): DirCache { let c = this.dirCaches.get(p); if (!c) { c = new Map(); this.dirCaches.set(p, c); } return c; }

  private async one(p: string): Promise<void> {
    if (this.stuck.has(p)) { this.away(p); return; }   // still waiting on the last look: do not stack another
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), this.timeoutMs); });
    try {
      const work = (async () => (await this.isDir(p)) ? await this.scan(p, this.cacheFor(p)) : null)();
      const got = await Promise.race([work, timedOut]);
      if (got === 'timeout') {
        this.stuck.add(p);
        // When the drive finally answers, use it if the folder is still wanted: it is a fresh look.
        work.then((late) => { this.stuck.delete(p); if (late && this.wanted.includes(p)) this.take(p, late); }, () => { this.stuck.delete(p); }); // benign: a late failure after the timeout is already shown as not connected
        if (this.wanted.includes(p)) this.away(p);
        return;
      }
      if (!this.wanted.includes(p)) return;   // removed while we waited
      if (got === null) this.away(p); else this.take(p, got);
    } catch { if (this.wanted.includes(p)) this.away(p); }
    finally { if (timer) clearTimeout(timer); }
  }

  /** Re-scan. A call during a scan queues one more pass, so the result is at least as new as the request.
   *  `maxAgeMs` marks a reader: it accepts a recent or in-flight pass and never queues another. */
  refresh(folderPaths: readonly string[], opts: { maxAgeMs?: number } = {}): Promise<void> {
    this.wanted = [...folderPaths];
    const reader = opts.maxAgeMs !== undefined;
    if (reader && !this.running && this.now() - this.lastDone < opts.maxAgeMs!) return Promise.resolve();
    if (this.running) { if (!reader) this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (const p of [...this.wanted]) await this.one(p);
        } while (this.again);
        this.lastDone = this.now();
      } finally { this.running = null; }
    })();
    return this.running;
  }

  /** Has any root's presence changed since its last scan? Stats roots only (time-boxed); true means
   *  refresh. A never-scanned folder counts as unchanged. */
  async rootsChanged(folderPaths: readonly string[]): Promise<boolean> {
    // One check at a time, and none on a folder whose last scan is still hanging: a stat on a hung mount
    // holds a worker thread, and a screen polling every few seconds must not stack them.
    if (this.probing) return false;
    this.probing = true;
    try {
      const answers = await Promise.all(folderPaths.map(async (p) => {
        const prev = this.state.get(p);
        if (!prev || this.stuck.has(p) || this.probeHung.has(p)) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const asking = this.isDir(p);
          asking.then(() => this.probeHung.delete(p), () => this.probeHung.delete(p)); // benign: isDir never rejects; this only clears the hung mark
          const here = await Promise.race([asking, new Promise<boolean>((r) => { timer = setTimeout(() => { this.probeHung.add(p); r(prev.connected); }, 1500); })]);
          return here !== prev.connected;
        } finally { if (timer) clearTimeout(timer); }
      }));
      return answers.some(Boolean);
    } finally { this.probing = false; }
  }
  private probing = false;
  private probeHung = new Set<string>();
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
    totalSizeBytes: inFlight ? downloadTotalBytes(m.manifest!) : null,
    ...(inFlight && m.manifest!.pausedAt ? { paused: true } : {}),
    repo: m.manifest?.repo ?? null,
    vision: m.projectorPath ? 'ready' : 'none',
    visionBytes: m.projectorPath ? m.visionBytes : null,
    folder: { path: folder.path, name: folder.name, connected: true },
    files: m.files.map((f) => ({ name: f.name, sizeBytes: f.sizeBytes })),
  };
}

/** Why a folder cannot be added, or null. Refuses overlap with the app's folder or another added one (files
 *  listed twice; a delete could reach the app's models), and roots and the home folder (too big to walk). */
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
