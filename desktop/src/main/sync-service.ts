/**
 * Dated daily snapshot backups (Drive/iCloud, write-only: there is no restore) and the sync health check.
 * Cross-device sync itself is the sync-spaces engine, not this.
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { acquireOwnedLock, type LockHandle } from './owned-lock';
import { atomicWrite } from './atomic-write';
import { readBackupConfig, updateBackupConfig } from './backup-config';
import { promisify } from 'util';
import {
  type BackendInstance,
  type SyncWarning,
  addOrReplaceWarning,
  clearWarningsByBackend,
  CONFIG_HEALTH_CODES,
  clearWarningsByCode,
  configHealthWarnings,
  readBackendInstances,
  readWarnings,
  wasDismissedThisRun,
  writeWarnings,
} from './sync-state';
import { classifyPushError, extractStderr, truncateStderr } from './sync-error-classifier';
import { isRunningOnPhone } from './backup-platform';
// Dated snapshots share the once-per-UTC-day gate with the spaces daily backup.
import { datedFolderName, isBackupDue } from './sync-spaces/daily-backup';
import { snapshotsToDelete, shouldStampDailyMarker } from './snapshot-retention';
import { checkInternet } from './network-check';
import { isAutomationSlug } from './slug-encoding';

const execFileAsync = promisify(execFile);

// --- Types ---

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface PushResult {
  success: boolean;
  errors: number;
  backends: string[];  // IDs of backends that were pushed to
}

// Computed once per push() cycle and shared by Drive and iCloud: same dated folder, one daily stamp.
interface SnapshotGate {
  due: boolean;   // is a new snapshot due today? (marker != today)
  dated: string;  // YYYY-MM-DD folder name for today's snapshot
  now: Date;      // the instant push() computed the gate (used for age-based pruning)
}

// --- Constants ---

const PUSH_DEBOUNCE_MIN = 15;
// A backup lock whose owner cannot be verified is taken over after 2 hours.
const STALE_LOCK_TAKEOVER_MS = 2 * 60 * 60 * 1000;
// This long with every backup skipped for a held lock shows the red warning.
const BACKUP_SKIPPED_WARN_MS = 24 * 60 * 60 * 1000;
const BACKUP_SKIPPED_CODE = 'BACKUP_SKIPPED';
// A named upload skipped for a busy lock is retried, up to QUEUED_UPLOAD_MAX_TRIES times (about 10 minutes).
const QUEUED_RETRY_MS = 30 * 1000;
const QUEUED_UPLOAD_MAX_TRIES = 20;
// A failed backup cycle counts as recent for this long (hourly poll plus slack); see the stale rule in runHealthCheck.
const FAILED_CYCLE_RECENT_MS = 90 * 60 * 1000;
// Generous: a conversation folder can be hundreds of MB, and a killed rclone leaves empty stderr.
const RCLONE_TIMEOUT = 10 * 60 * 1000;
// Hourly heartbeat calling push() without force: the debounce and daily stamp keep it to one snapshot a day.
const SNAPSHOT_POLL_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
// Health warnings must not outlive their cause. A tick runs only while someone is looking and sync is configured.
// After a failed probe the next comes in 60 s, so OFFLINE (two strikes) appears within about a minute.
const HEALTH_POLL_INTERVAL_MS = 5 * 60 * 1000;
const HEALTH_RETRY_INTERVAL_MS = 60 * 1000;

/** Whether two warning lists say the same thing. createdEpoch is ignored: it is fresh every run, and skipping the write keeps the first-seen time. */
function sameWarnings(a: SyncWarning[], b: SyncWarning[]): boolean {
  if (a.length !== b.length) return false;
  const key = (w: SyncWarning) => JSON.stringify([
    w.code, w.level, w.backendId ?? null, w.title, w.body,
    w.fixAction ?? null, w.dismissible, w.stderr ?? null,
  ]);
  return a.every((w, i) => key(w) === key(b[i]));
}

// --- SyncService ---

export class SyncService extends EventEmitter {
  private claudeDir: string;
  private configPath: string;
  private localConfigPath: string;
  // Last backup that finished with 0 errors. Feeds "Last backed up", so only a real success writes it.
  private syncMarkerPath: string;
  // Last cycle ATTEMPTED, whatever came of it: the 15-minute debounce reads this one.
  private attemptMarkerPath: string;
  // Per backup: when its last failed cycle finished (this app run only). See the stale rule in runHealthCheck.
  private lastFailedAt = new Map<string, number>();
  // Named pushes (first upload, "Upload now") skipped for a held lock.
  private queuedUploads = new Set<string>();
  private queueTries = new Map<string, number>(); // backend id -> times it was skipped and queued
  private queueTimer: NodeJS.Timeout | null = null;
  // Once-per-UTC-day stamp for the snapshot copy, separate from the debounce.
  private snapshotMarkerPath: string;
  private lockDir: string;
  private lock: LockHandle | null = null;
  private skippedSincePath: string;
  private backupLogPath: string;
  private syncSpacesStatePath: string;
  private conversationIndexPath: string;
  private pushing = false;
  // Backups being copied right now: the lock directory only says that some push is running.
  private copyingIds = new Set<string>();
  copyingBackendIds(): string[] { return [...this.copyingIds]; }
  // Daily-snapshot poll.
  private snapshotTimer: NodeJS.Timeout | null = null;
  // Self-rescheduling: the delay depends on the last probe.
  private healthTimer: NodeJS.Timeout | null = null;
  private healthChecksActive = false;
  private wasSyncConfigured = false; // as of the last check that ran — see scheduleHealthCheck
  // The OFFLINE warning needs two consecutive failed probes.
  private failedInternetProbes = 0;
  // "Is anyone looking?" Defaults to yes for an unwired service.
  private healthCheckGate: () => boolean = () => true;

  /** Main passes "a window is visible or a phone is connected". The launch check ignores it. */
  setHealthCheckGate(gate: () => boolean): void {
    this.healthCheckGate = gate;
  }

  /** 60 s while the last probe failed, else 5 min. */
  private nextHealthDelay(): number {
    return this.failedInternetProbes > 0 ? HEALTH_RETRY_INTERVAL_MS : HEALTH_POLL_INTERVAL_MS;
  }

  private scheduleHealthCheck(delayMs: number): void {
    this.healthTimer = setTimeout(async () => {
      this.healthTimer = null;
      let delay = HEALTH_POLL_INTERVAL_MS; // a skipped tick is not a strike
      // One more check after sync is switched off, so a warning showing then can still clear. The transition is
      // remembered until a check actually runs.
      const configured = await this.isSyncConfigured();
      if (this.healthCheckGate() && (configured || this.wasSyncConfigured)) {
        try { await this.runHealthCheck({ probeBackends: false }); }
        catch (e) { this.logBackup('ERROR', `Periodic health check failed: ${e}`, 'sync.health'); }
        this.wasSyncConfigured = configured;
        delay = this.nextHealthDelay();
      }
      if (this.healthChecksActive) this.scheduleHealthCheck(delay);
    }, delayMs);
  }

  /** Any sync configured. Re-read on every tick, so a mid-session setup is noticed. */
  private async isSyncConfigured(): Promise<boolean> {
    return this.isPrimarySyncEnabled() || (await this.getSyncEnabledBackends()).length > 0;
  }

  // `home` is for tests only: they must never touch the real ~/.claude.
  constructor(home: string = os.homedir()) {
    super();
    this.claudeDir = path.join(home, '.claude');
    this.configPath = path.join(this.claudeDir, 'toolkit-state', 'config.json');
    this.localConfigPath = path.join(this.claudeDir, 'toolkit-state', 'config.local.json');
    this.syncMarkerPath = path.join(this.claudeDir, 'toolkit-state', '.sync-marker');
    this.attemptMarkerPath = path.join(this.claudeDir, 'toolkit-state', '.sync-attempt');
    this.snapshotMarkerPath = path.join(this.claudeDir, 'toolkit-state', '.snapshot-marker');
    this.lockDir = path.join(this.claudeDir, 'toolkit-state', '.sync-lock');
    this.skippedSincePath = path.join(this.claudeDir, 'toolkit-state', '.sync-skipped-since');
    this.backupLogPath = path.join(this.claudeDir, 'backup.log');
    // Owned by SpaceManager (sync-spaces/space-manager.ts) — read-only here.
    // Pinned to SpaceManager's default path by backup-health-check.test.ts (primary-vs-additional section).
    this.syncSpacesStatePath = path.join(this.claudeDir, 'toolkit-state', 'sync-spaces.json');
    this.conversationIndexPath = path.join(this.claudeDir, 'conversation-index.json');
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  /** Launch health check, then the health re-check timer and the daily-snapshot poll. */
  async start(): Promise<void> {
    this.logBackup('INFO', 'SyncService started', 'sync.lifecycle');

    // The only run that probes for a legacy backend (rclone, can take ~35s). Never crash startup on it.
    try {
      await this.runHealthCheck();
    } catch (e) {
      this.logBackup('ERROR', `Startup health check failed: ${e}`, 'sync.health');
    }

    // Re-check so a fixed condition (WiFi back) clears its own warning.
    this.healthChecksActive = true;
    this.wasSyncConfigured = await this.isSyncConfigured();
    this.scheduleHealthCheck(this.nextHealthDelay());

    // Without force: at most one dated snapshot per UTC day.
    this.push().catch(e => {
      this.logBackup('ERROR', `Launch snapshot push failed: ${e}`, 'sync.push');
    });
    this.snapshotTimer = setInterval(() => {
      this.push().catch(e => {
        this.logBackup('ERROR', `Daily-snapshot push failed: ${e}`, 'sync.push');
      });
    }, SNAPSHOT_POLL_INTERVAL_MS);
  }

  /** Stop the sync service: clear the daily-snapshot poll and release locks. */
  stop(): void {
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    this.queuedUploads.clear();
    this.queueTries.clear();
    this.healthChecksActive = false; // an in-flight check must not reschedule
    if (this.healthTimer) {
      clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }

    // Sync release: the app is exiting.
    this.releaseLockSync();

    this.logBackup('INFO', 'SyncService stopped', 'sync.lifecycle');
  }

  // =========================================================================
  // Config Reading
  // =========================================================================

  /** Read a config key, checking local config first (machine-specific), then portable. */
  private async configGet(key: string, defaultValue = ''): Promise<string> {
    // Local config wins (machine-specific, never synced). The portable file is read through backup-config.ts, which repairs it.
    try {
      const local = JSON.parse(await fs.promises.readFile(this.localConfigPath, 'utf8'));
      if (local[key] !== undefined && local[key] !== null) return String(local[key]);
    } catch {}
    const main = await readBackupConfig(this.configPath);
    if (main.ok && main.config[key] !== undefined && main.config[key] !== null) return String(main.config[key]);
    return defaultValue;
  }

  /**
   * All backend instances. One reader (sync-state, over backup-config.ts): a damaged file is repaired or reads as
   * "no backups" and is left alone.
   */
  private getBackendInstances(): Promise<BackendInstance[]> {
    return readBackendInstances(this.configPath);
  }

  /** Get only backends with syncEnabled=true (for the automatic push loop). */
  private async getSyncEnabledBackends(): Promise<BackendInstance[]> {
    return (await this.getBackendInstances()).filter(b => b.syncEnabled);
  }

  /** Find a single backend by id (for manual push/pull). */
  public async getBackendById(id: string): Promise<BackendInstance | null> {
    return (await this.getBackendInstances()).find(b => b.id === id) || null;
  }

  /** When this backup was added (epoch seconds). A backup from before this was recorded gets the time of the first check that saw it. */
  private async backendAddedEpoch(backendId: string): Promise<number> {
    const file = path.join(this.claudeDir, 'toolkit-state', `.sync-added-${backendId}`);
    const known = parseInt((await fs.promises.readFile(file, 'utf8').catch(() => '')).trim(), 10);
    if (!isNaN(known)) return known;
    const nowSec = Math.floor(Date.now() / 1000);
    await atomicWrite(file, String(nowSec)).catch(() => {}); // benign: if it cannot be written the backup just counts from now again next check
    return nowSec;
  }

  /** Per-backend sync marker path for tracking individual push times. */
  private perBackendMarkerPath(backendId: string): string {
    return path.join(this.claudeDir, 'toolkit-state', `.sync-marker-${backendId}`);
  }

  /** Classify a failed push's stderr into a warning (one per backend) and log the code. */
  private async recordBackendFailure(
    instance: BackendInstance,
    stderr: string,
  ): Promise<void> {
    const warning = classifyPushError(stderr, instance.type, instance);
    await addOrReplaceWarning(warning);
    this.logBackup(
      warning.level === 'danger' ? 'WARN' : 'INFO',
      `${instance.id} classified as ${warning.code}`,
      'sync.push.classify',
      { code: warning.code, stderr: truncateStderr(stderr) },
    );
  }

  /** Clear all push-failure warnings for a backend (call on successful push). */
  private async clearBackendFailures(backendId: string): Promise<void> {
    // Only this half's warnings: one raised by the conversations half stays until that half succeeds.
    await clearWarningsByBackend(backendId, 'personal');
  }

  // =========================================================================
  // Toolkit Ownership Detection
  // =========================================================================

  /** Check if a file is owned by the toolkit (symlinked into TOOLKIT_ROOT). */
  private async isToolkitOwned(filePath: string): Promise<boolean> {
    const toolkitRoot = await this.configGet('toolkit_root', '');
    if (!toolkitRoot) return false;

    let resolved: string;
    try {
      resolved = fs.realpathSync(toolkitRoot);
    } catch {
      return false;
    }

    // Walk up directory tree checking for symlinks
    let current = path.resolve(filePath);
    for (let i = 0; i < 10; i++) {
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          const target = fs.realpathSync(current);
          if (target.startsWith(resolved + path.sep) || target === resolved) {
            return true;
          }
        }
      } catch {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break; // Reached root
      current = parent;
    }
    return false;
  }

  // =========================================================================
  // Mutex (mkdir-based, portable)
  // =========================================================================

  /** Acquire the sync lock; false if another sync is running. owned-lock takes over a dead owner's lock, or an unverifiable one after 2 hours. */
  private async acquireLock(): Promise<boolean> {
    const result = await acquireOwnedLock(this.lockDir, { unverifiableStaleAfterMs: STALE_LOCK_TAKEOVER_MS, label: 'backup' });
    if (!result.ok) {
      await this.noteBackupSkipped();
      return false;
    }
    if (result.tookOver) this.logBackup('INFO', `Took over a stale backup lock (${result.tookOver})`, 'sync.lock');
    this.lock = result.lock;
    await this.noteBackupRan();
    return true;
  }

  /** Release sync lock (only ever removes a lock this process still owns). */
  private async releaseLock(): Promise<void> {
    const lock = this.lock; this.lock = null;
    if (lock) await lock.release();
  }

  /** Shutdown-only twin of releaseLock: the app is exiting and cannot wait. */
  private releaseLockSync(): void {
    const lock = this.lock; this.lock = null;
    lock?.releaseSync();
  }

  /** Remember when backups first started being skipped; after 24 hours show the red warning. */
  private async noteBackupSkipped(): Promise<void> {
    const now = Date.now();
    let since = now;
    try { const t = parseInt(await fs.promises.readFile(this.skippedSincePath, 'utf8'), 10); if (t > 0) since = t; } catch { /* first skip */ }
    if (since === now) { try { await atomicWrite(this.skippedSincePath, String(now)); } catch { /* best effort */ } }
    if (now - since < BACKUP_SKIPPED_WARN_MS) return;
    await addOrReplaceWarning({
      code: BACKUP_SKIPPED_CODE, level: 'danger',
      title: "Backups haven't run for over a day",
      body: 'Every attempt was skipped because another backup still looks like it is running.',
      dismissible: false, createdEpoch: Math.floor(now / 1000),
    });
  }

  /** A backup got the lock: the skipping streak is over, so its marker and its warning go. */
  private async noteBackupRan(): Promise<void> {
    try { await fs.promises.unlink(this.skippedSincePath); } catch { /* none */ }
    await clearWarningsByCode(BACKUP_SKIPPED_CODE);
  }

  // =========================================================================
  // Debounce
  // =========================================================================

  /** Check if enough time has elapsed since last marker write. */
  private debounceCheck(markerFile: string, intervalMinutes: number): boolean {
    try {
      const raw = fs.readFileSync(markerFile, 'utf8').trim();
      const lastEpoch = parseInt(raw, 10);
      if (isNaN(lastEpoch)) return true;
      const nowEpoch = Math.floor(Date.now() / 1000);
      return (nowEpoch - lastEpoch) >= intervalMinutes * 60;
    } catch {
      return true; // No marker = first run, proceed
    }
  }

  /** Write current epoch to debounce marker. */
  private async debounceTouch(markerFile: string): Promise<void> {
    await this.writeStamp(markerFile, String(Math.floor(Date.now() / 1000)));
  }

  /** A stamp that cannot be written is logged, never turned into a failed backup. */
  private async writeStamp(file: string, content: string): Promise<void> {
    try { await atomicWrite(file, content); }
    catch (e) { this.logBackup('WARN', `Could not write ${path.basename(file)}: ${String(e)}`, 'sync.atomicWrite'); }
  }

  // =========================================================================
  // Shell-out Wrappers
  // =========================================================================

  /** Execute rclone with args. */
  private async rclone(args: string[]): Promise<ExecResult> {
    try {
      const { stdout, stderr } = await execFileAsync('rclone', args, { timeout: RCLONE_TIMEOUT });
      return { code: 0, stdout, stderr };
    } catch (e: any) {
      return { code: e.code || 1, stdout: e.stdout || '', stderr: extractStderr(e, RCLONE_TIMEOUT) };
    }
  }

  /** Copy with rsync (preferred) or fs.cpSync (fallback). */
  private async rsyncOrCp(src: string, dst: string, updateOnly = true): Promise<void> {
    // Try rsync first (not available on Windows typically)
    if (process.platform !== 'win32') {
      try {
        const args = ['-a'];
        if (updateOnly) args.push('--update');
        args.push(src.endsWith('/') ? src : src + '/', dst.endsWith('/') ? dst : dst + '/');
        await execFileAsync('rsync', args, { timeout: RCLONE_TIMEOUT });
        return;
      } catch {}
    }
    // Fallback: cp
    fs.mkdirSync(dst, { recursive: true });
    // cp with force=false would keep the first copy of the day; mirror rsync --update (overwrite only if newer).
    const filter = updateOnly
      ? async (s: string, d: string): Promise<boolean> => {
          const ss = await fs.promises.stat(s);
          if (ss.isDirectory()) return true;
          try {
            const ds = await fs.promises.stat(d);
            return ss.mtimeMs > ds.mtimeMs;
          } catch { return true; } // benign: destination missing means copy it
        }
      : undefined;
    await fs.promises.cp(src, dst, { recursive: true, force: true, filter });
  }

  // =========================================================================
  // Logging
  // =========================================================================

  /** Append a structured log entry to backup.log. */
  private logBackup(level: string, msg: string, op?: string, extra?: Record<string, any>): void {
    // Local time, so backup.log timestamps match other writers.
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const sessionId = (process.env.CLAUDE_SESSION_ID || '').slice(0, 8);

    if (op) {
      const entry: Record<string, any> = { ts, level, op, sid: sessionId, msg };
      if (extra) Object.assign(entry, extra);
      try {
        fs.appendFileSync(this.backupLogPath, JSON.stringify(entry) + '\n');
      } catch {}
    } else {
      try {
        fs.appendFileSync(this.backupLogPath, `[${ts}] [${level}] ${msg}\n`);
      } catch {}
    }
  }

  // =========================================================================
  // File Helpers
  // =========================================================================

  private readJson(filePath: string): any {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch { return null; }
  }

  private dirExists(p: string): boolean {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }

  private fileExists(p: string): boolean {
    try { fs.accessSync(p); return true; } catch { return false; }
  }

  // =========================================================================
  // Skill Route Check
  // =========================================================================

  /** Check if a skill should be synced (not routed to 'none'). */
  private shouldSyncSkill(skillName: string): boolean {
    const routesFile = path.join(this.claudeDir, 'toolkit-state', 'skill-routes.json');
    const routes = this.readJson(routesFile);
    if (!routes || !routes[skillName]) return true;
    return routes[skillName].route !== 'none';
  }

  // =========================================================================
  // Push: Drive Backend
  // =========================================================================

  // Takes an instance so several Drive accounts can use different rclone remotes.
  private async pushDrive(instance: BackendInstance, snapshot: SnapshotGate): Promise<number> {
    const rcloneRemote = instance.config.rcloneRemote || 'gdrive';
    const driveRoot = instance.config.DRIVE_ROOT || 'Claude';
    const backupRoot = `${rcloneRemote}:${driveRoot}/Backup`;
    // Snapshots go into Backup/<YYYY-MM-DD>/, so history is kept and pruned by age.
    const remoteBase = `${backupRoot}/${snapshot.dated}/personal`;
    const sysRemote = `${remoteBase}/system-backup`;
    let errors = 0;
    let firstFailStderr = '';

    // Already snapshotted today: no-op success.
    if (!snapshot.due) {
      this.logBackup('INFO', 'Drive snapshot skipped — already done today', 'sync.push.drive');
      return 0;
    }

    // Every copy counts its failure: an ignored one would stamp the day as done and prune old snapshots.
    const copyStep = async (what: string, args: string[]) => {
      const r = await this.rclone(args);
      if (r.code !== 0) {
        this.logBackup('WARN', `Drive push ${what} failed`, 'sync.push.drive', { stderr: truncateStderr(r.stderr || '') });
        if (!firstFailStderr && r.stderr) firstFailStderr = r.stderr;
        errors++;
      }
    };

    // Memory files — per project key
    const projectsDir = path.join(this.claudeDir, 'projects');
    if (this.dirExists(projectsDir)) {
      for (const projectKey of fs.readdirSync(projectsDir)) {
        // WHY: an automation run's folder is not one of the person's projects; it has no memory worth backing up.
        if (isAutomationSlug(projectKey)) continue;
        const memoryDir = path.join(projectsDir, projectKey, 'memory');
        if (!this.dirExists(memoryDir)) continue;
        await copyStep(`memory/${projectKey}`, ['copy', memoryDir + '/', `${remoteBase}/memory/${projectKey}/`, '--update', '--skip-links']);
      }
    }

    // CLAUDE.md
    const claudeMd = path.join(this.claudeDir, 'CLAUDE.md');
    if (this.fileExists(claudeMd)) await copyStep('CLAUDE.md', ['copyto', claudeMd, `${remoteBase}/CLAUDE.md`, '--update']);

    // Encyclopedia
    const encDir = path.join(this.claudeDir, 'encyclopedia');
    if (this.dirExists(encDir)) {
      await copyStep('encyclopedia', ['copy', encDir + '/', `${remoteBase}/encyclopedia/`, '--update', '--max-depth', '1', '--include', '*.md']);
      // Also push to the legacy encyclopedia path from config
      const encRemotePath = await this.configGet('encyclopedia_remote_path', 'Encyclopedia/System');
      await copyStep('encyclopedia (legacy path)', ['copy', encDir + '/', `${rcloneRemote}:${driveRoot}/${encRemotePath}/`, '--update', '--max-depth', '1', '--include', '*.md']);
    }

    // User-created skills
    const skillsDir = path.join(this.claudeDir, 'skills');
    if (this.dirExists(skillsDir)) {
      for (const skillName of fs.readdirSync(skillsDir)) {
        const skillDir = path.join(skillsDir, skillName);
        if (!this.dirExists(skillDir)) continue;
        // Skip toolkit-owned skills (symlinked from toolkit)
        if (await this.isToolkitOwned(skillDir)) continue;
        if (!this.shouldSyncSkill(skillName)) continue;
        await copyStep(`skill ${skillName}`, ['copy', skillDir + '/', `${remoteBase}/skills/${skillName}/`, '--update', '--exclude', '.DS_Store']);
      }
    }

    // Conversations are not copied here: the Personal sync space and its own daily backup cover them.

    // System config
    const sysFiles: [string, string][] = [
      [this.configPath, `${sysRemote}/config.json`],
      [path.join(this.claudeDir, 'settings.json'), `${sysRemote}/settings.json`],
      [path.join(this.claudeDir, 'keybindings.json'), `${sysRemote}/keybindings.json`],
      [path.join(this.claudeDir, 'mcp.json'), `${sysRemote}/mcp.json`],
      [path.join(this.claudeDir, 'history.jsonl'), `${sysRemote}/history.jsonl`],
    ];
    for (const [local, remote] of sysFiles) {
      if (this.fileExists(local)) await copyStep(path.basename(local), ['copyto', local, remote, '--update']);
    }
    // Plans and specs directories
    for (const dir of ['plans', 'specs']) {
      const localDir = path.join(this.claudeDir, dir);
      if (this.dirExists(localDir)) await copyStep(dir, ['copy', localDir + '/', `${sysRemote}/${dir}/`, '--update']);
    }

    // Conversation index
    if (this.fileExists(this.conversationIndexPath)) {
      await copyStep('conversation-index.json', ['copyto', this.conversationIndexPath, `${sysRemote}/conversation-index.json`, '--checksum']);
    }

    // Prune by EXACT dated path, never a wildcard, and only after today's snapshot fully landed:
    // pruning after a failed copy shrinks the recovery set.
    if (errors === 0) try {
      const lsf = await this.rclone(['lsf', '--dirs-only', `${backupRoot}/`]);
      if (lsf.code === 0) {
        const names = lsf.stdout.split('\n').map(s => s.replace(/\/$/, '').trim()).filter(Boolean);
        for (const name of snapshotsToDelete(names, snapshot.now)) {
          const r = await this.rclone(['purge', `${backupRoot}/${name}`]);
          if (r.code === 0) this.logBackup('INFO', `Drive snapshot pruned ${name}`, 'sync.push.drive');
        }
      }
    } catch { /* pruning is best-effort — never fail a snapshot over cleanup */ }

    if (errors > 0) {
      await this.recordBackendFailure(instance, firstFailStderr);
    } else {
      await this.clearBackendFailures(instance.id);
    }
    this.logBackup(errors > 0 ? 'WARN' : 'INFO', `Drive sync completed (${errors} error(s))`, 'sync.push.drive');
    return errors;
  }

  // =========================================================================
  // Push: iCloud Backend
  // =========================================================================

  // Takes an instance for a per-instance iCloud path.
  private async pushiCloud(instance: BackendInstance, snapshot: SnapshotGate): Promise<number> {
    const icloudPath = await this.resolveICloudPath(instance);
    if (!icloudPath) {
      this.logBackup('ERROR', 'iCloud Drive folder not found', 'sync.push.icloud');
      return 1;
    }

    // Already snapshotted today: no-op success.
    if (!snapshot.due) {
      this.logBackup('INFO', 'iCloud snapshot skipped — already done today', 'sync.push.icloud');
      return 0;
    }

    // Same dated layout as Drive.
    const datedRoot = path.join(icloudPath, 'Backup', snapshot.dated);
    fs.mkdirSync(datedRoot, { recursive: true });
    let errors = 0;
    let firstFailStderr = '';

    // Memory files
    const projectsDir = path.join(this.claudeDir, 'projects');
    if (this.dirExists(projectsDir)) {
      for (const projectKey of fs.readdirSync(projectsDir)) {
        // WHY: an automation run's folder is not one of the person's projects; it has no memory worth backing up.
        if (isAutomationSlug(projectKey)) continue;
        const memoryDir = path.join(projectsDir, projectKey, 'memory');
        if (!this.dirExists(memoryDir)) continue;
        const dest = path.join(datedRoot, 'memory', projectKey);
        fs.mkdirSync(dest, { recursive: true });
        try {
          await this.rsyncOrCp(memoryDir, dest);
        } catch (e) {
          this.logBackup('WARN', `iCloud push memory/${projectKey} failed`, 'sync.push.icloud', { stderr: truncateStderr(String(e)) });
          if (!firstFailStderr) firstFailStderr = String(e);
          errors++;
        }
      }
    }

    // CLAUDE.md
    const claudeMd = path.join(this.claudeDir, 'CLAUDE.md');
    if (this.fileExists(claudeMd)) {
      try {
        fs.copyFileSync(claudeMd, path.join(datedRoot, 'CLAUDE.md'));
      } catch (e) {
        this.logBackup('WARN', 'iCloud push CLAUDE.md failed', 'sync.push.icloud', { stderr: truncateStderr(String(e)) });
        if (!firstFailStderr) firstFailStderr = String(e);
        errors++;
      }
    }

    // Encyclopedia
    const encDir = path.join(this.claudeDir, 'encyclopedia');
    if (this.dirExists(encDir)) {
      const dest = path.join(datedRoot, 'encyclopedia');
      fs.mkdirSync(dest, { recursive: true });
      try {
        await this.rsyncOrCp(encDir, dest);
      } catch (e) {
        this.logBackup('WARN', 'iCloud push encyclopedia failed', 'sync.push.icloud', { stderr: truncateStderr(String(e)) });
        if (!firstFailStderr) firstFailStderr = String(e);
        errors++;
      }
    }

    // Skills report one aggregate failure, not one per skill.
    const skillsDir = path.join(this.claudeDir, 'skills');
    if (this.dirExists(skillsDir)) {
      let skillsStderr = '';
      let skillsErrors = 0;
      for (const skillName of fs.readdirSync(skillsDir)) {
        const skillDir = path.join(skillsDir, skillName);
        if (!this.dirExists(skillDir) || (await this.isToolkitOwned(skillDir))) continue;
        if (!this.shouldSyncSkill(skillName)) continue;
        const dest = path.join(datedRoot, 'skills', skillName);
        fs.mkdirSync(dest, { recursive: true });
        try {
          await this.rsyncOrCp(skillDir, dest);
        } catch (e) {
          if (!skillsStderr) skillsStderr = String(e);
          skillsErrors++;
        }
      }
      if (skillsErrors > 0) {
        this.logBackup('WARN', `iCloud push skills failed (${skillsErrors} skill(s))`, 'sync.push.icloud', { stderr: truncateStderr(skillsStderr) });
        if (!firstFailStderr) firstFailStderr = skillsStderr;
        errors++;
      }
    }

    // Conversations are not copied here (see pushDrive).

    // One aggregate failure for the system config.
    const sysPath = path.join(datedRoot, 'system-backup');
    fs.mkdirSync(sysPath, { recursive: true });
    let sysStderr = '';
    let sysErrors = 0;
    for (const [src, name] of [
      [this.configPath, 'config.json'],
      [path.join(this.claudeDir, 'settings.json'), 'settings.json'],
      [path.join(this.claudeDir, 'keybindings.json'), 'keybindings.json'],
      [path.join(this.claudeDir, 'mcp.json'), 'mcp.json'],
      [path.join(this.claudeDir, 'history.jsonl'), 'history.jsonl'],
    ] as const) {
      if (this.fileExists(src)) {
        try {
          fs.copyFileSync(src, path.join(sysPath, name));
        } catch (e) {
          if (!sysStderr) sysStderr = String(e);
          sysErrors++;
        }
      }
    }
    for (const dir of ['plans', 'specs']) {
      const srcDir = path.join(this.claudeDir, dir);
      if (this.dirExists(srcDir)) {
        const dest = path.join(sysPath, dir);
        fs.mkdirSync(dest, { recursive: true });
        try {
          await this.rsyncOrCp(srcDir, dest);
        } catch (e) {
          if (!sysStderr) sysStderr = String(e);
          sysErrors++;
        }
      }
    }
    if (this.fileExists(this.conversationIndexPath)) {
      try {
        fs.copyFileSync(this.conversationIndexPath, path.join(sysPath, 'conversation-index.json'));
      } catch (e) {
        if (!sysStderr) sysStderr = String(e);
        sysErrors++;
      }
    }
    if (sysErrors > 0) {
      this.logBackup('WARN', `iCloud push system-config failed (${sysErrors} item(s))`, 'sync.push.icloud', { stderr: truncateStderr(sysStderr) });
      if (!firstFailStderr) firstFailStderr = sysStderr;
      errors++;
    }

    // Prune as in pushDrive: exact dated paths, only after a full success.
    if (errors === 0) try {
      const backupDir = path.join(icloudPath, 'Backup');
      const names = await fs.promises.readdir(backupDir);
      for (const name of snapshotsToDelete(names, snapshot.now)) {
        // One failed rm must not stop the others.
        try {
          await fs.promises.rm(path.join(backupDir, name), { recursive: true, force: true });
          this.logBackup('INFO', `iCloud snapshot pruned ${name}`, 'sync.push.icloud');
        } catch { /* skip this one, keep pruning the rest */ }
      }
    } catch { /* pruning is best-effort — never fail a snapshot over cleanup */ }

    if (errors > 0) {
      await this.recordBackendFailure(instance, firstFailStderr);
    } else {
      await this.clearBackendFailures(instance.id);
    }
    this.logBackup(errors > 0 ? 'WARN' : 'INFO', 'iCloud sync complete', 'sync.push.icloud');
    return errors;
  }

  /** Resolve iCloud Drive path from instance config or auto-detect. */
  private async resolveICloudPath(instance?: BackendInstance): Promise<string | null> {
    const configured = instance?.config.ICLOUD_PATH || await this.configGet('ICLOUD_PATH', '');
    if (configured && this.dirExists(configured)) return configured;

    // Auto-detect by platform
    const candidates = [
      path.join(os.homedir(), 'Library/Mobile Documents/com~apple~CloudDocs/YouCoded'),
      path.join(os.homedir(), 'iCloudDrive/YouCoded'),
      path.join(os.homedir(), 'Apple/CloudDocs/YouCoded'),
    ];
    for (const c of candidates) {
      // Check parent dir exists (YouCoded subdir may not yet)
      if (this.dirExists(path.dirname(c))) return c;
    }
    return null;
  }

  // =========================================================================
  // Push: Orchestrator
  // =========================================================================

  /**
   * Push personal data to all sync-enabled backends, or only to `backendId`.
   * `force` skips the 15-minute debounce and the once-a-day snapshot gate.
   */
  async push(opts?: { force?: boolean; backendId?: string }): Promise<PushResult> {
    if (this.pushing) { this.queueNamedUpload(opts); return { success: false, errors: 0, backends: [] }; }
    this.pushing = true;

    try {
      // A phone has no rclone: Drive is skipped below, and an old "rclone isn't installed" warning is cleared here.
      if (isRunningOnPhone()) {
        for (const b of await this.getBackendInstances()) if (b.type === 'drive') await this.clearBackendFailures(b.id);
      }

      // Acquire lock
      if (!(await this.acquireLock())) {
        this.logBackup('INFO', 'Push skipped — another sync is running', 'sync.push');
        this.queueNamedUpload(opts);
        return { success: false, errors: 0, backends: [] };
      }

      if (opts?.backendId) { this.queueTries.delete(opts.backendId); this.queuedUploads.delete(opts.backendId); }
      try {
        // Debounce check (skip if force or targeting a specific backend)
        if (!opts?.force && !opts?.backendId && !this.debounceCheck(this.attemptMarkerPath, PUSH_DEBOUNCE_MIN)) {
          this.logBackup('INFO', 'Push skipped — debounce', 'sync.push');
          return { success: true, errors: 0, backends: [] };
        }

        // github-type backups copy nothing, so they are left out: a cycle with only those must stamp nothing.
        const instances = (opts?.backendId
          ? [await this.getBackendById(opts.backendId)].filter(Boolean) as BackendInstance[]
          : await this.getSyncEnabledBackends()).filter((i) => i.type !== 'github' && !(i.type === 'drive' && isRunningOnPhone()));

        if (instances.length === 0) return { success: true, errors: 0, backends: [] };

        // One gate per cycle so Drive and iCloud share today's folder.
        let snapshotMarker: string | null = null;
        try { snapshotMarker = fs.readFileSync(this.snapshotMarkerPath, 'utf8').trim(); } catch { /* first run */ }
        const snapshotNow = new Date();
        const snapshot: SnapshotGate = {
          // Why: a manual force (opts.force) bypasses the once-per-UTC-day due gate
          // force: "Back up now" always copies today's data (idempotent within the dated folder).
          due: !!opts?.force || isBackupDue(snapshotMarker, snapshotNow),
          dated: datedFolderName(snapshotNow),
          now: snapshotNow,
        };
        // One outcome per snapshot backend; see shouldStampDailyMarker.
        const snapshotOutcomes: boolean[] = [];

        let totalErrors = 0;
        const pushedIds: string[] = [];

        for (const instance of instances) {
          // Also covers a github backend named by backendId: never counted or stamped as backed up.
          if (instance.type === 'github') continue;
          this.copyingIds.add(instance.id);
          try {
            let backendErrors = 0;
            switch (instance.type) {
              case 'drive': backendErrors = await this.pushDrive(instance, snapshot); break;
              // The sync-spaces GitHub sync is separate; no github case here.
              case 'icloud': backendErrors = await this.pushiCloud(instance, snapshot); break;
            }
            if (instance.type === 'drive' || instance.type === 'icloud') {
              snapshotOutcomes.push(backendErrors === 0);
            }
            totalErrors += backendErrors;
            pushedIds.push(instance.id);

            // Per-backend marker, only on success, or a failed upload reads "backed up just now".
            if (backendErrors === 0) { await this.debounceTouch(this.perBackendMarkerPath(instance.id)); this.lastFailedAt.delete(instance.id); }
            else this.lastFailedAt.set(instance.id, Date.now());
            // pushDrive/pushiCloud clear their own warnings on success
          } catch (e) {
            this.logBackup('ERROR', `${instance.id} push failed: ${e}`, 'sync.push', { stderr: String(e).slice(0, 500) });
            // Warn even when the push throws before reaching rclone; String(e) keeps 'ENOENT' for the classifier.
            await this.recordBackendFailure(instance, String(e));
            this.lastFailedAt.set(instance.id, Date.now());
            if (instance.type === 'drive' || instance.type === 'icloud') snapshotOutcomes.push(false);
            totalErrors++;
          } finally {
            this.copyingIds.delete(instance.id);
          }
        }

        // Stamp the day only per shouldStampDailyMarker: a failed cycle leaves it unwritten so the next poll retries today.
        if (shouldStampDailyMarker(snapshot.due, !opts?.backendId, snapshotOutcomes)) {
          await this.writeStamp(this.snapshotMarkerPath, snapshot.dated);
        }

        // Write backup-meta.json on success
        if (totalErrors === 0) await this.writeBackupMeta();

        // Attempt marker (debounce): always, after the sync. Success marker ("Last backed up"): only if some backup
        // succeeded. The stale warning reads each backup's own marker, so a healthy one never hides a failing one.
        await this.debounceTouch(this.attemptMarkerPath);
        if (snapshotOutcomes.some(Boolean)) await this.debounceTouch(this.syncMarkerPath);

        this.emit('push-complete', { errors: totalErrors });
        return { success: totalErrors === 0, errors: totalErrors, backends: pushedIds };
      } finally {
        await this.releaseLock();
      }
    } finally {
      this.pushing = false;
      if (this.queuedUploads.size > 0) this.armQueueTimer(0); // a finished push is the moment a queued upload can go
    }
  }

  /**
   * A push NAMING a backup that is skipped for a busy lock is retried (when our own push ends, else every 30 s),
   * so a new backup's first upload is not silently dropped.
   */
  private queueNamedUpload(opts?: { force?: boolean; backendId?: string }): void {
    const id = opts?.backendId;
    if (!id) return; // the hourly poll retries itself
    const tries = (this.queueTries.get(id) ?? 0) + 1;
    if (tries > QUEUED_UPLOAD_MAX_TRIES) {
      this.queueTries.delete(id);
      this.queuedUploads.delete(id);
      this.logBackup('WARN', `${id}: gave up waiting for the other backup to finish`, 'sync.push');
      return;
    }
    this.queueTries.set(id, tries);
    this.queuedUploads.add(id);
    this.armQueueTimer(QUEUED_RETRY_MS);
  }

  private armQueueTimer(delayMs: number): void {
    if (this.queueTimer) { if (delayMs > 0) return; clearTimeout(this.queueTimer); }
    this.queueTimer = setTimeout(() => {
      this.queueTimer = null;
      const next = this.queuedUploads.values().next();
      if (next.done) return;
      this.queuedUploads.delete(next.value);
      // A skip queues it again; a run that starts clears the count in push().
      this.push({ force: true, backendId: next.value }).catch((e) => this.logBackup('ERROR', `Queued upload failed: ${e}`, 'sync.push'));
    }, delayMs);
    this.queueTimer.unref?.();
  }

  // =========================================================================
  // Sync Health Check & Warning Generation
  // =========================================================================

  /** Reachability behind the OFFLINE warning. A method so tests can stub it: a suite must make no network requests. */
  private async probeInternet(): Promise<boolean> {
    return checkInternet();
  }

  /**
   * Rewrite the health-check-owned warnings in .sync-warnings.json. Runs at launch and on the health timer.
   * `probeBackends` shells out to rclone (can take ~35s), so only the launch run does it.
   */
  async runHealthCheck(opts: { probeBackends?: boolean } = {}): Promise<SyncWarning[]> {
    const { probeBackends = true } = opts;
    const warnings: SyncWarning[] = [];
    const now = Math.floor(Date.now() / 1000);

    // 0. Internet. Two strikes: one probe fails during launch before WiFi associates, or on a resolver hiccup.
    if (await this.probeInternet()) {
      this.failedInternetProbes = 0;
    } else {
      this.failedInternetProbes++;
    }
    if (this.failedInternetProbes >= 2) {
      warnings.push({
        code: 'OFFLINE',
        level: 'warn', // not a failure: it says itself that syncing resumes
        title: 'No internet',
        body: "Can't reach the network. Syncing will resume automatically when you're back online.",
        dismissible: true,
        createdEpoch: now,
      });
    }

    // 1. Backup backends. storage_backends lists only the extra backups; the PRIMARY sync (GitHub sync spaces) has
    // its own state file, so "No sync configured" needs both to be off.
    // Config health first: reading repairs a damaged file, and an unrepairable one must not also read "No sync configured".
    const configWarnings = await configHealthWarnings(this.configPath);
    warnings.push(...configWarnings);
    const configDamaged = configWarnings.some((w) => w.level === 'danger');
    const primarySyncOn = this.isPrimarySyncEnabled();
    const syncBackends = await this.getSyncEnabledBackends();
    if (configDamaged) {
      // nothing to say about backups we cannot read; the warning above carries it
    } else if (syncBackends.length === 0) {
      const detected = probeBackends ? await this.autoDetectBackend() : null;
      if (detected) {
        try {
          // Through backup-config.ts, so an unreadable settings file is never overwritten.
          await updateBackupConfig(this.configPath, (config) => { config.PERSONAL_SYNC_BACKEND = detected; });
          this.logBackup('INFO', `Auto-detected sync backend: ${detected}`, 'sync.health');
        } catch {}
      } else if (!primarySyncOn) {
        warnings.push({
          code: 'PERSONAL_NOT_CONFIGURED',
          level: 'danger',
          title: 'No sync configured',
          body: "Nothing is backing up your data yet. Set up sync so your conversations and settings are protected.",
          fixAction: { label: 'Set up sync', kind: 'open-sync-setup' },
          dismissible: false,
          createdEpoch: now,
        });
      }
    } else {
      // Stale warning, per backup: no success for 24 hours (never succeeded counts from when it was added) AND a cycle
      // failed in this app run within FAILED_CYCLE_RECENT_MS. The second condition keeps a just-woken or just-opened
      // laptop from showing it before its first backup has run.
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        let stale = false;
        for (const b of syncBackends) {
          if (b.type !== 'drive' && b.type !== 'icloud') continue;
          if (b.type === 'drive' && isRunningOnPhone()) continue;
          const marker = parseInt((await fs.promises.readFile(this.perBackendMarkerPath(b.id), 'utf8').catch(() => '')).trim(), 10);
          const since = !isNaN(marker) ? marker : await this.backendAddedEpoch(b.id);
          const failedAt = this.lastFailedAt.get(b.id);
          if (nowSec - since >= 86400 && failedAt !== undefined && Date.now() - failedAt < FAILED_CYCLE_RECENT_MS) stale = true;
        }
        if (stale) {
          warnings.push({
            code: 'PERSONAL_STALE',
            level: 'warn',
            // Named for the Drive/iCloud snapshots only; GitHub sync has its own status.
            title: 'Extra backups are stale',
            body: "Your additional cloud backups (Drive or iCloud) haven't succeeded in over 24 hours. Check Backup & Sync for details.",
            dismissible: true,
            createdEpoch: now,
          });
        }
      } catch (e) { this.logBackup('WARN', `Stale-backup check failed: ${String(e)}`, 'sync.health'); }
    }

    // Replace only the health-check codes; keep push-failure warnings.
    const existing = await readWarnings();
    // SKILLS_UNROUTED and PROJECTS_UNSYNCED are no longer raised; listed to sweep them out of old warning files.
    const healthCodes = new Set(['OFFLINE', 'PERSONAL_NOT_CONFIGURED', 'PERSONAL_STALE', 'SKILLS_UNROUTED', 'PROJECTS_UNSYNCED', ...CONFIG_HEALTH_CODES]);
    const preserved = existing.filter((w) => !healthCodes.has(w.code));
    // A dismissed code stays dismissed for this app run.
    const kept = warnings.filter((w) => !wasDismissedThisRun(w.code));
    const next = [...preserved, ...kept];

    // Write only on change, to avoid disk churn and re-broadcasts.
    if (!sameWarnings(existing, next)) {
      await writeWarnings(next);
    }

    return kept;
  }

  /**
   * Whether GitHub sync spaces is on. Reads SpaceManager's state file directly: sync-spaces/service.ts pulls in the
   * engine and electron. Path agreement pinned by `backup-health-check.test.ts` (primary-vs-additional section).
   */
  private isPrimarySyncEnabled(): boolean {
    return !!this.readJson(this.syncSpacesStatePath)?.enabled;
  }

  /** Try to auto-detect a sync backend (Drive via rclone, iCloud via folder). */
  private async autoDetectBackend(): Promise<string | null> {
    // Check Google Drive (rclone + gdrive remote)
    // A phone has no rclone.
    if (!isRunningOnPhone()) {
      const driveRoot = await this.configGet('DRIVE_ROOT', 'Claude');
      const rcloneResult = await this.rclone(['lsd', `gdrive:${driveRoot}/Backup/`]);
      if (rcloneResult.code === 0) return 'drive';
    }

    // Check iCloud Drive (macOS/Windows folder exists with Claude backup)
    const icloudCandidates = [
      path.join(os.homedir(), 'Library/Mobile Documents/com~apple~CloudDocs'),
      path.join(os.homedir(), 'iCloudDrive'),
    ];
    for (const candidate of icloudCandidates) {
      if (this.dirExists(candidate)) {
        const claudeDir = path.join(candidate, 'Claude');
        const youcodedCore = path.join(candidate, 'YouCoded');
        if (this.dirExists(path.join(claudeDir, 'Backup')) || this.dirExists(youcodedCore)) {
          return 'icloud';
        }
      }
    }

    return null;
  }

  // =========================================================================
  // Backup Metadata
  // =========================================================================

  /** Write backup-meta.json after successful sync. */
  private async writeBackupMeta(): Promise<void> {
    const toolkitRoot = await this.configGet('toolkit_root', '');
    let toolkitVersion = 'unknown';
    if (toolkitRoot) {
      try { toolkitVersion = fs.readFileSync(path.join(toolkitRoot, 'VERSION'), 'utf8').trim(); } catch {}
    }

    const meta = {
      schema_version: 1,
      toolkit_version: toolkitVersion,
      last_backup: new Date().toISOString(),
      platform: process.platform,
    };

    await this.writeStamp(path.join(this.claudeDir, 'backup-meta.json'), JSON.stringify(meta, null, 2));
  }

}
