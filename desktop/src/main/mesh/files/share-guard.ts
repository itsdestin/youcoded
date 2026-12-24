// Which folders THIS device will turn into a shared project on another device's say-so ("turn on sync" pressed on the other device).
//
// WHY an ALLOW rule and not a list of bad places: the person only pressed "turn on sync" for a PROJECT. A folder that merely LOOKS like one (a chat recorded it, a path arrived over the link) must not
// make this device start copying `/etc`, a documents folder or a whole projects folder. So a folder is shared only when (a) this very device ran a chat in it (local evidence, decided by the caller),
// (b) it is not a place that holds other things (home, a well-known container folder, a hidden folder, a system place, a drive root, a parent of other projects), and (c) it is the REAL folder
// (links are resolved first, and a link as the folder itself is refused), so a link in a project's place can never point the sharing somewhere else.
// Everything here only LOOKS (lstat / realpath); nothing is written, registered or read from inside the folder.
import fs from 'fs';
import path from 'path';
import type { CannotShareWhy } from './fetch-wire';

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
const SYSTEM_FIRST = new Set(['etc', 'usr', 'var', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'boot', 'dev', 'proc', 'sys', 'root', 'system', 'library', 'applications', 'private', 'cores', 'lost+found', 'tmp']);
// Other people's home folders (a folder in one is not this person's project).
const HOMES_FIRST = new Set(['home', 'users']);
const WIN_SYSTEM = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'system volume information', '$recycle.bin', 'recovery']);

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

/**
 * A folder OUTSIDE the home folder: the refusal word, or null when it may be a project. A project ONE level below a mount, drive or share root is fine (`/mnt/data/proj`, `D:\\proj`, `\\\\srv\\share\\proj`,
 * `/srv/work`, `/opt/proj`); the root itself, true system trees, `/tmp`, bare `/run` and other people's homes are refused. Pure on the text (no disk), so it is tested with a table for every system.
 * WHY one level and not two (the first version was off by one): `/mnt/data/proj` is a project on another disk; `/mnt/data` is that disk's top, which holds everything.
 */
export function outsideHomeRefusal(real: string, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    // the drive (`D:\`) or the share (`\\server\share\`) is the root; what follows is counted from it
    const m = /^(?:[A-Za-z]:|\\\\[^\\/]+[\\/][^\\/]+)/.exec(real);
    const rest = segs(m ? real.slice(m[0].length) : real);
    const first = (rest[0] ?? '').toLowerCase();
    if (WIN_SYSTEM.has(first) || first.startsWith('program files')) return 'system';
    if (first === 'users') return 'users';
    return rest.length < 1 ? 'too-close-to-root' : null;
  }
  const parts = segs(real);
  const first = (parts[0] ?? '').toLowerCase();
  if (SYSTEM_FIRST.has(first)) return 'system';
  if (HOMES_FIRST.has(first)) return 'users';
  // mount points, counted to the disk's own top: /mnt/<disk>, /media/<user>/<disk>, /run/media/<user>/<disk>, /Volumes/<disk>
  let diskDepth = 0;
  if (first === 'mnt' || first === 'volumes') diskDepth = 2;
  else if (first === 'media') diskDepth = 3;
  else if (first === 'run') { if (parts[1]?.toLowerCase() !== 'media') return 'system'; diskDepth = 4; }
  if (diskDepth > 0) return parts.length < diskDepth + 1 ? 'too-close-to-root' : null;
  // anywhere else (/srv, /opt, /data ...): a folder directly under the top is a place that holds things, one level further is a project
  return parts.length < 2 ? 'too-close-to-root' : null;
}

/** The closed list the other device is told (fetch-wire CANNOT_SHARE_WHY): what is true about the refusal, never the folder's path. */
export function cannotShareWhy(why: string): CannotShareWhy {
  switch (why) {
    case 'system': return 'system-location';
    case 'users': return 'other-users-home';
    case 'root': case 'too-close-to-root': return 'top-of-drive';
    case 'home': case 'container': return 'home-or-general-folder';
    case 'app-data': return 'app-data';
    case 'hidden': return 'hidden-location';
    case 'holds-other-projects': return 'contains-other-projects';
    case 'overlap': return 'overlaps-shared-project';
    case 'link': return 'linked-folder';
    case 'old-sync': return 'old-sync';
    case 'no-local-chat': return 'no-local-chat';
    case 'missing': return 'folder-missing';
    case 'stopped-here': return 'stopped';
    default: return 'not-a-project-folder';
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
    // outside the home folder: system places, other people's homes, and the top of a drive or mount
    const bad = outsideHomeRefusal(real, platform);
    if (bad) return no(bad);
  }

  if (i.shared.some((s) => same(s, real) ? false : under(s, real) || under(real, s))) return no('overlap');
  if (i.otherChatFolders.some((o) => !same(o, real) && under(o, real))) return no('holds-other-projects');
  if (await i.oldSyncOwns(real)) return no('old-sync');
  // WHY last: it is the only part that reads the chat records and the chat folders
  if (!(await i.evidence(real))) return no('no-local-chat');
  return { ok: true, real };
}
