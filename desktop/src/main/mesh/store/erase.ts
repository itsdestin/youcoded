// Deleting a version's lines for good (a person pressed "Delete this version"). The ONE place the store destroys acknowledged lines.
//
// `keep` lines stay when a surviving version was forked from this one (another device builds that fork from them); otherwise nothing stays. CRASH SAFETY: the
// shorter copy is built whole under erasing/<id> (one rename makes it complete) before the long one is removed; asked again, each step finds its work done.
import * as nodePath from 'node:path';
import * as fsp from 'node:fs/promises';
import { buildFork, type ForkEnv } from './fork';
import { StoreError } from './errors';
import type { VState } from './vstate';

export interface EraseEnv extends ForkEnv { load: () => Promise<VState>; forget: () => void }

// WHY node:fs and not the Fs door: the door removes one file at a time and has no directory removal; this is repeatable from any point, so there is no boundary to inject a fault at.
const gone = (p: string): Promise<void> => fsp.rm(p, { recursive: true, force: true });

export async function eraseVersionFiles(e: EraseEnv, key: string, keep: number): Promise<void> {
  const { fs, root } = e;
  const dir = nodePath.join(root, 'versions', key);
  const ready = nodePath.join(root, 'erasing', key);
  e.forget();
  if (keep > 0 && !(await fs.exists(ready)) && (await fs.exists(dir))) {
    let st: VState | null = null;
    // only the store's own "this copy is broken" answers: it cannot give a prefix, is removed whole, and a peer refills what a fork needs. A failed read must not remove anything.
    try { st = await e.load(); } catch (x) { if (!(x instanceof StoreError && (x.code === 'damaged' || x.code === 'unknown-version'))) throw x; }
    // WHY rebuilt even when it is already short enough: its folder also holds set-aside pieces, a torn tail and a summary with the chat's words
    if (st) await buildFork(e, st, key, Math.min(keep, st.count), { dest: ready, parent: st.meta.parent ?? null });
    e.forget();
  }
  // DESTRUCTIVE-OK(erase): the person's own "Delete this version"; the lines that stay are whole under `ready` first
  await gone(dir);
  if (await fs.exists(ready)) { await fs.rename(ready, dir); await fs.fsyncDir(nodePath.join(root, 'versions')); }
  await gone(nodePath.join(root, 'forks', key));
  await gone(nodePath.join(root, 'highwater', `${key}.hw`));
  for (const n of await fs.readdir(nodePath.join(root, 'aside'))) if (n.startsWith(`${key}-`)) await gone(nodePath.join(root, 'aside', n)); // DESTRUCTIVE-OK(erase): set-aside copies of the same version
}

/** Set-aside folders of OTHER versions (a self-fork leaves the moved lines in its parent's) that hold one of the deleted lines. */
export async function eraseAsidesHolding(root: string, holds: (line: Buffer) => boolean): Promise<void> {
  const aside = nodePath.join(root, 'aside');
  for (const n of await fsp.readdir(aside).catch(() => [] as string[] /* benign: none */)) {
    for (const f of await fsp.readdir(nodePath.join(aside, n), { recursive: true }).catch(() => [] as string[] /* benign: gone */)) {
      const raw = await fsp.readFile(nodePath.join(aside, n, f)).catch(() => null /* benign: a folder */);
      let at = 0; let hit = false;
      while (raw && !hit && at < raw.length) { const nl = raw.indexOf(10, at); const end = nl < 0 ? raw.length : nl + 1; hit = holds(raw.subarray(at, end)); at = end; }
      if (hit) { await gone(nodePath.join(aside, n)); break; } // DESTRUCTIVE-OK(erase): a set-aside copy holding deleted lines
    }
  }
}
