// Idempotent startup repair for data mis-filed by the slug-encoding bug. NEVER unlink (quarantine),
// NEVER union two transcripts (parentUuid chains break), classify duplicates by content, and never
// auto-resolve a true fork: snapshot, surface, leave the disk alone.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';
import { firstCwd, scanFirstCwd, isForeignCwd } from '../transcript-cwd';
import { readFolders } from '../saved-folders';
import { getManagedRoots } from '../sync-spaces/service';
import { getConversationStore } from './service';
import { log } from '../logger';
import { perfMark } from '../perf-marks';
import { createScanCache } from '../scan-cache';
import { readState, writeState, defaultStateFile } from './slug-repair-state';

/** `fn` over `items`, at most `limit` at once; results in the items' order. */
async function mapInOrder<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function uuidSet(filePath: string): Set<string> {
  const out = new Set<string>();
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.includes('"uuid"')) continue;
    try {
      const u = (JSON.parse(line) as { uuid?: unknown }).uuid;
      if (typeof u === 'string') out.add(u);
    } catch { /* corrupt line — skip */ }
  }
  return out;
}

export function fileMd5(filePath: string): string {
  return crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
}

/** uuid -> md5 of the raw line. Raw bytes, not re-stringified JSON, so in-place truncation or
 *  corruption shows. */
function uuidContentHashes(filePath: string): Map<string, string> {
  const out = new Map<string, string>();
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.includes('"uuid"')) continue;
    try {
      const u = (JSON.parse(line) as { uuid?: unknown }).uuid;
      if (typeof u === 'string') out.set(u, crypto.createHash('md5').update(line).digest('hex'));
    } catch { /* corrupt line — skip */ }
  }
  return out;
}

/** Equal uuid sets with other byte differences count as subset: metadata lines differ per copy. */
export function classifyPair(wrongCopy: string, correctCopy: string):
  'identical' | 'wrong-is-subset' | 'wrong-is-superset' | 'fork' {
  if (fileMd5(wrongCopy) === fileMd5(correctCopy)) return 'identical';
  // A shared uuid with different bytes means one copy is damaged: 'fork', or the intact one could be
  // quarantined.
  const wHashes = uuidContentHashes(wrongCopy);
  const cHashes = uuidContentHashes(correctCopy);
  for (const [u, h] of wHashes) {
    const ch = cHashes.get(u);
    if (ch !== undefined && ch !== h) return 'fork';
  }
  const w = uuidSet(wrongCopy);
  const c = uuidSet(correctCopy);
  let wOnly = 0; for (const u of w) if (!c.has(u)) wOnly++;
  let cOnly = 0; for (const u of c) if (!w.has(u)) cOnly++;
  if (wOnly === 0) return 'wrong-is-subset';
  if (cOnly === 0) return 'wrong-is-superset';
  return 'fork';
}

/** Never inside ~/.claude/projects: readers of that tree would adopt it as a project. */
export class Quarantine {
  readonly homeRoot: string;
  readonly dir: string;
  constructor(homeRoot: string = os.homedir()) {
    this.homeRoot = homeRoot;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.dir = path.join(homeRoot, '.youcoded', 'repair-quarantine', stamp);
  }
  log(line: string): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(path.join(this.dir, 'decisions.log'), `${new Date().toISOString()} ${line}\n`);
  }
  private destFor(absPath: string): string {
    const rel = path.relative(this.homeRoot, absPath);
    const dest = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    return dest;
  }
  /** Reversible move. Returns false if the rename fails; never copy+delete real content. */
  move(absPath: string, why: string): boolean {
    try {
      const dest = this.destFor(absPath);
      // Windows would replace a file with a folder; refuse as POSIX does. File onto file replaces,
      // superseding a fork snapshot on purpose.
      const destStat = fs.statSync(dest, { throwIfNoEntry: false });
      if (destStat && !destStat.isDirectory() && fs.statSync(absPath).isDirectory()) {
        throw new Error('EEXIST: a file already sits at the quarantine destination');
      }
      fs.renameSync(absPath, dest);
      this.log(`MOVE ${absPath} (${why})`);
      return true;
    } catch (e) {
      // Retiring an emptied folder collides when its files were already quarantined one by one; only
      // a verified-empty folder is removed.
      if (this.isEmptyDir(absPath)) {
        try {
          fs.rmdirSync(absPath);
          this.log(`RETIRE-EMPTY-DIR ${absPath} (${why}) — contents already quarantined individually`);
          return true;
        } catch { /* fall through to the SKIP-MOVE log below */ }
      }
      this.log(`SKIP-MOVE ${absPath} (${why}) — rename failed: ${String(e)}`);
      return false;
    }
  }
  private isEmptyDir(p: string): boolean {
    try { return fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0; }
    catch { return false; }
  }
  /** Copy for a fork; the live tree stays untouched. */
  snapshot(absPath: string, why: string): void {
    try {
      fs.copyFileSync(absPath, this.destFor(absPath));
      this.log(`SNAPSHOT ${absPath} (${why})`);
    } catch (e) {
      this.log(`SKIP-SNAPSHOT ${absPath} — copy failed: ${String(e)}`);
    }
  }
}

export interface RepairOpts {
  projectsDir: string;          // ~/.claude/projects
  homeDir: string;              // os.homedir()
  knownFolders: string[];       // saved folders + managed roots, absolute paths
  quarantine: Quarantine;
  liveMs?: number;              // default LIVE_MTIME_MS
  now?: () => number;           // test seam
  // Test seam for the platform-relative foreign-cwd check.
  platform?: NodeJS.Platform;
  // Forks held from a prior run are not re-snapshotted.
  heldForks?: Set<string>;
  // Cached first-cwd read in production.
  firstCwdOf?: (file: string) => Promise<string | null>;
}
export interface RepairFinding {
  sessionId: string;
  homeFolder: string;           // the real project
  // 'rename-failed': a promotion rename threw; both copies survive. 'record-repaired': record only,
  // no file moved. 'record-repair-failed': the record write threw, after any move succeeded.
  kind: 'moved' | 'quarantined' | 'replaced-with-superset' | 'fork-surfaced' | 'deferred-live' | 'rename-failed' | 'record-repaired' | 'record-repair-failed';
  paths: string[];
}

export const LIVE_MTIME_MS = 10 * 60 * 1000; // "live" = appended within 10 minutes

function topLevelJsonl(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      // Direct children only: subagent transcripts travel with their parent.
      .filter(e => e.isFile() && e.name.endsWith('.jsonl'))
      .map(e => path.join(dir, e.name));
  } catch { return []; }
}

function isLive(file: string, liveMs: number, now: () => number): boolean {
  try { return now() - fs.statSync(file).mtimeMs < liveMs; } catch { return true; } // unknown → live (safe)
}

// No realpath: a symlinked saved folder is skipped rather than risk misfiling.
const sameDir = (a: string, b: string) => path.resolve(a) === path.resolve(b);

export async function repairHomeForks(opts: RepairOpts): Promise<RepairFinding[]> {
  const { projectsDir, homeDir, knownFolders, quarantine: q } = opts;
  const liveMs = opts.liveMs ?? LIVE_MTIME_MS;
  const now = opts.now ?? Date.now;
  const platform = opts.platform ?? process.platform;
  const findings: RepairFinding[] = [];
  const homeSlugDir = path.join(projectsDir, ccProjectSlug(homeDir));

  for (const file of topLevelJsonl(homeSlugDir)) {
    const sessionId = path.basename(file, '.jsonl');
    if (isLive(file, liveMs, now)) {
      findings.push({ sessionId, homeFolder: '', kind: 'deferred-live', paths: [file] });
      continue;
    }
    // Safe to await between isLive and the rename: main.ts pauses the sweeps around the repair.
    const cwd = await firstCwd(file, platform);        // the transcript's first cwd, not the slug:
    if (!cwd || isForeignCwd(cwd, platform)) continue; // the slug would call the fork a resident
    const P = knownFolders.find(p => sameDir(p, cwd));
    if (!P || sameDir(P, homeDir)) continue;

    const correctDir = path.join(projectsDir, ccProjectSlug(P));
    const correct = path.join(correctDir, path.basename(file));
    if (!fs.existsSync(correct)) {
      // Guard mkdir and rename: a failure loses nothing and must not abort the run.
      try {
        fs.mkdirSync(correctDir, { recursive: true });
        fs.renameSync(file, correct);
      } catch (e) {
        q.log(`ERROR ${sessionId}: move-to-correct rename failed — $HOME copy still at ${file}: ${String(e)}`);
        findings.push({ sessionId, homeFolder: P, kind: 'rename-failed', paths: [file] });
        continue;
      }
      q.log(`MOVE-TO-CORRECT ${file} -> ${correct}`);
      findings.push({ sessionId, homeFolder: P, kind: 'moved', paths: [correct] });
      continue;
    }
    switch (classifyPair(file, correct)) {
      case 'identical':
      case 'wrong-is-subset':
        if (q.move(file, `6.1 ${sessionId}: $HOME copy ⊆ correct copy`)) {
          findings.push({ sessionId, homeFolder: P, kind: 'quarantined', paths: [file] });
        }
        break;
      case 'wrong-is-superset': {
        // CRITICAL: never move `correct` while CC appends to it (the inode is stolen and turns are
        // lost). Defer the pair.
        if (isLive(correct, liveMs, now)) {
          findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
          break;
        }
        if (q.move(correct, `6.1 ${sessionId}: correct copy superseded`)) {
          // If this rename throws, both copies still exist: report where.
          try {
            fs.renameSync(file, correct);
            q.log(`MOVE-TO-CORRECT ${file} -> ${correct} (superset)`);
            findings.push({ sessionId, homeFolder: P, kind: 'replaced-with-superset', paths: [correct] });
          } catch (e) {
            const quarantinedAt = path.join(q.dir, path.relative(q.homeRoot, correct));
            q.log(`ERROR ${sessionId}: promotion rename failed after quarantine — superseded copy at ${quarantinedAt}, $HOME copy still at ${file}: ${String(e)}`);
            findings.push({ sessionId, homeFolder: P, kind: 'rename-failed', paths: [file, quarantinedAt] });
          }
        }
        break;
      }
      case 'fork':
        // Snapshotting a live file can capture a torn write: defer.
        if (isLive(correct, liveMs, now)) {
          findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
          break;
        }
        // A fork is NEVER automated. Snapshot once; keep surfacing until a human resolves it.
        if (opts.heldForks?.has(sessionId)) {
          q.log(`SKIP-SNAPSHOT fork ${sessionId}: snapshots already held from a prior run`);
        } else {
          q.snapshot(file, `6.1 FORK ${sessionId} ($HOME copy)`);
          q.snapshot(correct, `6.1 FORK ${sessionId} (project copy)`);
        }
        q.log(`ATTENTION fork ${sessionId}: ${file} vs ${correct} — both left on disk; user decision required`);
        findings.push({ sessionId, homeFolder: P, kind: 'fork-surfaced', paths: [file, correct] });
        break;
    }
  }
  return findings;
}

/** Per-session repair of conversation records and sync-space copies filed under wrong buckets.
 *  By session, never by bucket: a legitimate bucket can hold a few mis-filed sessions. Record repair
 *  is metadata-only (no lastActive), enough to stop the reconciler re-filing them. */
export async function repairRecordsAndSpace(
  opts: RepairOpts & { store: import('./conversation-store').ConversationStore; spaceRoot: string },
): Promise<RepairFinding[]> {
  const { projectsDir, homeDir, knownFolders, quarantine: q, store, spaceRoot } = opts;
  const liveMs = opts.liveMs ?? LIVE_MTIME_MS;
  const now = opts.now ?? Date.now;
  // Same platform test seam.
  const platform = opts.platform ?? process.platform;
  const findings: RepairFinding[] = [];
  const lane = path.join(spaceRoot, 'claude', 'transcripts');
  // basename(homeDir) explicitly: the $HOME bucket is real data and must never be retired.
  const knownBasenames = new Set([...knownFolders.map(p => path.basename(p)), path.basename(homeDir)]);

  // Repair set, built by session.
  const repairSet = new Map<string, string>(); // sessionId -> project folder P
  // (a) transcripts in a known folder's dir, ONLY if their first cwd IS that folder: a synced
  // foreign-cwd transcript would get its record's originalPath overwritten with this device's.
  // Reads run 8 at a time but are applied in order: later set() wins, (a) before (b).
  const readCwd = opts.firstCwdOf ?? ((f: string) => firstCwd(f, platform));
  const firstCwds = (files: string[]) => mapInOrder(files, 8, readCwd);
  for (const P of knownFolders) {
    const correctDir = path.join(projectsDir, ccProjectSlug(P));
    const files = topLevelJsonl(correctDir);
    const cwds = await firstCwds(files);
    files.forEach((f, i) => {
      const cwd = cwds[i];
      if (!cwd || isForeignCwd(cwd, platform) || !sameDir(cwd, P)) return;
      repairSet.set(path.basename(f, '.jsonl'), P);
    });
  }
  // (b) space transcripts filed under the wrong bucket (covers space-only sessions).
  let buckets: string[] = [];
  try { buckets = fs.readdirSync(lane); } catch { /* no space yet */ }
  for (const bucket of buckets) {
    const files = topLevelJsonl(path.join(lane, bucket));
    const cwds = await firstCwds(files);
    files.forEach((f, i) => {
      const cwd = cwds[i];
      if (!cwd || isForeignCwd(cwd, platform)) return;
      const P = knownFolders.find(p => sameDir(p, cwd));
      if (P && path.basename(P) !== bucket) repairSet.set(path.basename(f, '.jsonl'), P);
    });
  }

  // One listing per bucket, not an existence check per session × bucket. It stays correct as files
  // move (each session is visited once). A dangling symlink is not a copy.
  const bucketNames = new Map<string, Set<string>>();
  await Promise.all(buckets.map(async (b) => {
    const names = new Set<string>();
    try {
      for (const e of await fs.promises.readdir(path.join(lane, b), { withFileTypes: true })) {
        if (!e.isSymbolicLink()) { names.add(e.name); continue; }
        if (await fs.promises.access(path.join(lane, b, e.name)).then(() => true, () => false)) names.add(e.name);
      }
    } catch { /* unreadable bucket — no copies there, as existsSync would say */ }
    bucketNames.set(b, names);
  }));

  const emptiedBuckets = new Set<string>();
  for (const [sessionId, P] of repairSet) {
    const bucketName = path.basename(P);
    const target = path.join(lane, bucketName, `${sessionId}.jsonl`);
    const rec = await store.get('claude', sessionId);
    const recordOk = rec && rec.projectName === bucketName && rec.originalPath === P;
    // Space copies across ALL buckets.
    const copies = buckets
      .filter(b => bucketNames.get(b)?.has(`${sessionId}.jsonl`))
      .map(b => path.join(lane, b, `${sessionId}.jsonl`));
    // Skip when converged (record right, no copy elsewhere) BEFORE any live check, or a healthy
    // session is re-found forever and can be falsely deferred.
    const copiesElsewhere = copies.filter(c => !sameDir(path.dirname(c), path.dirname(target)));
    if (recordOk && copiesElsewhere.length === 0) continue; // converged — zero findings

    let moved = false; // did an actual file rename happen for this session?
    if (copies.length > 0) {
      if (copies.some(c => isLive(c, liveMs, now))) {
        findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: copies });
        continue;
      }
      // Candidate keeper: most uuids.
      const sized = copies.map(c => ({ c, u: uuidSet(c) }))
        .sort((a, b) => b.u.size - a.u.size);
      const keeper = sized[0];

      // Fork gate (CRITICAL): the count only picks a candidate. Any copy not identical to or a subset
      // of the keeper holds content it lacks, so quarantining it would discard that content.
      const forkPairs = sized.slice(1).filter(other => {
        const verdict = classifyPair(other.c, keeper.c);
        return verdict !== 'identical' && verdict !== 'wrong-is-subset';
      });
      if (forkPairs.length > 0) {
        // A fork is NEVER automated: snapshot once, surface, move nothing.
        if (opts.heldForks?.has(sessionId)) {
          q.log(`SKIP-SNAPSHOT space fork ${sessionId}: snapshots already held from a prior run`);
        } else {
          for (const { c } of sized) q.snapshot(c, `6.2 FORK ${sessionId} (space copy)`);
        }
        q.log(`ATTENTION space fork ${sessionId}: ${copies.join(', ')} — not a clean containment chain; all copies left on disk, user decision required`);
        findings.push({ sessionId, homeFolder: P, kind: 'fork-surfaced', paths: copies });
        continue;
      }

      for (const other of sized.slice(1)) {
        if (q.move(other.c, `6.2 ${sessionId}: non-keeper space copy`)) {
          const b = path.basename(path.dirname(other.c));
          if (topLevelJsonl(path.join(lane, b)).length === 0) emptiedBuckets.add(b);
        }
      }
      if (!sameDir(keeper.c, target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // Fail closed: on failure the keeper stays put and no record is repaired.
        try {
          fs.renameSync(keeper.c, target);
        } catch (e) {
          q.log(`ERROR ${sessionId}: move-bucket rename failed — space copy still at ${keeper.c}: ${String(e)}`);
          findings.push({ sessionId, homeFolder: P, kind: 'rename-failed', paths: [keeper.c] });
          continue;
        }
        q.log(`MOVE-BUCKET ${keeper.c} -> ${target}`);
        moved = true;
        const b = path.basename(path.dirname(keeper.c));
        if (topLevelJsonl(path.join(lane, b)).length === 0) emptiedBuckets.add(b);
      }
    }
    // Record repair stops the fork recurring. Every change is logged.
    const targetTranscriptRef = `claude/transcripts/${bucketName}/${sessionId}.jsonl`;
    // Only when a field changes; a no-op upsert would be noise.
    const recordChanged = !rec || rec.projectName !== bucketName || rec.originalPath !== P
      || rec.transcriptRef !== targetTranscriptRef;
    if (recordChanged) {
      // The upsert can time out on the lock; fail this session only, not the run.
      try {
        await store.upsert({
          id: sessionId, provider: 'claude',
          projectName: bucketName, originalPath: P,
          transcriptRef: targetTranscriptRef,
        });
      } catch (e) {
        q.log(`ERROR RECORD-REPAIR ${sessionId}: upsert failed: ${String(e)}`);
        // The rename (if any) succeeded; only the record write failed.
        findings.push({ sessionId, homeFolder: P, kind: 'record-repair-failed', paths: moved ? [target] : [] });
        continue;
      }
      q.log(`RECORD-REPAIR ${sessionId}: projectName '${rec?.projectName ?? ''}' -> '${bucketName}', originalPath '${rec?.originalPath ?? ''}' -> '${P}', transcriptRef '${rec?.transcriptRef ?? ''}' -> '${targetTranscriptRef}'`);
    }
    // 'moved' only if a file moved; nothing to report if neither changed.
    if (moved || recordChanged) {
      findings.push({ sessionId, homeFolder: P, kind: moved ? 'moved' : 'record-repaired', paths: [target] });
    }
  }

  // Retire only emptied truncation buckets, never $HOME's or a known folder's.
  for (const b of emptiedBuckets) {
    if (knownBasenames.has(b)) continue;
    const dir = path.join(lane, b);
    try {
      if (fs.readdirSync(dir).length === 0) q.move(dir, `6.2 emptied truncation bucket`);
    } catch { /* already gone */ }
  }
  return findings;
}

/** Retire the nativeStoreSlug project dirs the old bug left beside the ccProjectSlug ones, with the
 *  same per-pair rules as repairHomeForks. */
export function repairOrphanDirs(opts: RepairOpts): RepairFinding[] {
  const { projectsDir, knownFolders, quarantine: q } = opts;
  const liveMs = opts.liveMs ?? LIVE_MTIME_MS;
  const now = opts.now ?? Date.now;
  const findings: RepairFinding[] = [];
  for (const P of knownFolders) {
    const orphanSlug = nativeStoreSlug(P);
    const ccSlug = ccProjectSlug(P);
    if (orphanSlug === ccSlug) continue;
    const orphanDir = path.join(projectsDir, orphanSlug);
    const correctDir = path.join(projectsDir, ccSlug);
    if (!fs.existsSync(orphanDir) || !fs.existsSync(correctDir)) continue;
    for (const file of topLevelJsonl(orphanDir)) {
      const sessionId = path.basename(file, '.jsonl');
      if (isLive(file, liveMs, now)) { findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file] }); continue; }
      const correct = path.join(correctDir, path.basename(file));
      if (!fs.existsSync(correct)) {
        // Fail closed: `file` stays put on failure.
        try {
          fs.renameSync(file, correct);                      // exists only in the orphan: preserve it
        } catch (e) {
          q.log(`ERROR ${sessionId}: move-to-correct rename failed — orphan copy still at ${file}: ${String(e)}`);
          findings.push({ sessionId, homeFolder: P, kind: 'rename-failed', paths: [file] });
          continue;
        }
        q.log(`MOVE-TO-CORRECT ${file} -> ${correct} (orphan-only)`);
        findings.push({ sessionId, homeFolder: P, kind: 'moved', paths: [correct] });
        continue;
      }
      switch (classifyPair(file, correct)) {
        case 'identical': case 'wrong-is-subset':
          if (q.move(file, `6.3 ${sessionId}: orphan copy ⊆ correct`)) findings.push({ sessionId, homeFolder: P, kind: 'quarantined', paths: [file] });
          break;
        case 'wrong-is-superset':
          // Never move a live `correct` (see repairHomeForks).
          if (isLive(correct, liveMs, now)) {
            findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
            break;
          }
          if (q.move(correct, `6.3 ${sessionId}: correct superseded by orphan copy`)) {
            try {
              fs.renameSync(file, correct);
              q.log(`MOVE-TO-CORRECT ${file} -> ${correct} (superset)`);
              findings.push({ sessionId, homeFolder: P, kind: 'replaced-with-superset', paths: [correct] });
            } catch (e) {
              const quarantinedAt = path.join(q.dir, path.relative(q.homeRoot, correct));
              q.log(`ERROR ${sessionId}: promotion rename failed after quarantine — superseded copy at ${quarantinedAt}, orphan copy still at ${file}: ${String(e)}`);
              findings.push({ sessionId, homeFolder: P, kind: 'rename-failed', paths: [file, quarantinedAt] });
            }
          }
          break;
        case 'fork':
          // Snapshotting a live file can capture a torn write.
          if (isLive(correct, liveMs, now)) {
            findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
            break;
          }
          // Snapshot once per held fork.
          if (opts.heldForks?.has(sessionId)) {
            q.log(`SKIP-SNAPSHOT fork ${sessionId}: snapshots already held from a prior run`);
          } else {
            q.snapshot(file, `6.3 FORK ${sessionId} (orphan)`); q.snapshot(correct, `6.3 FORK ${sessionId} (correct)`);
          }
          q.log(`ATTENTION fork ${sessionId}: ${file} vs ${correct}`);
          findings.push({ sessionId, homeFolder: P, kind: 'fork-surfaced', paths: [file, correct] });
          break;
      }
    }
    try {
      if (fs.readdirSync(orphanDir).length === 0) q.move(orphanDir, '6.3 emptied orphan dir');
    } catch { /* gone */ }
  }
  return findings;
}

const MAX_DEFERRALS = 3;

/** The startup entry point, safe every launch. Stage order is strict: record/space repair needs
 *  $HOME copies settled, and orphan retirement runs last because a space copy may have come from an
 *  orphan file. Live sessions are deferred at most MAX_DEFERRALS runs, then warned. A fork gets a
 *  store note only if the note is empty. The CALLER pauses and resumes the sweeps (main.ts). */
export async function runSlugRepair(overrides?: Partial<RepairOpts> & {
  store?: import('./conversation-store').ConversationStore | null;
  spaceRoot?: string;
  stateFile?: string;
  // Test seam: vi.spyOn cannot intercept these same-module calls.
  stages?: {
    repairHomeForks?: typeof repairHomeForks;
    repairRecordsAndSpace?: typeof repairRecordsAndSpace;
    repairOrphanDirs?: typeof repairOrphanDirs;
  };
}): Promise<void> {
  const homeDir = overrides?.homeDir ?? os.homedir();
  const store = overrides?.store !== undefined ? overrides.store : getConversationStore();
  if (!store) return;                                        // next launch retries
  const spaceRoot = overrides?.spaceRoot ?? store.root();
  const projectsDir = overrides?.projectsDir ?? path.join(homeDir, '.claude', 'projects');
  let knownFolders = overrides?.knownFolders;
  if (!knownFolders) {
    // Must match runReconcile's knownFolders: managed projects too, or their data is skipped.
    knownFolders = [];
    try { knownFolders.push(...(getManagedRoots()?.listProjects() ?? []).map(p => p.path)); }
    catch { /* managed roots unreadable — saved folders still cover most cases */ }
    try { knownFolders.push(...readFolders().map(f => f.path)); }
    catch { /* saved folders unreadable — managed projects still cover most cases */ }
  }
  if (knownFolders.length === 0) return;
  const quarantine = overrides?.quarantine ?? new Quarantine(homeDir);
  // One snapshot of the state file for deferrals and held forks.
  const stateFile = overrides?.stateFile ?? defaultStateFile(homeDir);
  const state = readState(stateFile);
  const heldForks = new Set(state.surfacedForks.map(f => f.id));
  // First cwd is cached per file by size+mtime: thousands of re-reads per launch compete with the
  // Resume list. "No cwd" is cached; an unreadable file is not.
  const cwdCache = createScanCache<{ cwd: string | null }>(path.join(homeDir, '.youcoded', 'cache', `first-cwd-${process.platform}.json`), 1);
  const scannedCwdFiles = new Set<string>();
  const cwdReads = { remembered: 0, read: 0 };
  const firstCwdOf = async (file: string): Promise<string | null> => {
    scannedCwdFiles.add(file);
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st) return firstCwd(file);
    const key = { size: st.size, mtimeMs: st.mtimeMs };
    const hit = await cwdCache.get(file, key);
    if (hit) { cwdReads.remembered++; return hit.cwd; }
    cwdReads.read++;
    try {
      const cwd = await scanFirstCwd(file);
      cwdCache.set(file, key, { cwd });
      return cwd;
    } catch { return null; }
  };
  const opts: RepairOpts = { projectsDir, homeDir, knownFolders, quarantine, heldForks,
    liveMs: overrides?.liveMs, now: overrides?.now,
    // A pinned platform uses the plain read (the cache file is per real platform).
    firstCwdOf: overrides?.platform ? undefined : firstCwdOf };

  const stageFns = {
    repairHomeForks: overrides?.stages?.repairHomeForks ?? repairHomeForks,
    repairRecordsAndSpace: overrides?.stages?.repairRecordsAndSpace ?? repairRecordsAndSpace,
    repairOrphanDirs: overrides?.stages?.repairOrphanDirs ?? repairOrphanDirs,
  };

  // ORDER IS LOAD-BEARING: space repair before orphan retirement. Each stage has its own try/catch so
  // a throw cannot discard earlier findings and holds before they are written.
  const all: RepairFinding[] = [];
  try {
    perfMark('bg:slug-repair:6.1:start');
    all.push(...await stageFns.repairHomeForks(opts));
  } catch (e) {
    log('ERROR', 'SlugRepair', 'stage failed', { stage: '6.1 repairHomeForks', error: String(e) });
    quarantine.log(`ERROR stage 6.1 repairHomeForks failed: ${String(e)}`);
  }
  try {
    perfMark('bg:slug-repair:6.2:start');
    all.push(...await stageFns.repairRecordsAndSpace({ ...opts, store, spaceRoot }));
  } catch (e) {
    log('ERROR', 'SlugRepair', 'stage failed', { stage: '6.2 repairRecordsAndSpace', error: String(e) });
    quarantine.log(`ERROR stage 6.2 repairRecordsAndSpace failed: ${String(e)}`);
  }
  // A session stage three promotes gets its record repaired next launch: expected.
  try {
    // Flush now: the next launch is the reader.
  cwdCache.prune(scannedCwdFiles);
  await cwdCache.flush();
  perfMark('bg:slug-repair:6.3:start', cwdReads);
    all.push(...stageFns.repairOrphanDirs(opts));
  } catch (e) {
    log('ERROR', 'SlugRepair', 'stage failed', { stage: '6.3 repairOrphanDirs', error: String(e) });
    quarantine.log(`ERROR stage 6.3 repairOrphanDirs failed: ${String(e)}`);
  }

  // Deferral counts runs, not findings: one session can be deferred by two stages in a run.
  perfMark('bg:slug-repair:finalize:start');
  const deferredThisRun = new Set(all.filter(f => f.kind === 'deferred-live').map(f => f.sessionId));
  const forkSurfacedThisRun = new Set(all.filter(f => f.kind === 'fork-surfaced').map(f => f.sessionId));
  // id -> paths, seeded from the previous state so untouched ids keep theirs.
  const surfacedMap = new Map(state.surfacedForks.map(f => [f.id, f.paths]));
  for (const f of all) {
    if (f.kind !== 'deferred-live') delete state.deferred[f.sessionId];
    // Refresh paths on every re-surface; a move may have changed them.
    if (f.kind === 'fork-surfaced') surfacedMap.set(f.sessionId, f.paths);
  }
  // A hold releases ONLY on positive evidence, never on silence (a folder missing from knownFolders
  // would otherwise release it and the sweep overwrites the smaller copy). Only previously held ids.
  for (const id of heldForks) {
    if (forkSurfacedThisRun.has(id) || deferredThisRun.has(id)) continue; // still a fork, or paused — stays held
    // (a) this run reclassified the pair.
    const reclassified = all.some(f => f.sessionId === id && f.kind !== 'fork-surfaced' && f.kind !== 'deferred-live');
    // (b) the user removed one of the copies.
    const recordedPaths = surfacedMap.get(id) ?? [];
    const copyMissing = recordedPaths.some(p => !fs.existsSync(p));
    if (reclassified || copyMissing) surfacedMap.delete(id);
  }
  state.surfacedForks = [...surfacedMap].map(([id, paths]) => ({ id, paths }));
  for (const sessionId of deferredThisRun) {
    const n = (state.deferred[sessionId] ?? 0) + 1;
    state.deferred[sessionId] = n;
    if (n >= MAX_DEFERRALS) {
      log('WARN', 'SlugRepair', 'session still live after repeated deferrals — needs manual quiescence', { sessionId, deferrals: n });
      quarantine.log(`ATTENTION deferred ${sessionId} ${n}x — repair it manually while the app is closed`);
    }
  }
  // WHY write before the store calls: they can throw, and an unrecorded hold lets the resumed sweeps
  // overwrite a fork.
  try { writeState(state, stateFile); }
  catch (e) { log('WARN', 'SlugRepair', 'state write failed', { error: String(e) }); }
  // Best-effort note; a failure must not cost the state above.
  for (const f of all) {
    if (f.kind !== 'fork-surfaced') continue;
    log('WARN', 'SlugRepair', 'true fork left on disk — user decision required', { sessionId: f.sessionId, paths: f.paths });
    try {
      const rec = await store.get('claude', f.sessionId);
      if (rec && !rec.note) {
        await store.setNote('claude', f.sessionId,
          `Repair notice: this conversation has two diverged copies on disk (see ~/.youcoded/repair-quarantine). Both were preserved.`);
      }
    } catch (e) {
      log('WARN', 'SlugRepair', 'fork note not written', { sessionId: f.sessionId, error: String(e) });
    }
  }
  try { writeState(state, stateFile); }
  catch (e) { log('WARN', 'SlugRepair', 'state write failed', { error: String(e) }); }
  if (all.length) log('INFO', 'SlugRepair', 'repair pass complete', { findings: all.map(f => ({ id: f.sessionId, kind: f.kind })) });
}
