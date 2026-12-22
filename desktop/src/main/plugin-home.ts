// Where marketplace plugins live: a folder the app owns, ~/.youcoded/marketplace/plugins.
//
// WHY not Claude Code's marketplace folder (where they used to be): Claude Code owns it and may
// re-clone it, taking every plugin with it. Claude Code instead reads our folder as a "directory"
// marketplace, in place (checked against 2.1.353: it lists "Read from: <our folder>"). It refuses a
// plugin folder that is a LINK, so the files are here and the OLD address holds the link: hook
// commands and skill texts that hard-code it, and older app versions, keep working.
//
// Undo: move plugins/* back over the links and delete home.json.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { keepCopySync, marketplaceHome } from './plugin-files';

/** Claude Code's folder for our marketplace: the plugins' home before the move. */
export function legacyMarketplaceRoot(): string {
  return path.join(os.homedir(), '.claude', 'plugins', 'marketplaces', 'youcoded');
}

const marker = () => path.join(marketplaceHome(), 'home.json');

export function hasMoved(): boolean {
  return fs.existsSync(marker());
}

export function marketplaceRoot(): string {
  return hasMoved() ? marketplaceHome() : legacyMarketplaceRoot();
}

export function pluginsRoot(): string {
  return path.join(marketplaceRoot(), 'plugins');
}

/** Every address a plugin's folder answers to, for matching paths written before or after the move. */
export function pluginPathAliases(dir: string): string[] {
  const old = path.join(legacyMarketplaceRoot(), 'plugins', path.basename(dir));
  return path.resolve(dir) === old ? [dir] : [dir, old];
}

const lstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

/** Leaves the old address pointing at the plugin. No-op before the move or over a real folder. */
export function linkOldAddress(id: string): void {
  if (!hasMoved()) return;
  const old = path.join(legacyMarketplaceRoot(), 'plugins', id);
  if (lstat(old)) return;
  try {
    fs.mkdirSync(path.dirname(old), { recursive: true });
    // 'junction' needs no administrator rights on Windows; ignored elsewhere.
    fs.symlinkSync(path.join(pluginsRoot(), id), old, 'junction');
  } catch (e) {
    console.warn(`[plugin-home] could not link the old address for ${id}: ${String(e)}`);
  }
}

/** Removes the link only, never a real folder. */
export function unlinkOldAddress(id: string): void {
  const old = path.join(legacyMarketplaceRoot(), 'plugins', id);
  if (lstat(old)?.isSymbolicLink()) fs.rmSync(old, { force: true });
}

function linksWork(): boolean {
  const dir = marketplaceHome();
  const probe = path.join(dir, `.link-probe-${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(dir, probe, 'junction');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function moveDir(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e: any) {
    // Only another disk is worth copying: a file in use (Windows) would leave a half-deleted original.
    if (e?.code !== 'EXDEV') throw e;
    // Dot names are never listed as plugins, so neither a partial copy nor the remnant can be mistaken for one.
    const partial = path.join(path.dirname(to), `.partial-${path.basename(to)}`);
    fs.rmSync(partial, { recursive: true, force: true });
    fs.cpSync(from, partial, { recursive: true, verbatimSymlinks: true });
    const done = path.join(path.dirname(from), `.moved-${path.basename(from)}-${Date.now()}`);
    fs.renameSync(from, done);
    fs.renameSync(partial, to);
    fs.rmSync(done, { recursive: true, force: true });
  }
}

/**
 * Moves every plugin still at the old address. Safe to run at every launch and to kill at any point:
 * each plugin is either at the old address or linked from it. Also picks up what an older app version
 * wrote there since. `complete` is false when a plugin could not be moved; before the first full move
 * the others are then put back, because Claude Code refuses a linked folder in the old marketplace.
 */
export function movePlugins(): { moved: string[]; complete: boolean } {
  const oldDir = path.join(legacyMarketplaceRoot(), 'plugins');
  const newDir = path.join(marketplaceHome(), 'plugins');
  if (!linksWork()) return { moved: [], complete: false };
  fs.mkdirSync(newDir, { recursive: true });
  const moved: string[] = [];
  let complete = true;
  let names: fs.Dirent[] = [];
  try { names = fs.readdirSync(oldDir, { withFileTypes: true }); } catch { /* nothing there yet */ }
  for (const entry of names) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const from = path.join(oldDir, entry.name);
    const to = path.join(newDir, entry.name);
    try {
      // Both exist: an older app reinstalled it. The newer of the two stays; the other is kept aside.
      if (fs.existsSync(to)) {
        if (fs.statSync(from).mtimeMs > fs.statSync(to).mtimeMs) { keepCopySync(to, entry.name); moveDir(from, to); }
        else keepCopySync(from, entry.name);
      } else {
        moveDir(from, to);
      }
      fs.symlinkSync(to, from, 'junction');
      moved.push(entry.name);
    } catch (e) {
      complete = false;
      console.warn(`[plugin-home] could not move ${entry.name}: ${String(e)}`);
    }
  }
  // Also links a kill between move and link left out.
  if (!complete && !hasMoved()) {
    for (const entry of fs.readdirSync(newDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const from = path.join(oldDir, entry.name);
      try {
        if (lstat(from)?.isSymbolicLink()) fs.rmSync(from, { force: true });
        if (!lstat(from)) moveDir(path.join(newDir, entry.name), from);
      } catch (e) {
        console.warn(`[plugin-home] could not put ${entry.name} back: ${String(e)}`);
      }
    }
  }
  return { moved, complete };
}

/** An older app's Remove deletes only the link (and its own records). Such a folder is set aside, or
 *  its hooks would come back. `known` is every plugin id some list still names. */
export function setAsideRemoved(known: Set<string>): void {
  const root = path.join(marketplaceHome(), 'plugins');
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || known.has(entry.name)) continue;
    if (!lstat(path.join(legacyMarketplaceRoot(), 'plugins', entry.name))) keepCopySync(path.join(root, entry.name), entry.name);
  }
}

export function markMoved(): void {
  if (!hasMoved()) fs.writeFileSync(marker(), JSON.stringify({ version: 1, movedAt: new Date().toISOString() }));
}
