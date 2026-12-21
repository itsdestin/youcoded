// Launch repair: a Claude Code chat can end up with a second copy in the home folder's project
// directory (a resume whose folder was missing runs in $HOME). Ground rules: NEVER unlink (quarantine
// instead), NEVER union two transcripts, and a true fork is never resolved automatically.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ccProjectSlug } from '../slug-encoding';
import { firstCwd, isForeignCwd } from '../transcript-cwd';
import { readFolders } from '../saved-folders';
import { getManagedRoots } from '../sync-spaces/service';
import { getConversationStore } from './service';
import { log } from '../logger';
import { classifyPair, defaultStateFile, holdDivergedChat, readState, writeState } from './slug-repair-state';

/** Quarantine, not deletion. Lives under ~/.youcoded/ — NEVER inside
 *  ~/.claude/projects/: four subsystems readdir that tree and would adopt a
 *  quarantine folder as a project. */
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
  /** MOVE out of the live tree (reversible). Returns false (and only logs) if
   *  the rename fails (e.g. EXDEV) — never falls back to copy+delete for
   *  anything that might hold real content. */
  move(absPath: string, why: string): boolean {
    try {
      const dest = this.destFor(absPath);
      fs.renameSync(absPath, dest);
      this.log(`MOVE ${absPath} (${why})`);
      return true;
    } catch (e) {
      this.log(`SKIP-MOVE ${absPath} (${why}) — rename failed: ${String(e)}`);
      return false;
    }
  }
  /** COPY a snapshot, for a fork, where the live tree stays untouched. */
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
  platform?: NodeJS.Platform;   // test seam for the foreign-cwd check
  heldForks?: Set<string>;      // already held, so not snapshotted again
}
export interface RepairFinding {
  sessionId: string;
  homeFolder: string;           // the folder the transcript says it ran in
  kind: 'moved' | 'quarantined' | 'replaced-with-superset' | 'fork-surfaced' | 'deferred-live' | 'rename-failed';
  paths: string[];
}

export const LIVE_MTIME_MS = 10 * 60 * 1000; // "live" = appended within 10 min

function topLevelJsonl(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      // DIRECT CHILDREN ONLY — subagent transcripts live in <sessionId>/subagents/ below.
      .filter(e => e.isFile() && e.name.endsWith('.jsonl'))
      .map(e => path.join(dir, e.name));
  } catch { return []; }
}

function isLive(file: string, liveMs: number, now: () => number): boolean {
  try { return now() - fs.statSync(file).mtimeMs < liveMs; } catch { return true; } // unstat-able → treat as live (safe)
}

// WHY not realpath: a symlinked saved folder then simply does not match, so nothing is moved.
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
    // WHY safe to yield here: main.ts keeps the reconcile and materialize sweeps paused around
    // the repair, so nothing of ours touches these files between the check above and the rename.
    const cwd = await firstCwd(file, platform); // where the chat STARTED, not where it last ran
    if (!cwd || isForeignCwd(cwd, platform)) continue;
    const P = knownFolders.find(p => sameDir(p, cwd));
    if (!P || sameDir(P, homeDir)) continue;

    const correctDir = path.join(projectsDir, ccProjectSlug(P));
    const correct = path.join(correctDir, path.basename(file));
    if (!fs.existsSync(correct)) {
      // Fail closed: `file` stays until the rename succeeds, and one failure never drops other findings.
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
    switch (await classifyPair(file, correct)) {
      case 'identical':
      case 'wrong-is-subset':
        if (q.move(file, `${sessionId}: $HOME copy ⊆ correct copy`)) {
          findings.push({ sessionId, homeFolder: P, kind: 'quarantined', paths: [file] });
        }
        break;
      case 'wrong-is-superset': {
        // WHY defer while live: replacing a file Claude Code has open would lose the turns it appends.
        if (isLive(correct, liveMs, now)) {
          findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
          break;
        }
        if (q.move(correct, `${sessionId}: correct copy superseded`)) {
          // If this rename fails nothing is lost: one copy is in quarantine, one still in $HOME.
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
        // Deferred while live: a snapshot could catch a half-written line.
        if (isLive(correct, liveMs, now)) {
          findings.push({ sessionId, homeFolder: P, kind: 'deferred-live', paths: [file, correct] });
          break;
        }
        // Never automated: snapshot both (once, while not yet held) and change nothing.
        if (opts.heldForks?.has(sessionId)) {
          q.log(`SKIP-SNAPSHOT fork ${sessionId}: snapshots already held from a prior run`);
        } else {
          q.snapshot(file, `FORK ${sessionId} ($HOME copy)`);
          q.snapshot(correct, `FORK ${sessionId} (project copy)`);
        }
        q.log(`ATTENTION fork ${sessionId}: ${file} vs ${correct} — both left on disk; user decision required`);
        findings.push({ sessionId, homeFolder: P, kind: 'fork-surfaced', paths: [file, correct] });
        break;
    }
  }
  return findings;
}

/** The launch entry point; safe to call every time. Does NOT pause the sweeps: the caller owns that
 *  (main.ts and headless-boot.ts), so they cannot re-create a copy this pass is quarantining. */
export async function runSlugRepair(overrides?: Partial<RepairOpts> & {
  store?: import('./conversation-store').ConversationStore | null;
  stateFile?: string;
}): Promise<void> {
  const homeDir = overrides?.homeDir ?? os.homedir();
  const store = overrides?.store !== undefined ? overrides.store : getConversationStore();
  if (!store) return;                                        // store not up — next launch retries
  const projectsDir = overrides?.projectsDir ?? path.join(homeDir, '.claude', 'projects');
  let knownFolders = overrides?.knownFolders;
  if (!knownFolders) {
    // Must match runReconcile's list (service.ts): managed projects, then saved folders, each
    // guarded so one failing source does not blank the other.
    knownFolders = [];
    try { knownFolders.push(...(getManagedRoots()?.listProjects() ?? []).map(p => p.path)); }
    catch { /* managed roots unreadable — saved folders still cover most cases */ }
    try { knownFolders.push(...readFolders().map(f => f.path)); }
    catch { /* saved folders unreadable — managed projects still cover most cases */ }
  }
  if (knownFolders.length === 0) return;
  const quarantine = overrides?.quarantine ?? new Quarantine(homeDir);
  const stateFile = overrides?.stateFile ?? defaultStateFile(homeDir);
  const heldForks = new Set(readState(stateFile).surfacedForks.map(f => f.id));
  const findings = await repairHomeForks({
    projectsDir, homeDir, knownFolders, quarantine, heldForks,
    liveMs: overrides?.liveMs, now: overrides?.now, platform: overrides?.platform,
  });

  for (const f of findings) {
    if (f.kind === 'fork-surfaced') await holdDivergedChat(store, f.sessionId, f.paths, stateFile);
  }
  // WHY here and not left to the scan: the download sweep resumes alongside the scan, and a record still
  // naming $HOME would make it rewrite the copy just removed. The scan fixes the project name.
  for (const f of findings) {
    if (!['moved', 'quarantined', 'replaced-with-superset'].includes(f.kind)) continue;
    try {
      const rec = await store.get('claude', f.sessionId);
      if (rec?.originalPath && sameDir(rec.originalPath, homeDir)) {
        await store.upsert({ id: f.sessionId, provider: 'claude', originalPath: f.homeFolder });
      }
    } catch (e) { log('WARN', 'SlugRepair', 'record location not updated', { sessionId: f.sessionId, error: String(e) }); }
  }
  // A held chat that this pass could settle is no longer a fork.
  const settled = new Set(findings.filter(f => f.kind !== 'fork-surfaced' && f.kind !== 'deferred-live').map(f => f.sessionId));
  if ([...settled].some(id => heldForks.has(id))) {
    const state = readState(stateFile);
    state.surfacedForks = state.surfacedForks.filter(f => !settled.has(f.id));
    try { writeState(state, stateFile); }
    catch (e) { log('WARN', 'SlugRepair', 'state write failed', { error: String(e) }); }
  }
  if (findings.length) log('INFO', 'SlugRepair', 'repair pass complete', { findings: findings.map(f => ({ id: f.sessionId, kind: f.kind })) });
}
