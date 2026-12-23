// The computer's folders for the remote file picker: starting places, one folder, and search by name. Reads only.
// `refusePrivate` (a visiting screen) leaves out everything on the phone deny list, so a refused file is never even named.
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import path from 'path';
import { canonicalize } from '../shared/artifacts/canonicalize';
import type { ComputerFile, ComputerFilesAnswer, ComputerPlaces } from '../shared/computer-files';
import { resolveRgPath } from './harness/tools/grep';
import { isPhoneDeniedPath } from './harness/tools/credential-paths';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from './phone-read-deny';
import { mapLimit } from './map-limit';

interface Opts { foldersOnly?: boolean; refusePrivate?: boolean }

const MAX_LISTED = 3000;
const MAX_FOUND = 200;
const SEARCH_MS = 8000;
/** Folders are found by reading them here, nearest first, so this part stops sooner. */
const WALK_MS = 2500;
const RECENT_COUNT = 6;
/** Folder counts are a nicety: a folder on a dead network drive must not hold up the list. */
const COUNT_MS = 1000;
const MAX_COUNTED = 300;
const SKIP_WALK = new Set(['node_modules', '__pycache__', '$recycle.bin', 'system volume information']);
/** Not real files; walking them never ends. */
const SKIP_ROOTS = new Set(['/proc', '/sys', '/dev', '/run']);

const isHidden = (name: string) => name.startsWith('.');

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  const late = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); });
  // benign: a folder that cannot be read simply has no count
  return Promise.race([work.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

/** By name only: callers list a folder whose real path was already judged, and links go through isPhoneDeniedFile. */
const homeCanonical = canonicalize(os.homedir(), null);
const deniedByName = (abs: string): boolean => isPhoneDeniedPath(canonicalize(abs, null), homeCanonical);

function trailOf(dir: string): string {
  const rel = path.relative(os.homedir(), dir);
  if (rel === '') return 'Home';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return dir;
  return ['Home', ...rel.split(path.sep)].join(' › ');
}
const WHOLE = 'Whole computer';
const nameOf = (dir: string): string => (path.relative(os.homedir(), dir) === '' ? 'Home' : path.basename(dir) || (dir === '/' ? WHOLE : dir));

/** Folder or file, with links followed. Null: neither, gone, or private. */
async function kindOf(dir: string, d: fs.Dirent, opts: Opts): Promise<{ abs: string; isFolder: boolean } | null> {
  const abs = path.join(dir, d.name);
  if (opts.refusePrivate && deniedByName(abs)) return null;
  if (!d.isSymbolicLink()) return d.isDirectory() ? { abs, isFolder: true } : d.isFile() ? { abs, isFolder: false } : null;
  if (opts.refusePrivate && await isPhoneDeniedFile(abs)) return null;
  const st = await fs.promises.stat(abs).catch(() => null); // benign: a link to nothing is not listed
  return st?.isDirectory() ? { abs, isFolder: true } : st?.isFile() ? { abs, isFolder: false } : null;
}

const countItems = (dir: string) => within(fs.promises.readdir(dir).then((n) => n.filter((x) => !isHidden(x)).length), COUNT_MS);

async function fileRow(abs: string, folder?: string): Promise<ComputerFile> {
  const st = await fs.promises.stat(abs).catch(() => null); // benign: the row shows without a size and date
  return {
    name: path.basename(abs), path: abs, isFolder: false,
    ...(st ? { sizeBytes: st.size, mtimeMs: st.mtimeMs } : {}),
    ...(folder !== undefined ? { folder } : {}),
  };
}

function errorOf(e: any): ComputerFilesAnswer {
  const code: string | undefined = e?.code;
  if (code === 'ENOENT') return { ok: false, error: 'not-found' };
  if (code === 'ENOTDIR') return { ok: false, error: 'not-a-folder' };
  if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: 'permission-denied' };
  return { ok: false, error: 'unavailable' };
}

const isFolderPath = (p: unknown): p is string => typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0');

/** Folders by name, then files newest first. Hidden names are left out, as in the system's own picker. */
export async function listComputerFolder(dir: unknown, opts: Opts = {}): Promise<ComputerFilesAnswer> {
  if (!isFolderPath(dir)) return { ok: false, error: 'bad-request' };
  if (opts.refusePrivate && await isPhoneDeniedFile(dir)) return { ok: false, error: KEPT_ON_COMPUTER };
  try {
    // The names below are judged under the real path, so a link to a folder cannot dress one up.
    const real = await fs.promises.realpath(dir);
    const dirents = (await fs.promises.readdir(real, { withFileTypes: true })).filter((d) => !isHidden(d.name));
    const kinds = (await mapLimit(dirents, 64, (d) => kindOf(real, d, opts))).filter((k) => k !== null);
    const folders = kinds.filter((k) => k.isFolder).map((k) => k.abs)
      .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }));
    const folderRows = await mapLimit(folders.slice(0, MAX_LISTED), 16, async (abs, i): Promise<ComputerFile> => {
      const itemCount = i < MAX_COUNTED ? await countItems(abs) : undefined;
      return { name: path.basename(abs), path: abs, isFolder: true, ...(itemCount !== undefined ? { itemCount } : {}) };
    });
    const files = opts.foldersOnly ? [] : kinds.filter((k) => !k.isFolder);
    const fileRows = (await mapLimit(files, 64, (k) => fileRow(k.abs)))
      .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.name.localeCompare(b.name));
    const all = [...folderRows, ...fileRows];
    return {
      ok: true, path: real, name: nameOf(real), trail: trailOf(real),
      entries: all.slice(0, MAX_LISTED), truncated: folders.length + fileRows.length > MAX_LISTED,
    };
  } catch (e) {
    return errorOf(e);
  }
}

/** Every folder below `root`, nearest first, until `visit` says stop or time runs out. True = finished. */
async function walk(root: string, opts: Opts, ms: number, maxDepth: number, wants: (name: string) => boolean, visit: (abs: string, isFolder: boolean) => boolean): Promise<boolean> {
  const until = Date.now() + ms;
  let level = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth >= maxDepth) return true;
    const next: string[] = [];
    let stopped = false;
    await mapLimit(level, 16, async (dir) => {
      if (stopped || Date.now() > until) { stopped = true; return; }
      const dirents = await within(fs.promises.readdir(dir, { withFileTypes: true }), COUNT_MS);
      for (const d of dirents ?? []) {
        if (isHidden(d.name) || d.isSymbolicLink()) continue; // links can loop
        const isFolder = d.isDirectory();
        // Judged first and cheaply: a home folder can hold millions of files.
        if (!isFolder && (!d.isFile() || !wants(d.name))) continue;
        const abs = path.join(dir, d.name);
        if (opts.refusePrivate && deniedByName(abs)) continue;
        if ((!isFolder || wants(d.name)) && visit(abs, isFolder)) { stopped = true; return; }
        if (isFolder && !SKIP_WALK.has(d.name.toLowerCase()) && !SKIP_ROOTS.has(abs)) next.push(abs);
      }
    });
    if (stopped) return false;
    level = next;
  }
  return true;
}

/** Files whose name holds `q`, by the bundled ripgrep: a whole home folder in seconds, without holding up the app. Null: it
 *  could not run here. */
function findFiles(root: string, q: string, opts: Opts): Promise<{ files: string[]; finished: boolean } | null> {
  const literal = q.replace(/[\\*?[\]{}!]/g, '\\$&');
  const args = ['--no-config', '--files', '--null', '--no-ignore', '--no-messages',
    ...[...SKIP_WALK].flatMap((n) => ['--iglob', `!${n}`]), ...(root === '/' ? [...SKIP_ROOTS].flatMap((n) => ['--glob', `!${n}`]) : []),
    '--iglob', `*${literal}*`, '.'];
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try { child = spawn(resolveRgPath(), args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve(null); return; }
    const files: string[] = [];
    let rest = '';
    let over = false;
    const stop = () => { over = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, SEARCH_MS);
    child.stdout!.setEncoding('utf8').on('data', (text: string) => {
      const parts = (rest + text).split('\0');
      rest = parts.pop() ?? '';
      for (const p of parts) {
        if (over) return;
        const abs = path.join(root, p);
        if (opts.refusePrivate && deniedByName(abs)) continue;
        files.push(abs);
        if (files.length >= MAX_FOUND) stop();
      }
    });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => { clearTimeout(timer); resolve({ files, finished: !over }); });
  });
}

/** By name, anywhere below `dir` (the home folder when absent). */
export async function searchComputerFiles(dir: unknown, query: unknown, opts: Opts = {}): Promise<ComputerFilesAnswer> {
  const root = dir === undefined || dir === null ? os.homedir() : dir;
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!isFolderPath(root) || !q) return { ok: false, error: 'bad-request' };
  if (opts.refusePrivate && await isPhoneDeniedFile(root)) return { ok: false, error: KEPT_ON_COMPUTER };
  try {
    const real = await fs.promises.realpath(root);
    const matches = (name: string) => name.toLowerCase().includes(q);
    const walked: ComputerFile[] = [];
    const files: string[] = [];
    const byWalk = (withFiles: boolean) => walk(real, opts, WALK_MS, 40, (name) => matches(name), (abs, isFolder) => {
      if (isFolder) walked.push({ name: path.basename(abs), path: abs, isFolder, folder: trailOf(path.dirname(abs)) });
      else if (withFiles) files.push(abs);
      return walked.length + files.length >= MAX_FOUND;
    });
    const [viaRg, folderDone] = await Promise.all([opts.foldersOnly ? { files: [], finished: true } : findFiles(real, q, opts), byWalk(false)]);
    if (viaRg) files.push(...viaRg.files);
    const finished = viaRg ? viaRg.finished && folderDone : await byWalk(true);
    const rows = await mapLimit([...new Set(files)], 32, (abs) => fileRow(abs, trailOf(path.dirname(abs))));
    const folders = [...new Map(walked.map((f) => [f.path, f])).values()];
    const all = [...folders, ...rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))];
    const entries = all.slice(0, MAX_FOUND);
    return { ok: true, path: real, name: nameOf(real), trail: trailOf(real), entries, truncated: !finished };
  } catch (e) {
    return errorOf(e);
  }
}

/** Linux keeps these folders' real (often translated) names in a settings file; elsewhere the English names are the real ones. */
async function namedFolders(home: string): Promise<string[]> {
  const usual = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'Movies'].map((n) => path.join(home, n));
  if (process.platform !== 'linux') return usual;
  const text = await fs.promises.readFile(path.join(home, '.config', 'user-dirs.dirs'), 'utf8').catch(() => '');
  const own = ['DESKTOP', 'DOCUMENTS', 'DOWNLOAD', 'PICTURES', 'MUSIC', 'VIDEOS']
    .map((k) => new RegExp(`^XDG_${k}_DIR="(.+)"`, 'm').exec(text)?.[1]?.replace('$HOME', home))
    .filter((p): p is string => !!p && path.isAbsolute(p) && path.resolve(p) !== path.resolve(home));
  return own.length > 0 ? own : usual;
}

/** The top of every drive. */
async function driveRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/'];
  const letters = [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`);
  const there = await Promise.all(letters.map((r) => within(fs.promises.access(r).then(() => true), COUNT_MS)));
  return letters.filter((_, i) => there[i]);
}

export async function listComputerPlaces(opts: Opts = {}): Promise<ComputerPlaces> {
  const home = os.homedir();
  const named = (await mapLimit(await namedFolders(home), 8, async (dir) => {
    if (opts.refusePrivate && await isPhoneDeniedFile(dir)) return null;
    const itemCount = await countItems(dir);
    return itemCount === undefined ? null : { name: path.basename(dir), path: dir, isFolder: true, itemCount };
  })).filter((p) => p !== null);
  const drives = (await driveRoots()).map((dir): ComputerFile => ({ name: process.platform === 'win32' ? dir : WHOLE, path: dir, isFolder: true, folder: dir }));
  const recent: ComputerFile[] = [];
  if (!opts.foldersOnly) {
    // Two levels deep: enough for Pictures/Screenshots without reading a whole photo library.
    const files: string[] = [];
    await Promise.all(named.map((p) => walk(p.path, opts, COUNT_MS, 2, () => true, (abs, isFolder) => { if (!isFolder) files.push(abs); return files.length >= 5000; })));
    const rows = await mapLimit([...new Set(files)], 64, (abs) => fileRow(abs, path.basename(path.dirname(abs))));
    recent.push(...rows.filter((r) => r.mtimeMs !== undefined).sort((a, b) => b.mtimeMs! - a.mtimeMs!).slice(0, RECENT_COUNT));
  }
  return { places: [{ name: 'Home', path: home, isFolder: true, folder: home }, ...named, ...drives], recent };
}
