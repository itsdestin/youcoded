// Mesh project files, design 5.7 "The same merge on every device" and the four T4 changes (Phase 0: T4 verdict).
//
// WHAT: the app's OWN merge of two project histories, written over git plumbing (never `git merge`, no rename detection,
// no `--diff-algorithm`), plus the rule for which of several heads to merge. It is a port of the proven prototype
// (docs/active/prototypes/2026-11-14-mesh-phase0/T4/lib.mjs, carrier.mjs) made async, mode-preserving and safe against hostile names.
//
// WHY it exists: with git's own merge, three devices that each merge the others' merges never settle (68 of 150 dense schedules).
// The four changes that make 1,000 of 1,000 schedules settle, each marked below where it lives:
//   1 own merge over plumbing, with a clash rule: the LOWER BLOB ID keeps the name, the other becomes "name (from Device, date)";
//     one edited and one deleted -> the edit is kept; both renamed differently -> both names kept (a rename is a delete plus an add);
//     a file against a folder of the same name -> the folder keeps the name.
//   2 several merge bases -> merge them into one shared ancestor that LEAVES OUT whatever they disagree on (never picks a winner).
//   3 which head to merge: a head whose user (non-merge) commits are all inside another head is "covered" and ignored; a merge commit
//     is made only when each head has user commits the other lacks; on a content tie the head with more history wins, then the lower id.
//   4 duplicate copies stay in history but are not written to the folder (see hiddenCopies).
// Everything that matters for convergence is a pure function of commit ids, never of the merging device or its clock.
import fs from 'fs';
import path from 'path';
import { CarrierGit } from './git-run';
import { conflictCopyName } from '../../sync-spaces/guards';
import { isCommentsSidecar, neverSyncRule } from './inbound';
import { mergeCommentSidecars } from '../../doc-comments/merge-sidecars';
import { Notes } from './large';
import { isKeynoteBytes } from './keynote';

const ZERO = '0000000000000000000000000000000000000000';
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SHA = /^[0-9a-f]{40}$/;

export interface Ent { mode: string; oid: string }
const MESH_AUTHOR = { GIT_AUTHOR_NAME: 'YouCoded Mesh', GIT_AUTHOR_EMAIL: 'mesh@youcoded.invalid', GIT_COMMITTER_NAME: 'YouCoded Mesh', GIT_COMMITTER_EMAIL: 'mesh@youcoded.invalid' };

/** A merge's outcome: the commit and the conflict copies it created (relative paths). */
export interface MergeOutcome { id: string; copies: string[]; events: string[] }

// ---- names of conflict copies, from COMMIT DATA only --------------------------------------------------------------------------

/** WHY from the commit and not from "who delivered it": every device must name a copy identically, so the name can only come from data
 *  inside the commit. Raw commit text is never used as it is (threat model G-8): the device name is cut out of the author line, reduced
 *  to letters, digits and a few marks, capped at 40 characters; the date is formatted from a validated UTC number. */
function copyLabelFromAuthor(author: string): string {
  const m = /^YouCoded Sync \((.*)\)$/s.exec(author);
  const raw = (m ? m[1] : author).normalize('NFC');
  // parentheses are removed because the copy-suffix pattern relies on "(from X, date)" having none inside
  const s = raw.replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/^[. ]+/, '').slice(0, 40).trim();
  return s || 'device';
}
/** The date a conflict copy shows: the day on the clock of the device that SAVED the version (the commit's own author date carries that device's time zone), so it reads as the person's own day and every device
 *  still builds the same name. Anything that is not a plausible date falls back to the UTC day of the timestamp. The returned Date is noon UTC of that day (the name only uses its date part). */
function copyDay(at: number, authorIso: string | undefined): Date {
  const m = authorIso ? /^(20\d\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T/.exec(authorIso) : null;
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)) : validDate(at);
}
function validDate(at: number): Date {
  // 2000-01-01 .. 2100-01-01; anything else is shown as the epoch, so a forged timestamp cannot produce an odd name
  return new Date(Number.isInteger(at) && at >= 946_684_800 && at <= 4_102_444_800 ? at * 1000 : 0);
}

// ---- hidden duplicates (change 4) ----------------------------------------------------------------------------------------------

const COPY_RE = / \(from [^()]*\)(?=(\.[^./]*)?$)/;
const ROOT_RE = /( \(from [^()]*\))+(?=(\.[^./]*)?$)/; // every layer of copy suffix
/** Conflict copies whose bytes equal their original (or an earlier-named copy of it). A pure function of the file list. They stay in the
 *  stored history but are neither written nor shown, so a later three-way merge can never read their absence as "a user deleted it"
 *  (deleting them lost a user's line in seed 892). */
export function hiddenCopies(entries: ReadonlyMap<string, string>): Set<string> {
  const hidden = new Set<string>(); const kept = new Map<string, Set<string>>();
  for (const f of [...entries.keys()].filter((p) => COPY_RE.test(p)).sort()) {
    const root = f.replace(ROOT_RE, '');
    if (!kept.has(root)) kept.set(root, new Set(entries.has(root) ? [entries.get(root)!] : []));
    const seen = kept.get(root)!;
    if (seen.has(entries.get(f)!)) hidden.add(f); else seen.add(entries.get(f)!);
  }
  return hidden;
}

// ---- repository with memoised answers ------------------------------------------------------------------------------------------

interface RawChange { status: string; base: Ent | null; next: Ent | null }

export class HistoryRepo {
  private haveSet = new Set<string>();
  private ancCache = new Map<string, boolean>();
  private metaCache = new Map<string, { tree: string; at: number; author: string }>();
  private cntCache = new Map<string, number>();
  private mc = new Map<string, MergeOutcome>();
  private originCache = new Map<string, { dev: string; at: number; iso: string }>();
  readonly notes: Notes;
  constructor(readonly git: CarrierGit, private readonly tmpDir: string) { this.notes = new Notes(git); }

  /** Forget everything remembered (a repaired repository may have different objects). */
  reset(): void { this.haveSet.clear(); this.ancCache.clear(); this.metaCache.clear(); this.cntCache.clear(); this.mc.clear(); this.originCache.clear(); }

  async has(id: string): Promise<boolean> {
    if (this.haveSet.has(id)) return true;
    if (!SHA.test(id)) return false;
    const ok = (await this.git.run(['cat-file', '-e', `${id}^{commit}`], { ok: true })).code === 0;
    if (ok) this.haveSet.add(id);
    return ok;
  }
  async isAnc(a: string, b: string): Promise<boolean> {
    if (a === b) return true;
    const k = `${a}:${b}`; let v = this.ancCache.get(k);
    if (v === undefined) { v = (await this.git.run(['merge-base', '--is-ancestor', a, b], { ok: true })).code === 0; this.ancCache.set(k, v); }
    return v;
  }
  async meta(id: string): Promise<{ tree: string; at: number; author: string }> {
    let m = this.metaCache.get(id);
    if (!m) {
      const [tree, at, author] = (await this.git.out(['log', '-1', '--format=%T%x1f%at%x1f%an', id])).split('\x1f');
      m = { tree, at: Number(at), author }; this.metaCache.set(id, m);
    }
    return m;
  }
  async count(id: string): Promise<number> {
    let n = this.cntCache.get(id);
    if (n === undefined) { n = Number(await this.git.out(['rev-list', '--count', id])); this.cntCache.set(id, n); }
    return n;
  }
  async mergeBases(a: string, b: string): Promise<string[]> {
    return (await this.git.run(['merge-base', '--all', a, b], { ok: true })).out.split('\n').filter(Boolean).sort();
  }
  /** Joins two histories that share nothing when which files to end on is already known (`keep`'s): nothing is combined or guessed. */
  async joinKeeping(keep: string, other: string): Promise<string> {
    const k = await this.meta(keep); const at = Math.max(k.at, (await this.meta(other)).at);
    const env = { ...MESH_AUTHOR, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
    const [p1, p2] = [keep, other].sort();
    return (await this.git.out(['commit-tree', k.tree, '-p', p1, '-p', p2, '-m', 'mesh merge'], { env })).trim();
  }
  /** Joins two histories that share nothing against a list of files both sides once held: a file one side changed or deleted since follows that side. The list's own file contents may be gone. */
  async joinOn(a: string, b: string, base: Map<string, { mode: string; oid: string }>): Promise<{ id: string; copies: string[] }> {
    const tree = await this.buildTree(EMPTY_TREE, [...base].map(([p, e]) => `${e.mode} ${e.oid}\t${p}`), true);
    const [p1, p2] = [a, b].sort();
    const merged = await this.mergeTrees(tree, p1, p2, false);
    const at = Math.max((await this.meta(p1)).at, (await this.meta(p2)).at);
    const env = { ...MESH_AUTHOR, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
    return { id: (await this.git.out(['commit-tree', merged.tree, '-p', p1, '-p', p2, '-m', 'mesh merge'], { env })).trim(), copies: merged.copies };
  }
  /** Are all NON-MERGE commits reachable from `a` also reachable from `b`? */
  async covered(a: string, b: string): Promise<boolean> {
    return (await this.git.out(['rev-list', '--no-merges', '--max-count=1', a, `^${b}`])) === '';
  }
  async treeEntries(treeish: string): Promise<Map<string, Ent>> {
    const out = (await this.git.run(['ls-tree', '-r', '-z', treeish])).out;
    const m = new Map<string, Ent>();
    for (const l of out.split('\0').filter(Boolean)) { const tab = l.indexOf('\t'); const [mode, , oid] = l.slice(0, tab).split(' '); m.set(l.slice(tab + 1), { mode, oid }); }
    return m;
  }

  /** Device and UTC date of the commit that made a version of `file` on `side`: the latest non-merge commit that touched it among the side's
   *  ancestors; if none did (a merge made the file), the latest non-merge commit of the side. All commit data, so every device agrees. */
  private async origin(side: string, file: string): Promise<{ dev: string; at: number; iso: string }> {
    const k = `${side}\0${file}`; let v = this.originCache.get(k);
    if (v) return v;
    let r = await this.git.out(['log', '-1', '--full-history', '--no-merges', '--format=%an%x1f%at%x1f%aI', side, '--', file]);
    if (!r) r = await this.git.out(['log', '-1', '--no-merges', '--format=%an%x1f%at%x1f%aI', side]);
    const [dev, at, iso] = r.split('\x1f');
    v = { dev: copyLabelFromAuthor(dev ?? ''), at: Number(at), iso: iso ?? '' }; this.originCache.set(k, v);
    return v;
  }

  private async diffRaw(baseTree: string, tree: string): Promise<Map<string, RawChange>> {
    const out = (await this.git.run(['diff-tree', '-r', '--raw', '-z', '--no-renames', baseTree, tree])).out;
    const parts = out.split('\0'); const m = new Map<string, RawChange>();
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (!parts[i]) break;
      const f = parts[i].slice(1).split(' '); // oldmode newmode oldoid newoid status
      m.set(parts[i + 1], { status: f[4], base: f[2] === ZERO ? null : { mode: f[0], oid: f[2] }, next: f[3] === ZERO ? null : { mode: f[1], oid: f[3] } });
    }
    return m;
  }

  private async tmp(prefix: string): Promise<string> {
    await fs.promises.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    return fs.promises.mkdtemp(path.join(this.tmpDir, prefix));
  }

  /** Text merge of one file: the merged blob id, or null when it conflicts, is binary or fails (all of which are a clash). */
  private async lineMerge(base: string, a: string, b: string): Promise<string | null> {
    // (the base of a re-joined history can name contents that were lost with the old one: both versions are kept then)
    if ((await this.git.run(['cat-file', '-e', base], { ok: true })).code !== 0) return null;
    // WHY never: two large-file notes blended line by line would name a file that exists nowhere
    for (const oid of [base, a, b]) if (await this.notes.of(oid)) return null;
    const dir = await this.tmp('mf-');
    try {
      const w = async (n: string, oid: string): Promise<string> => { const f = path.join(dir, n); await fs.promises.writeFile(f, (await this.git.bytes(['cat-file', 'blob', oid])).out); return f; };
      const fa = await w('a', a); const fb = await w('b', base); const fc = await w('c', b);
      // WHY no --diff-algorithm: it is newer than the other plumbing used here; git's default keeps older gits working.
      const r = await this.git.bytes(['merge-file', '-p', '-L', 'x', '-L', 'base', '-L', 'y', fa, fb, fc], { ok: true });
      if (r.code !== 0) return null;
      return (await this.git.run(['hash-object', '-w', '--stdin'], { input: r.out })).out.trim();
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  }

  private async commentMerge(base: string | null, a: string, b: string): Promise<string | null> {
    const text = async (oid: string): Promise<string> => (await this.git.bytes(['cat-file', 'blob', oid])).out.toString('utf8');
    const out = mergeCommentSidecars(base === null ? null : await text(base), await text(a), await text(b));
    return out === null ? null : (await this.git.run(['hash-object', '-w', '--stdin'], { input: Buffer.from(out) })).out.trim();
  }

  /** `commit` with these files under new names. Fixed author and the commit's own date: two computers doing this write the same commit. */
  async renamed(commit: string, names: ReadonlyMap<string, string>): Promise<string> {
    const k = await this.meta(commit); const entries = await this.treeEntries(commit);
    const lines = [...names].flatMap(([p, to]) => [`0 ${'0'.repeat(40)}\t${p}`, `${entries.get(p)!.mode} ${entries.get(p)!.oid}\t${to}`]);
    const tree = await this.buildTree(k.tree, [...lines.filter((l) => l.startsWith('0 ')), ...lines.filter((l) => !l.startsWith('0 '))], true);
    const env = { ...MESH_AUTHOR, GIT_AUTHOR_DATE: `${k.at} +0000`, GIT_COMMITTER_DATE: `${k.at} +0000` };
    return (await this.git.out(['commit-tree', tree, '-p', commit, '-m', 'mesh rename'], { env })).trim();
  }

  /** Build a tree from `t1` with `lines` applied ("mode oid\tpath", mode 0 removes), through a throwaway index. */
  private async buildTree(t1: string, lines: string[], missingOk = false): Promise<string> {
    const dir = await this.tmp('ix-');
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    try {
      await this.git.run(['read-tree', t1], { env });
      if (lines.length) await this.git.run(['update-index', '--index-info'], { env, input: lines.join('\n') + '\n' });
      return (await this.git.run(['write-tree', ...(missingOk ? ['--missing-ok'] : [])], { env })).out.trim();
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  }

  /** Three-way merge of two commits' trees against a base tree. No rename detection. `forBase`: the merge only builds the shared ancestor
   *  of a criss-cross, so whatever the bases disagree on is LEFT OUT (change 2). */
  private async mergeTrees(baseTree: string, p1: string, p2: string, forBase: boolean): Promise<{ tree: string; copies: string[]; events: string[] }> {
    const t1 = (await this.meta(p1)).tree; const t2 = (await this.meta(p2)).tree;
    const d1 = await this.diffRaw(baseTree, t1); const d2 = await this.diffRaw(baseTree, t2);
    const upd = new Map<string, Ent | null>(); // applied on top of p1's tree
    const copyList: Array<{ path: string; ent: Ent; side: string }> = [];
    const events: string[] = [];
    const sameEnt = (a: Ent | null, b: Ent | null): boolean => (a === null || b === null ? a === b : a.oid === b.oid && a.mode === b.mode);
    for (const p of [...new Set([...d1.keys(), ...d2.keys()])].sort()) {
      const x = d1.get(p); const y = d2.get(p);
      if (!x) { upd.set(p, y!.next); continue; }
      if (!y) continue;
      if (sameEnt(x.next, y.next)) continue;
      if (forBase && (x.next === null || y.next === null)) { upd.set(p, null); continue; }
      if (x.next === null) { upd.set(p, y.next); events.push(`edit-beats-delete ${p}`); continue; } // x deleted, y edited
      if (y.next === null) { events.push(`edit-beats-delete ${p}`); continue; }
      if (x.next.oid === y.next.oid) { // same bytes, different mode: the executable one wins, on every device
        if (y.next.mode === '100755') upd.set(p, y.next);
        continue;
      }
      let merged: string | null = null;
      // comments are merged by what they say, never line by line (that could leave a file nothing can read)
      if (isCommentsSidecar(p)) merged = await this.commentMerge(x.base?.oid ?? null, x.next.oid, y.next.oid);
      else if (x.base !== null) merged = await this.lineMerge(x.base.oid, x.next.oid, y.next.oid);
      if (merged) { upd.set(p, { mode: x.next.mode === '100755' || y.next.mode === '100755' ? '100755' : x.next.mode, oid: merged }); continue; }
      if (forBase) { upd.set(p, null); continue; }
      const xWins = x.next.oid < y.next.oid; // lower blob id keeps the name
      events.push(`clash ${p}`);
      // WHY no copy for a secret: a "(from ...)" copy would be a NEW file carrying a secret (isNeverSyncPath rule of git-transport.ts, re-applied here).
      // (a Keynote presentation ends like a key file and is not one: it gets its copy)
      const keynote = /\.key$/i.test(p) && isKeynoteBytes((await this.git.bytes(['cat-file', 'blob', x.next.oid])).out);
      if (neverSyncRule(p, keynote ? new Set([p]) : undefined)) { if (!xWins) upd.set(p, y.next); events.push(`secret-clash ${p}`); continue; }
      if (xWins) copyList.push({ path: p, ent: y.next, side: p2 }); else { upd.set(p, y.next); copyList.push({ path: p, ent: x.next, side: p1 }); }
    }
    const final = await this.treeEntries(t1);
    for (const [p, e] of upd) { if (e === null) final.delete(p); else final.set(p, e); }
    if (forBase) {
      const names = [...final.keys()]; const asDir = new Set<string>();
      for (const n of names) { let i = n.indexOf('/'); while (i >= 0) { asDir.add(n.slice(0, i)); i = n.indexOf('/', i + 1); } }
      const lines: string[] = [];
      for (const n of names) if (asDir.has(n)) lines.push(`0 ${ZERO}\t${n}`); // a file and a folder of one name cannot be in one tree
      for (const [p, e] of upd) lines.push(e === null ? `0 ${ZERO}\t${p}` : `${e.mode} ${e.oid}\t${p}`);
      return { tree: await this.buildTree(t1, lines), copies: [], events };
    }
    // a file against a folder of the same name: the folder keeps the name, the file becomes a copy
    const dirs = new Set<string>();
    for (const p of final.keys()) { let i = p.indexOf('/'); while (i >= 0) { dirs.add(p.slice(0, i)); i = p.indexOf('/', i + 1); } }
    for (const p of [...final.keys()].sort()) if (dirs.has(p)) {
      const ent = final.get(p)!; final.delete(p); upd.set(p, null);
      const here = await this.git.out(['rev-parse', '-q', '--verify', `${t1}:${p}`], { ok: true });
      copyList.push({ path: p, ent, side: here === ent.oid ? p1 : p2 }); events.push(`file-vs-folder ${p}`);
    }
    copyList.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.ent.oid < b.ent.oid ? -1 : a.ent.oid > b.ent.oid ? 1 : 0));
    const added: string[] = [];
    for (const c of copyList) {
      const o = await this.origin(c.side, c.path);
      let name = conflictCopyName(c.path, o.dev, copyDay(o.at, o.iso)); let i = 2;
      while (final.has(name) && final.get(name)!.oid !== c.ent.oid) name = conflictCopyName(c.path, `${o.dev} ${i++}`, copyDay(o.at, o.iso));
      if (final.get(name)?.oid === c.ent.oid) { events.push(`copy-already-there ${name}`); continue; } // this version is already kept
      final.set(name, c.ent); upd.set(name, c.ent); added.push(name); events.push(`copy ${name}`);
    }
    const lines: string[] = [];
    for (const [p, e] of upd) if (e === null) lines.push(`0 ${ZERO}\t${p}`);
    for (const [p, e] of upd) if (e !== null) lines.push(`${e.mode} ${e.oid}\t${p}`);
    return { tree: await this.buildTree(t1, lines), copies: added, events };
  }

  /** Shared ancestor of a criss-cross (change 2): the bases merged pairwise, leaving out whatever they disagree on. */
  private async virtualBase(bases: string[]): Promise<string> {
    let v = bases[0];
    for (const b of bases.slice(1)) {
      const key = `vb:${v}:${b}`; const hit = this.mc.get(key);
      if (hit) { v = hit.id; continue; }
      const sub = await this.mergeBases(v, b);
      const bt = sub.length === 0 ? EMPTY_TREE : sub.length === 1 ? (await this.meta(sub[0])).tree : (await this.meta(await this.virtualBase(sub))).tree;
      const { tree } = await this.mergeTrees(bt, v, b, true);
      const at = Math.max((await this.meta(v)).at, (await this.meta(b)).at);
      const env = { ...MESH_AUTHOR, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
      const id = (await this.git.out(['commit-tree', tree, '-p', v, '-p', b, '-m', 'mesh virtual base'], { env })).trim();
      this.mc.set(key, { id, copies: [], events: [] }); v = id;
    }
    return v;
  }

  /** The merge commit of two commits: fixed author and message, the LATER parent's date, parents sorted by id (so two devices merging the
   *  same two commits write the same commit). `fresh` (via the returned copies) lists what a first-time merge created. */
  async mergeCommit(x: string, y: string): Promise<MergeOutcome & { fresh: boolean }> {
    if (x === y) return { id: x, copies: [], events: [], fresh: false };
    if (await this.isAnc(x, y)) return { id: y, copies: [], events: [], fresh: false };
    if (await this.isAnc(y, x)) return { id: x, copies: [], events: [], fresh: false };
    const [p1, p2] = [x, y].sort();
    const key = `${p1}:${p2}`; const hit = this.mc.get(key);
    if (hit) return { ...hit, fresh: false };
    const bases = await this.mergeBases(p1, p2);
    let baseTree: string;
    if (bases.length === 0) baseTree = EMPTY_TREE;
    else if (bases.length === 1) baseTree = (await this.meta(bases[0])).tree;
    else baseTree = (await this.meta(await this.virtualBase(bases))).tree;
    const { tree, copies, events } = await this.mergeTrees(baseTree, p1, p2, false);
    const at = Math.max((await this.meta(p1)).at, (await this.meta(p2)).at);
    const env = { ...MESH_AUTHOR, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
    const id = (await this.git.out(['commit-tree', tree, '-p', p1, '-p', p2, '-m', 'mesh merge'], { env })).trim();
    const out = { id, copies, events };
    this.mc.set(key, out);
    return { ...out, fresh: true };
  }

  /** Change 3: from our head and the candidate heads, the commit this device should end on, merging only where each side has user commits the
   *  other lacks. Returns the new head and the copies created. */
  async chooseHead(head: string | null, cands: string[]): Promise<{ head: string | null; copies: string[]; events: string[]; merged: number }> {
    let heads = [...new Set([head, ...cands].filter((h): h is string => !!h))];
    if (heads.length === 0) return { head, copies: [], events: [], merged: 0 };
    const covCache = new Map<string, boolean>();
    const C = async (a: string, b: string): Promise<boolean> => { const k = `${a}:${b}`; let v = covCache.get(k); if (v === undefined) { v = await this.covered(a, b); covCache.set(k, v); } return v; };
    // WHY more history first on a tie: lower id alone dead-locked in 3 of 500 schedules (a device whose head descends from the lower-id one never gave way).
    const beats = async (o: string, h: string): Promise<boolean> => { const co = await this.count(o); const ch = await this.count(h); return co > ch || (co === ch && o < h); };
    const keep: string[] = [];
    for (const h of heads) {
      let dominated = false;
      for (const o of heads) {
        if (o === h) continue;
        if ((await C(h, o)) && (!(await C(o, h)) || (await beats(o, h)))) { dominated = true; break; }
      }
      if (!dominated) keep.push(h);
    }
    heads = keep.sort();
    let cur = heads[0]; const copies: string[] = []; const events: string[] = []; let merged = 0;
    for (const h of heads.slice(1)) {
      const r = await this.mergeCommit(cur, h);
      // WHY copies are reported even when the merge was remembered: an earlier apply that failed must still tell the user about them
      cur = r.id; copies.push(...r.copies); events.push(...r.events); if (r.fresh) merged++;
    }
    return { head: cur, copies, events, merged };
  }
}

export const defaultTmpDir = (gitDir: string): string => path.join(gitDir, 'mesh-tmp');
