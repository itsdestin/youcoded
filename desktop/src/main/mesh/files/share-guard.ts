// Which folders THIS device will turn into a shared project on another device's say-so ("turn on sync" pressed on the other device).
//
// WHY an ALLOW rule and not a list of bad places: the person only pressed "turn on sync" for a PROJECT. A folder that merely LOOKS like one (a chat recorded it, a path arrived over the link) must not
// make this device start copying `/etc`, a documents folder or a whole projects folder. So a folder is shared only when (a) this very device ran a chat in it (local evidence, decided by the caller),
// (b) it is not a place that holds other things (home, a well-known container folder, a hidden folder, a system place, a drive root, a parent of other projects), and (c) it is the REAL folder
// (links are resolved first, and a link as the folder itself is refused), so a link in a project's place can never point the sharing somewhere else.
// Everything here only LOOKS (lstat / realpath); nothing is written, registered or read from inside the folder.
import fs from 'fs';
import path from 'path';

export type ShareVerdict = { ok: true; real: string } | { ok: false; why: string };

export interface ShareGuardInput {
  folder: string;
  /** This device's home folder (null: unknown, so nothing is shared). */
  home: string | null;
  /** This app's own data folder. */
  appData: string;
  /** Real folders of every project this device already shares. */
  shared: string[];
  /** Real folders of the OTHER chats this device itself ran (parents of them are refused). */
  otherChatFolders: string[];
  /** Did this device itself run a chat in this REAL folder (its own work, not a row that only arrived)? */
  evidence(real: string): Promise<boolean>;
  /** Is the folder managed by the older GitHub-based sync (or does it hold a hidden history this device did not make)? */
  oldSyncOwns(real: string): Promise<boolean>;
  platform?: NodeJS.Platform;
}

// Folders that hold the person's other things; the container itself is never a project (a subfolder of one is fine).
const CONTAINERS = new Set(['documents', 'desktop', 'downloads', 'pictures', 'music', 'movies', 'videos', 'library', 'appdata', 'snap', 'public', 'applications', 'onedrive', 'dropbox', 'icloud drive', 'iclouddrive', 'google drive', 'googledrive', 'box', 'sync', 'mega', 'pcloud drive', 'nextcloud']);
const containerLike = (name: string): boolean => { const n = name.toLowerCase(); return CONTAINERS.has(n) || n.startsWith('onedrive') || n.startsWith('dropbox') || n.startsWith('icloud') || n.startsWith('google drive'); };
// First folder names of places that belong to the system, never to a project (outside the home folder).
const SYSTEM_FIRST = new Set(['etc', 'usr', 'var', 'opt', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'boot', 'dev', 'proc', 'sys', 'run', 'tmp', 'root', 'home', 'users', 'system', 'library', 'applications', 'srv', 'private', 'cores', 'lost+found']);
const WIN_SYSTEM = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'system volume information', '$recycle.bin', 'users', 'recovery']);

const segs = (p: string): string[] => p.split(/[\\/]+/).filter(Boolean);

/** realpath, or the nearest existing parent's realpath plus the rest (a folder may not exist yet for the app-data check). */
export async function realOrResolved(p: string): Promise<string> {
  const abs = path.resolve(p);
  try { return await fs.promises.realpath(abs); }
  catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (c !== 'ENOENT' && c !== 'ENOTDIR') throw e;
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(await realOrResolved(parent), path.basename(abs));
  }
}

export async function checkShareable(i: ShareGuardInput): Promise<ShareVerdict> {
  const no = (why: string): ShareVerdict => ({ ok: false, why });
  const platform = i.platform ?? process.platform;
  const folds = platform === 'win32' || platform === 'darwin';
  const key = (p: string): string => (folds ? p.toLowerCase() : p);
  const sep = path.sep;
  const under = (c: string, r: string): boolean => { const a = key(c); const b = key(r.endsWith(sep) ? r : r + sep); return a.startsWith(b); };
  const same = (a: string, b: string): boolean => key(a) === key(b);

  // an absolute path, after any alias was resolved (a relative one means something else depending on the process folder)
  if (!path.isAbsolute(i.folder)) return no('not-absolute');
  if (!i.home || !path.isAbsolute(i.home)) return no('no-home');
  // the folder itself may not be a link, and must be a folder
  let st: fs.Stats;
  try { st = await fs.promises.lstat(i.folder); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'ENOTDIR') return no('missing'); throw e; }
  if (st.isSymbolicLink()) return no('link');
  if (!st.isDirectory()) return no('not-a-folder');
  const real = await fs.promises.realpath(i.folder);
  const home = await realOrResolved(i.home);
  const app = await realOrResolved(i.appData);

  if (path.parse(real).root === real) return no('root');
  if (same(real, home) || under(home, real)) return no('home');
  if (same(real, app) || under(real, app) || under(app, real)) return no('app-data');

  if (under(real, home)) {
    const rel = segs(path.relative(home, real));
    if (rel.some((s) => s.startsWith('.'))) return no('hidden');
    // the container folders themselves (their subfolders are fine)
    if (rel.length === 1 && containerLike(rel[0])) return no('container');
  } else {
    // outside the home folder: system places, other people's homes, and anything too close to a drive or mount root
    const parts = segs(real.slice(path.parse(real).root.length));
    const first = (parts[0] ?? '').toLowerCase();
    if (platform === 'win32') { if (WIN_SYSTEM.has(first)) return no('system'); }
    else if (SYSTEM_FIRST.has(first)) return no('system');
    // mount points: /mnt/x, /media/x, /media/<user>/x, /run/media/<user>/x, /Volumes/x are roots of other disks
    const f0 = parts[0]; const mountDepth = f0 === 'mnt' || f0 === 'Volumes' ? 2 : f0 === 'media' ? (parts[1] && parts.length >= 3 ? 3 : 2) : 0;
    const need = mountDepth > 0 ? mountDepth + 2 : 2;
    if (parts.length < need) return no('too-close-to-root');
  }

  if (i.shared.some((s) => same(s, real) ? false : under(s, real) || under(real, s))) return no('overlap');
  if (i.otherChatFolders.some((o) => !same(o, real) && under(o, real))) return no('holds-other-projects');
  if (await i.oldSyncOwns(real)) return no('old-sync');
  // WHY last: it is the only part that reads the chat records and the chat folders
  if (!(await i.evidence(real))) return no('no-local-chat');
  return { ok: true, real };
}
