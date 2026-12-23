// Where marketplace plugins live: a folder the app owns, ~/.youcoded/marketplace/claude-code.
//
// WHY not Claude Code's marketplace folder (where they used to be): Claude Code owns it, and
// `claude plugin marketplace update` downloads it afresh, deleting every plugin in it. The WHOLE
// folder moves, and its old address becomes one link to it. Measured on Claude Code 2.1.170-2.1.356:
//  - it refuses a single plugin folder that is a link, so a link per plugin fails as soon as anything
//    (YouCoded 1.3.6 does) points the marketplace back at the old address;
//  - through one link for the whole folder it loads everything, from either address;
//  - from 2.1.300 it will not download into a link that leads outside its own folder; 2.1.250 and
//    older swap the link for a download and leave our files be (adopt() then takes the folder back).
// Older apps read, install and remove in place through the link (1.3.6's command list alone skips it).
//
// Undo: delete the link and move the folder back.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicWriteSync } from './atomic-write';
import { keepCopySync, marketplaceHome } from './plugin-files';
import { isRecord, readStoreFile } from './store-file';

/** Claude Code's folder for our marketplace: the plugins' home before the move. */
export function legacyMarketplaceRoot(): string {
  return path.join(os.homedir(), '.claude', 'plugins', 'marketplaces', 'youcoded');
}

function movedMarketplaceRoot(): string {
  return path.join(marketplaceHome(), 'claude-code');
}

const lstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };
const isDir = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The folder only ever appears whole (renamed into place), so its presence is the record of the move.
export function hasMoved(): boolean {
  return isDir(movedMarketplaceRoot());
}

export function marketplaceRoot(): string {
  return hasMoved() ? movedMarketplaceRoot() : legacyMarketplaceRoot();
}

export function pluginsRoot(): string {
  return path.join(marketplaceRoot(), 'plugins');
}

/** Every address a plugin's folder answers to, for matching paths written before or after the move. */
export function pluginPathAliases(dir: string): string[] {
  const old = path.join(legacyMarketplaceRoot(), 'plugins', path.basename(dir));
  return path.resolve(dir) === old ? [dir] : [dir, old];
}

function leadsTo(link: string, dir: string): boolean {
  try { return fs.realpathSync(link) === fs.realpathSync(dir); } catch { return false; }
}

function makeLink(to: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  // 'junction' needs no administrator rights on Windows; ignored elsewhere.
  try { fs.symlinkSync(to, at, 'junction'); }
  catch (e) { if (!leadsTo(at, to)) throw e; } // another copy of the app made it first
}

/** A relative link that leaves the folder would point somewhere else once the folder moves: make it
 *  absolute first. Same target either way, so stopping here changes nothing. */
function pinOutsideLinks(root: string, dir = root): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) pinOutsideLinks(root, p);
    if (!entry.isSymbolicLink()) continue;
    const target = fs.readlinkSync(p);
    const to = path.resolve(dir, target);
    if (path.isAbsolute(target) || to === root || to.startsWith(root + path.sep)) continue;
    const next = `${p}.yc-link`;
    fs.rmSync(next, { force: true });
    fs.symlinkSync(to, next, isDir(p) ? 'junction' : 'file'); // junction: no administrator rights on Windows
    fs.renameSync(next, p);
  }
}

// WHY the pass-everything filter: without one Node copies a folder in native code, which on Windows crashes the
// whole app when a path has non-English letters (a user called "Zoë"). With one it copies in JavaScript.
const copyTree = (from: string, to: string) =>
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: () => true });

/** The move when the two folders are on different disks: copy whole, then swap the old one for the link. */
function copyAndLink(old: string, dest: string): void {
  const partial = `${dest}.partial`;
  fs.rmSync(partial, { recursive: true, force: true });
  try {
    copyTree(old, partial);
    fs.renameSync(partial, dest);
  } catch (e) {
    fs.rmSync(partial, { recursive: true, force: true }); // a full disk must not stay full
    throw e;
  }
  const aside = path.join(path.dirname(old), `.youcoded-moved-${Date.now()}`);
  try {
    fs.renameSync(old, aside);
    makeLink(dest, old);
  } catch (e) {
    // Back to exactly where it started. If even that fails, `dest` stays and next launch takes `old` in.
    if (lstat(aside)) fs.renameSync(aside, old);
    fs.rmSync(dest, { recursive: true, force: true });
    throw e;
  }
  try { fs.rmSync(aside, { recursive: true, force: true }); }
  catch (e) { console.warn(`[plugin-home] the old copy could not be removed: ${String(e)}`); }
}

function moveAndLink(old: string, dest: string): void {
  pinOutsideLinks(fs.realpathSync(old));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(old, dest); // one step: everything moves or nothing does
  } catch (e: any) {
    // Only another disk is worth copying: a file in use (Windows) just means try next launch.
    if (e?.code !== 'EXDEV') throw e;
    copyAndLink(old, dest);
    return;
  }
  try {
    makeLink(dest, old);
  } catch (e) {
    fs.renameSync(dest, old); // no link, no move
    throw e;
  }
}

interface PluginList { plugins: Array<{ name: string }>; [k: string]: unknown }
const readList = (root: string) => readStoreFile<PluginList>(path.join(root, '.claude-plugin', 'marketplace.json'), (v) => isRecord(v) && Array.isArray(v.plugins));

/** Something made a real folder at the old address again (Claude Code's "marketplace remove", then an
 *  older app installing). Its plugins are taken in, the newer copy of each winning, and the folder is
 *  set aside whole. Safe to stop anywhere and run again. */
function adopt(old: string, dest: string, isInstalled: (name: string) => boolean): void {
  // A git folder is Claude Code's own fresh download of the whole marketplace (2.1.250 and older swap
  // the link for one): everything in it is newer and none of it is the person's, so it never wins and
  // never adds a plugin they had not installed.
  const downloaded = fs.existsSync(path.join(old, '.git'));
  pinOutsideLinks(fs.realpathSync(old));
  const from = path.join(old, 'plugins');
  const to = path.join(dest, 'plugins');
  fs.mkdirSync(to, { recursive: true });
  const taken: string[] = [];
  for (const entry of isDir(from) ? fs.readdirSync(from, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const src = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (isDir(target)) {
      if (downloaded || fs.statSync(src).mtimeMs <= fs.statSync(target).mtimeMs) continue;
      keepCopySync(target, entry.name);
    } else if (downloaded && !isInstalled(entry.name)) continue;
    const partial = path.join(to, `.partial-${entry.name}`);
    fs.rmSync(partial, { recursive: true, force: true });
    copyTree(src, partial);
    fs.renameSync(partial, target);
    taken.push(entry.name);
  }
  const older = readList(old);
  const list = readList(dest) ?? (older && { ...older, plugins: [] });
  if (older && list) {
    for (const entry of older.plugins) {
      const at = list.plugins.findIndex((p) => p.name === entry.name);
      if (at < 0 && isDir(path.join(to, entry.name))) list.plugins.push(entry);
      else if (at >= 0 && taken.includes(entry.name)) list.plugins[at] = entry;
    }
    fs.mkdirSync(path.join(dest, '.claude-plugin'), { recursive: true });
    atomicWriteSync(path.join(dest, '.claude-plugin', 'marketplace.json'), JSON.stringify(list, null, 2));
  }
  keepCopySync(old, 'old-marketplace-folder');
  makeLink(dest, old);
}

/**
 * Leaves the plugins in the app's folder with the old address linked to it. Safe to run at every launch
 * and to kill at any point. False when that could not be done; the plugins then stay where they are and
 * it is tried again next launch.
 */
export function moveMarketplace(isInstalled: (name: string) => boolean): boolean {
  const old = legacyMarketplaceRoot();
  const dest = movedMarketplaceRoot();
  try {
    const at = lstat(old);
    if (at?.isSymbolicLink()) {
      if (leadsTo(old, dest)) return true;
      const target = path.resolve(fs.readlinkSync(old));
      // A dead link naming our folder under ANOTHER home (~/.claude copied to a new computer or user) is
      // ours too: left there, every install would fail on it.
      const stale = target !== dest && !isDir(old)
        && target.endsWith(path.sep + path.join('.youcoded', 'marketplace', 'claude-code'));
      // Any other link is someone's own (a dotfiles folder): not ours to move.
      if (target !== dest && !stale) return false;
      fs.mkdirSync(dest, { recursive: true }); // our link, its folder missing
      if (stale) { keepCopySync(old, 'dead-link'); makeLink(dest, old); }
    } else if (!at) {
      // Nothing installed yet, the link was removed, or a kill fell between the move and the link.
      const made = !isDir(dest);
      if (made) fs.mkdirSync(dest, { recursive: true });
      try { makeLink(dest, old); } catch (e) { if (made) fs.rmdirSync(dest); throw e; }
    } else if (!at.isDirectory()) {
      return false;
    } else if (isDir(dest)) {
      adopt(old, dest, isInstalled);
    } else {
      moveAndLink(old, dest);
    }
    return true;
  } catch (e) {
    console.warn(`[plugin-home] the plugins stay where they are for now: ${String(e)}`);
    return false;
  }
}
