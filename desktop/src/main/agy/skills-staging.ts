// The scratch copy AgySkillsSync makes of a plugin whose layout `agy plugin import claude` cannot see (slice 4b).
// Everything here exists so that a hostile or odd plugin name, or a hostile plugin folder, can never make us delete or read
// outside our own scratch folder.
import fs from 'node:fs';
import path from 'node:path';
import { formatMbWhole } from '../../shared/format-bytes';

/** A plugin name that may become a folder name and a command argument: starts with a letter or digit, so never `.`, `..`, `-x` or empty. */
export const SAFE_PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const STAGING_DIR = 'agy-import-staging';

/** True when `target` is strictly inside `root` (never equal to it, never above it, never on another drive). */
function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export interface Stage {
  /** The unguessable folder that is created and later removed as a whole. */
  holder: string;
  /** `<holder>/<plugin name>`: the folder agy imports. The name is the last path part because agy reads it from there. */
  dir: string;
}

/**
 * Make a fresh scratch folder for one plugin. WHY mkdtemp: the folder name is random and the mode 0700, so nothing derived from
 * a plugin name (or planted by another local process) decides what we later delete. WHY the name is checked here and not only
 * at the caller: this is the one place that creates a path from it.
 */
export async function createStage(youcodedDir: string, pluginName: string): Promise<Stage> {
  if (!SAFE_PLUGIN_NAME.test(pluginName)) throw new Error(`the plugin name "${pluginName.slice(0, 40)}" is not a safe folder name`);
  const root = path.join(youcodedDir, STAGING_DIR);
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const holder = await fs.promises.mkdtemp(path.join(root, 's-'));
  const dir = path.join(holder, pluginName);
  if (!isStrictlyInside(holder, dir)) { await removeStage(youcodedDir, holder); throw new Error('the staging folder would fall outside its holder'); }
  return { holder, dir };
}

/** Remove a stage holder. Refuses (and removes nothing) unless it is strictly inside the staging root. Never rejects. */
export async function removeStage(youcodedDir: string, holder: string): Promise<void> {
  const root = path.join(youcodedDir, STAGING_DIR);
  if (!isStrictlyInside(root, holder)) return; // WHY: a path that is the root itself, or above it, must never reach rm -r
  await fs.promises.rm(holder, { recursive: true, force: true }).catch(() => { /* benign: a leftover scratch copy is swept next time */ });
}

/** Sweep scratch folders an earlier run (or a crash) left behind. Only direct children of the staging root, never the root. */
export async function sweepStaging(youcodedDir: string): Promise<void> {
  const root = path.join(youcodedDir, STAGING_DIR);
  let names: string[];
  try { names = await fs.promises.readdir(root); } catch { return; /* benign: nothing staged yet */ }
  for (const name of names) if (name.startsWith('s-')) await removeStage(youcodedDir, path.join(root, name));
}

// ── copying a plugin into the stage ───────────────────────────────────────────────────────────────────────────────────
const MAX_STAGE_BYTES = 64_000_000; // the real messaging plugin is 24 MB
const MAX_STAGE_ENTRIES = 20_000;
const SKIPPED_NAMES = new Set(['.git', 'node_modules', 'tests']);

/** Thrown when a plugin is too big to stage; the message is plain words for the "did not come across" list. */
export class StageLimitError extends Error {}

interface CopyBudget { bytes: number; entries: number; skippedLinks: number; visited: Set<string>; realRoot: string }

/**
 * Copy `src` (a plugin folder) to `dst`, following symlinks ONLY when their real target is inside the plugin itself.
 * WHY not fs.cp(dereference:true): it follows a link to ~/.ssh and would copy it into staging, from where agy imports it
 * into ~/.gemini. WHY follow in-plugin links at all: agy refuses a link that points outside the folder it is importing.
 * Returns how many links were left out. Throws StageLimitError past the size or entry caps.
 */
export async function copyPluginSafely(src: string, dst: string): Promise<{ skippedLinks: number }> {
  const realRoot = await fs.promises.realpath(src);
  const budget: CopyBudget = { bytes: 0, entries: 0, skippedLinks: 0, visited: new Set([realRoot]), realRoot };
  await fs.promises.mkdir(dst, { recursive: true });
  await copyDir(src, dst, budget);
  return { skippedLinks: budget.skippedLinks };
}

async function copyDir(src: string, dst: string, b: CopyBudget): Promise<void> {
  for (const e of await fs.promises.readdir(src, { withFileTypes: true })) {
    if (SKIPPED_NAMES.has(e.name)) continue;
    if (++b.entries > MAX_STAGE_ENTRIES) throw new StageLimitError(`This plugin has more than ${MAX_STAGE_ENTRIES} files, so it was not copied to Antigravity.`);
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    let real = from;
    const lst = await fs.promises.lstat(from);
    if (lst.isSymbolicLink()) {
      try { real = await fs.promises.realpath(from); } catch { b.skippedLinks++; continue; /* benign: a dangling link has nothing to copy */ }
      // WHY the strict test on the REAL path: `..` tricks and chains of links all resolve to where the data truly is.
      if (real !== b.realRoot && !isStrictlyInside(b.realRoot, real)) { b.skippedLinks++; continue; }
    }
    const st = lst.isSymbolicLink() ? await fs.promises.stat(real) : lst;
    if (st.isDirectory()) {
      if (b.visited.has(real)) { b.skippedLinks++; continue; } // a link back up the tree would loop
      b.visited.add(real);
      await fs.promises.mkdir(to, { recursive: true });
      await copyDir(real, to, b);
      b.visited.delete(real);
    } else if (st.isFile()) {
      b.bytes += st.size;
      if (b.bytes > MAX_STAGE_BYTES) throw new StageLimitError(`This plugin is larger than ${formatMbWhole(MAX_STAGE_BYTES)}, so it was not copied to Antigravity.`);
      await fs.promises.copyFile(real, to);
    }
  }
}
