// Keeping a synced project's ONE history small on disk: gathering its packs and loose files, and measuring the hidden folder.
import fs from 'fs';
import path from 'path';
import type { CarrierGit } from './git-run';

/** Tidy the HISTORY itself: loose objects (one small file each, each wasting up to a disk block) are gathered into one pack. Incremental (never
 *  rewrites packs that exist), atomic, and git's own safe operation, so a cut leaves the old loose files in place. */
export async function packLoose(sgit: CarrierGit, minLoose = 1000): Promise<boolean> {
  const r = await sgit.run(['count-objects', '-v'], { ok: true });
  const loose = Number(/^count: (\d+)/m.exec(r.out)?.[1] ?? 0);
  if (loose < minLoose) return false;
  const rp = await sgit.run(['repack', '-d', '-q'], { ok: true });
  return rp.code === 0;
}

/** Bring the history's own store down to one copy of each object: loose files a pack also holds are removed, and when several packs have piled up (each received history arrives as one) they are gathered into one.
 *  `repack -A -d`: reachable objects into one pack, the old packs removed, UNREACHABLE objects kept (as loose files) rather than dropped, so nothing a later step may still need (the empty tree, a staged blob) is ever lost.
 *  Git's own operations, atomic per step; a cut leaves the old files. Returns what it did, for the log. */
export async function consolidateHistory(sgit: CarrierGit, o: { maxPacks?: number } = {}): Promise<{ prunedLoose: boolean; repacked: boolean }> {
  const r = await sgit.run(['count-objects', '-v'], { ok: true });
  const n = (k: string): number => Number(new RegExp(`^${k}: (\\d+)`, 'm').exec(r.out)?.[1] ?? 0);
  let repacked = false; let prunedLoose = false;
  // WHY gc.cruftPacks=false, and no --cruft (checked against `git help repack` / `git help config`, git 2.56): unreachable objects of the old packs must become loose files, never be pruned or put in a cruft pack with an expiry; gc.auto=0 is already set on every call (CarrierGit.fullArgs).
  if (n('packs') > (o.maxPacks ?? 4)) { repacked = (await sgit.run(['-c', 'gc.cruftPacks=false', 'repack', '-A', '-d', '-q'], { ok: true })).code === 0; }
  if (n('prune-packable') > 0 || repacked) { prunedLoose = (await sgit.run(['prune-packed', '-q'], { ok: true })).code === 0; }
  return { prunedLoose, repacked };
}

/** Bytes the disk holds under a folder (blocks where the file system says, else sizes), never following a link. Async; 0 for a folder that is not there. */
export async function dirBytes(dir: string): Promise<number> {
  let n = 0;
  const walk = async (d: string): Promise<void> => {
    const ents = await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: not there or unreadable counts as empty */);
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else { const st = await fs.promises.lstat(p).catch(() => null /* benign: gone since the listing */); if (st) n += st.blocks ? st.blocks * 512 : st.size; }
    }
  };
  await walk(dir);
  return n;
}

