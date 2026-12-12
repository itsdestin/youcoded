// Mesh project files: ONE copy of the history on disk instead of two (card: "a synced project costs about 3x its size").
//
// WHAT WAS WRONG: a synced project folder holds the files, `.youcoded/sync.git` (the project's own history) AND `.youcoded/mesh-remote.git`
// (the quarantine where what another device sends is unpacked and checked before it may touch the history). The quarantine kept a COMPLETE
// second copy of the history: our own head was copied into it (so bundles can name it as a prerequisite) and every peer update stayed in it after
// it had been merged. Measured: files 51.7 MB + history 48.8 MB + quarantine 48.8 MB = 3.0x on the sharing device, 2.9x on the receiving one.
//
// THE FIX, in one sentence: the quarantine READS the history's object store (git "alternates") and keeps only what it does not already hold,
// and after something has been checked and brought into the history, the quarantine's own duplicate is repacked away.
//
// WHY THIS CANNOT HURT THE OWN HISTORY (the whole safety argument, in one place):
//  1. The borrowing goes ONE way: mesh-remote.git reads sync.git/objects. sync.git never reads mesh-remote.git, so nothing a hostile or corrupt
//     bundle writes (it is written into the quarantine's own folder only) is ever visible to, or written into, the history until the app's
//     own checks have passed and it fetches the verified tip across (unchanged from before).
//  2. Every command here that deletes anything (`repack -a -d -l`, `prune-packed`) is run INSIDE mesh-remote.git and git only ever deletes
//     from the object folder it runs in; `-l` ("local") makes it leave borrowed objects alone and drop only its OWN duplicates of them.
//  3. The only way the borrower could be hurt is the lender throwing away an object the borrower still points at. So before the quarantine
//     drops anything, every reference the quarantine holds is pinned in sync.git (refs/mesh-keep/<id>): git's cleanup never discards what a
//     reference reaches. The pins are removed only once the quarantine no longer has that reference.
//  4. Nothing is dropped from the quarantine unless the history is proven to hold it (the pin is only made for objects the history has).
//  5. Every step can be cut off at any moment: the alternates file is written aside and renamed in (atomic); `repack -d` writes the new pack
//     before it removes the old ones (git's own rule). A cut leaves either the old layout (still working) or the new one.
//  6. If anything cannot be done (a disk or a git that refuses, a folder that cannot be written) the answer is "not shared" and the project
//     simply keeps working the way it always did, only larger.
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from '../fs-durable';
import type { CarrierGit } from './git-run';

/** The ONE line the quarantine's alternates file may hold. WHY relative: the project folder can be moved or copied whole, and an absolute line
 *  would then point at the OLD folder's history. It is relative to `mesh-remote.git/objects`. Forward slashes work on Windows too. */
export const SHARED_ALTERNATE = '../../sync.git/objects';

/** Is the quarantine already set up to read the history's objects? */
export async function isLinked(mrDir: string): Promise<boolean> {
  try { return (await fs.promises.readFile(path.join(mrDir, 'objects', 'info', 'alternates'), 'utf8')).trim() === SHARED_ALTERNATE; }
  catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'ENOTDIR') return false; throw e; }
}

/** Let the quarantine read the history's objects. Returns false (and changes nothing) when it cannot be done. */
export async function link(mrDir: string, histDir: string): Promise<boolean> {
  try {
    if (await isLinked(mrDir)) return true;
    // the history's object folder must exist (a repaired or missing history: leave the old layout alone)
    if (!(await fs.promises.stat(path.join(histDir, 'objects'))).isDirectory()) return false;
    const info = path.join(mrDir, 'objects', 'info');
    await fs.promises.mkdir(info, { recursive: true });
    // WHY the durable writer: it writes aside under a per-process temp name and renames in, so a cut half way never leaves a half-written line git would read as a broken store
    await writeFileDurable(path.join(info, 'alternates'), Buffer.from(`${SHARED_ALTERNATE}\n`), 0o600);
    return true;
  } catch { return false; /* WHY quiet: "cannot share" is an answer, the caller keeps the old layout and says so in its log */ }
}

/** Take the link away (the history is gone or was replaced): the quarantine goes back to relying on its own objects. */
async function unlink(mrDir: string): Promise<void> {
  await fs.promises.rm(path.join(mrDir, 'objects', 'info', 'alternates'), { force: true });
}

const SHA = /^[0-9a-f]{40}$/;
const KEEP = 'refs/mesh-keep/';

/** Pin in the history every object the quarantine points at that the history holds, and drop pins nothing points at any more. Returns false
 *  when it could not be done, in which case NOTHING may be dropped from the quarantine. */
async function pin(sgit: CarrierGit, mgit: CarrierGit): Promise<boolean> {
  const mine = (await mgit.run(['for-each-ref', '--format=%(objectname)'], { ok: true }));
  if (mine.code !== 0) return false;
  const want = [...new Set(mine.out.split('\n').filter((l) => SHA.test(l)))];
  const held: string[] = [];
  if (want.length) {
    // which of them does the HISTORY hold (not through the borrowing: this is the history's own store)
    const c = await sgit.run(['cat-file', '--batch-check'], { input: want.join('\n') + '\n', ok: true });
    if (c.code !== 0) return false;
    c.out.split('\n').forEach((l, i) => { if (want[i] && l.includes(' commit ')) held.push(want[i]); else if (want[i] && /^[0-9a-f]{40} (blob|tree|tag) /.test(l)) held.push(want[i]); });
  }
  const have = (await sgit.run(['for-each-ref', '--format=%(refname)', KEEP], { ok: true }));
  if (have.code !== 0) return false;
  const old = have.out.split('\n').filter(Boolean).map((r) => r.slice(KEEP.length));
  const cmds: string[] = [];
  for (const id of held) if (!old.includes(id)) cmds.push(`create ${KEEP}${id} ${id}`);
  for (const id of old) if (!held.includes(id)) cmds.push(`delete ${KEEP}${id}`);
  if (cmds.length) {
    const r = await sgit.run(['update-ref', '--stdin'], { input: `start\n${cmds.join('\n')}\nprepare\ncommit\n`, ok: true });
    if (r.code !== 0) return false;
  }
  return true;
}

export interface ShrinkResult { ok: boolean; /** bytes the quarantine held before and after (its own objects only) */ before: number; after: number; why?: string }

async function localBytes(mgit: CarrierGit): Promise<number> {
  const r = await mgit.run(['count-objects', '-v'], { ok: true });
  const n = (k: string): number => Number(new RegExp(`^${k}: (\\d+)`, 'm').exec(r.out)?.[1] ?? 0);
  return (n('size') + n('size-pack')) * 1024;
}

/** Drop from the quarantine every object the history already holds. Idempotent, safe to repeat, safe to cut off. */
export async function shrinkQuarantine(o: { sgit: CarrierGit; mgit: CarrierGit; mrDir: string; histDir: string; /** below this many bytes of its own, the quarantine is left alone (default 256 KiB) */ minBytes?: number; /** test hook: throw at a named point to model a crash */ crash?: (point: string) => void }): Promise<ShrinkResult> {
  const before = await localBytes(o.mgit);
  o.crash?.('shrink:start');
  if (!(await link(o.mrDir, o.histDir))) return { ok: false, before, after: before, why: 'the history cannot be shared with the quarantine' };
  o.crash?.('shrink:linked');
  // 3. pins first; 4. only then does anything get dropped
  if (!(await pin(o.sgit, o.mgit))) return { ok: false, before, after: before, why: 'the quarantine\'s references could not be pinned in the history' };
  o.crash?.('shrink:pinned');
  // WHY a floor: a few loose files are not worth a repack on every round; the pins above still ran, so what was dropped earlier stays protected
  if (before < (o.minBytes ?? 256 * 1024)) return { ok: true, before, after: before };
  // `-a -d -l`: one new pack with only the objects the quarantine itself needs, then the old packs go. `-q`: no progress text.
  const rp = await o.mgit.run(['repack', '-a', '-d', '-l', '-q'], { ok: true });
  if (rp.code !== 0) return { ok: false, before, after: before, why: `repack refused: ${rp.err.trim().split('\n').pop()?.slice(0, 120) ?? ''}` };
  o.crash?.('shrink:repacked');
  // loose copies of what the history holds (small updates arrive as loose files, not as a pack)
  await o.mgit.run(['prune-packed', '-q'], { ok: true });
  return { ok: true, before, after: await localBytes(o.mgit) };
}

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

/** Give the quarantine back its own full copy and stop borrowing. WHY: the history is about to be repaired, and its second repair tier REPLACES the
 *  hidden folder; a quarantine that still borrowed from the old one would be left pointing at objects that are gone, and the carrier copy of our
 *  head (the way the history is restored after such a repair) would be lost with them. Without `-l`, `repack -a -d` pulls the borrowed objects in.
 *  Returns false when the history could not be read (then nothing was changed except possibly extra local objects). Costs one temporary full copy. */
export async function materialize(mgit: CarrierGit, mrDir: string): Promise<boolean> {
  if (!(await isLinked(mrDir))) return true;
  const rp = await mgit.run(['repack', '-a', '-d', '-q'], { ok: true });
  if (rp.code !== 0) return false;
  await unlink(mrDir);
  return true;
}

/** After the history was replaced and could not be copied first: forget the quarantine's references whose objects are gone, so its next fetch is not
 *  refused over an old reference ("bad object"). Peers send what is needed again. Only references are removed; no object is touched. */
export async function dropUnreadableRefs(mgit: CarrierGit): Promise<number> {
  const l = await mgit.run(['for-each-ref', '--format=%(refname) %(objectname)'], { ok: true });
  const rows = l.out.split('\n').filter(Boolean).map((x) => x.split(' '));
  if (!rows.length) return 0;
  const c = await mgit.run(['cat-file', '--batch-check'], { input: rows.map((r) => r[1]).join('\n') + '\n', ok: true });
  const lines = c.out.split('\n');
  const dead = rows.filter((_, i) => /missing$/.test(lines[i] ?? ''));
  for (const r of dead) await mgit.run(['update-ref', '-d', r[0]], { ok: true });
  return dead.length;
}
