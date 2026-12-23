// The scratch copy of a plugin `agy plugin import claude` cannot see. A hostile plugin name or folder must never make us delete
// or read outside our scratch folder.
import fs from 'node:fs';
import path from 'node:path';
import { formatMbWhole } from '../../shared/format-bytes';
import { isInside } from './helpers';

/** A plugin name that may become a folder name and a command argument: starts with a letter or digit, so never `.`, `..`, `-x` or empty. */
export const SAFE_PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const STAGING_DIR = 'agy-import-staging';

/** In `root`, and not `root` itself: only then may a folder be deleted or a file be written. */
const isStrictlyInside = (root: string, target: string): boolean => path.resolve(root) !== path.resolve(target) && isInside(root, target);

export interface Stage {
  /** Unguessable; removed as a whole. */
  holder: string;
  /** agy reads the plugin name from the last path part. */
  dir: string;
}

/** mkdtemp, so nothing from a plugin name decides what is later deleted. The name is checked here, where the path is made. */
export async function createStage(youcodedDir: string, pluginName: string): Promise<Stage> {
  if (!SAFE_PLUGIN_NAME.test(pluginName)) throw new Error(`the plugin name "${pluginName.slice(0, 40)}" is not a safe folder name`);
  const root = path.join(youcodedDir, STAGING_DIR);
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const holder = await fs.promises.mkdtemp(path.join(root, 's-'));
  const dir = path.join(holder, pluginName);
  if (!isStrictlyInside(holder, dir)) { await removeStage(youcodedDir, holder); throw new Error('the staging folder would fall outside its holder'); }
  return { holder, dir };
}

/** Refuses anything not strictly inside the staging root. Never rejects. */
export async function removeStage(youcodedDir: string, holder: string): Promise<void> {
  const root = path.join(youcodedDir, STAGING_DIR);
  if (!isStrictlyInside(root, holder)) return; // WHY: a path that is the root itself, or above it, must never reach rm -r
  await fs.promises.rm(holder, { recursive: true, force: true }).catch(() => { /* benign: a leftover scratch copy is swept next time */ });
}

/** Removes scratch folders a crash left. */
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

/** The message is shown in the "did not come across" list. */
export class StageLimitError extends Error {}

interface CopyBudget { bytes: number; entries: number; skippedLinks: number; visited: Set<string>; realRoot: string }

/** Follows symlinks only when the real target is inside the plugin: else ~/.ssh could be copied and imported into ~/.gemini.
 *  Returns the links left out; throws StageLimitError past the caps. */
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
      // Tested on the real path.
      if (!isInside(b.realRoot, real)) { b.skippedLinks++; continue; }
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
