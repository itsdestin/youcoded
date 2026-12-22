// Gives Antigravity chats the Claude Code skills via Google's `agy plugin import` (removals need `agy plugin uninstall`).
// Nothing spawns agy or creates ~/.gemini until an Antigravity chat has started once (the state file exists).
// Never blocks the main process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgySkillsStatus } from '../../shared/agy-skills-status';
import { atMost, failureKind } from './helpers';
import { firstLine, runAgyPlugin, type AgyRunner, type RunOutcome } from './plugin-runner';
import { atomicWrite } from '../atomic-write';
import { buildAgyEnv } from './acp-client';
import { copyPluginSafely, createStage, removeStage, SAFE_PLUGIN_NAME, StageLimitError, sweepStaging, type Stage } from './skills-staging';
import {
  claudeOnlyToolsIn, computeSkillsHash, parseImportOutput, readEnabledPlugins, type EnabledPlugin,
} from './skills-scan';

export const AGY_IMPORT_STATE_FILE = 'agy-plugin-import.json';

export interface NotConverted { name: string; reason: string }
export interface AgyImportState {
  hash: string;
  importedAt: number;
  imported: string[];
  /**
   * Plugins YouCoded added to agy: absent from its manifest before our import and present after. Only these are ever uninstalled;
   * no record = remove nothing. Needed because agy marks a hand-run import the same way (`source: claude-code`). Known limit: a
   * name reinstalled by hand with no sync in between still counts as ours.
   */
  ours?: string[];
  /** Saved BEFORE importing, so a run that dies after the import does not lose the claim. `at` drops names that never arrived. */
  pending?: Array<{ name: string; at: number }>;
  notConverted: NotConverted[];
  /** Plain note about the last run that did not finish (timeout, agy error). Absent after a clean run. */
  lastError?: string;
  /** The same fingerprint is not retried for FAILURE_BACKOFF_MS. */
  failedAt?: number;
  failedHash?: string;
}

export interface SkillsSyncResult {
  ran: boolean;
  reason?: 'no-agy' | 'settings-unreadable' | 'unchanged' | 'failed' | 'backoff';
  imported?: string[];
  removed?: string[];
  error?: string;
}

export interface AgySkillsSyncOptions {
  /** Null when not installed. */
  resolveAgy: () => Promise<string | null>;
  /** The `.youcoded` folder. */
  youcodedDir: string;
  /** Default `os.homedir()`. Claude's files are read under `<home>/.claude`; agy's import manifest under `<home>/.gemini/config`. */
  homeDir?: string;
  /** Tests. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Tests only: a fake script run through `node`. */
  argsPrefix?: string[];
  run?: AgyRunner;
  /** Limit for one agy command. */
  commandTimeoutMs?: number;
  /** For a whole sync. */
  deadlineMs?: number;
  /** Quiet time after a skills change before syncing. */
  debounceMs?: number;
  /** Clock (tests). */
  now?: () => number;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

const pendingKey = (p: { name: string; at: number }) => `${p.at}:${p.name}`;
// NaN fails: no time, no proof.
const importedInWindow = (importedAt: number, savedAt: number, window: number) => Number.isFinite(importedAt) && importedAt <= savedAt + window;

/** agy loads only this much of a skill's text. */
const SKILL_BODY_LIMIT = 24_000;
const MAX_SCANNED_FILES = 300;
/** So a plugin that always fails does not re-run everything on every chat start. */
const FAILURE_BACKOFF_MS = 10 * 60_000;

export class AgySkillsSync {
  private inflight: Promise<SkillsSyncResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private usedMemo: boolean | null = null;
  private readonly home: string;
  private readonly stateFile: string;
  private readonly run: AgyRunner;

  constructor(private readonly opts: AgySkillsSyncOptions) {
    this.home = opts.homeDir ?? os.homedir();
    this.stateFile = path.join(opts.youcodedDir, AGY_IMPORT_STATE_FILE);
    this.run = opts.run ?? runAgyPlugin;
  }

  /** Null when never used or unreadable. */
  async readState(): Promise<AgyImportState | null> {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.stateFile, 'utf8')) as Partial<AgyImportState>;
      if (!raw || typeof raw !== 'object') return null;
      this.usedMemo = true;
      return {
        hash: typeof raw.hash === 'string' ? raw.hash : '', importedAt: Number(raw.importedAt) || 0,
        imported: Array.isArray(raw.imported) ? raw.imported.filter((n): n is string => typeof n === 'string') : [],
        ...(Array.isArray(raw.ours) ? { ours: raw.ours.filter((n): n is string => typeof n === 'string') } : {}),
        ...(Array.isArray(raw.pending) ? { pending: raw.pending.filter((p): p is { name: string; at: number } => !!p && typeof p.name === 'string' && typeof p.at === 'number') } : {}),
        notConverted: Array.isArray(raw.notConverted) ? raw.notConverted.filter((n): n is NotConverted => !!n && typeof n.name === 'string' && typeof n.reason === 'string') : [],
        ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
        ...(typeof raw.failedAt === 'number' ? { failedAt: raw.failedAt } : {}),
        ...(typeof raw.failedHash === 'string' ? { failedHash: raw.failedHash } : {}),
      };
    } catch { return null; /* benign: no file = never used Antigravity; a torn file is rebuilt by the next sync */ }
  }

  async status(): Promise<AgySkillsStatus | null> {
    const s = await this.readState();
    return s ? { importedAt: s.importedAt, imported: s.imported, notConverted: s.notConverted, ...(s.lastError ? { lastError: s.lastError } : {}) } : null;
  }

  async hasEverUsed(): Promise<boolean> {
    if (this.usedMemo) return true;
    try { await fs.promises.access(this.stateFile); this.usedMemo = true; return true; } catch { return false; /* benign: file absent */ }
  }

  /** Before agy opens a chat. Waits at most `waitMs`; the import keeps running and the next start retries. Never rejects. */
  async beforeChat(waitMs = 8000): Promise<SkillsSyncResult | { ran: false; reason: 'timeout' }> {
    // The state file turns on keeping skills current, only once agy is actually present.
    if (!(await this.opts.resolveAgy().catch(() => null /* benign: a failed lookup means no agy; the chat's own start reports it */))) return { ran: false, reason: 'no-agy' };
    await this.markUsed();
    const result = await atMost(this.sync(), waitMs);
    if (!result) this.opts.log?.('antigravity skills sync is still running; the chat starts without waiting', { waitMs });
    return result ?? { ran: false, reason: 'timeout' };
  }

  /** Nothing until an Antigravity chat has started (never creates ~/.gemini). */
  noteSkillsChanged(): void {
    if (this.timer) return; // a burst of changes becomes one run
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.hasEverUsed().then((used) => (used ? this.sync() : undefined)).catch(() => { /* benign: sync never rejects */ });
    }, this.opts.debounceMs ?? 4000);
    this.timer.unref?.();
  }

  /** Stop a pending debounced run (quit, tests). */
  dispose(): void { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }

  private async markUsed(): Promise<void> {
    if (await this.hasEverUsed()) return;
    // An empty hash never matches, so the first sync always imports.
    await this.writeState({ hash: '', importedAt: 0, imported: [], ours: [], notConverted: [] }).catch((e) => this.opts.log?.('antigravity import state could not be created', { error: failureKind(e) }));
  }

  /** Concurrent calls share the run in flight; a change meanwhile queues exactly one more. */
  sync(): Promise<SkillsSyncResult> {
    if (this.inflight) { this.rerunNeeded = true; return this.inflight; }
    const run = this.runOnce().finally(() => {
      this.inflight = null;
      if (this.rerunNeeded) { this.rerunNeeded = false; void this.sync().catch(() => { /* benign: runOnce never rejects; belt and braces */ }); }
    });
    this.inflight = run;
    return run;
  }

  private rerunNeeded = false;

  private async runOnce(): Promise<SkillsSyncResult> {
    this.deadlineAt = this.now() + (this.opts.deadlineMs ?? 90_000);
    try { return await this.doSync(); }
    catch (error) {
      this.opts.log?.('antigravity skills sync failed', { error: failureKind(error) });
      return { ran: true, reason: 'failed', error: String(error) };
    }
  }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  private deadlineAt = Infinity;

  private async agyCommand(program: string, args: string[]): Promise<RunOutcome> {
    // One deadline for the whole sync, or a wedged agy is waited on command after command.
    const remaining = this.deadlineAt - this.now();
    if (remaining <= 0) return { code: 1, stdout: '', stderr: 'timed out: the whole sync ran past its time limit' };
    const env = buildAgyEnv(this.opts.parentEnv ?? process.env);
    return this.run(program, [...(this.opts.argsPrefix ?? []), ...args], env, this.home, Math.min(this.opts.commandTimeoutMs ?? 20_000, remaining));
  }

  private async doSync(): Promise<SkillsSyncResult> {
    const agy = await this.opts.resolveAgy();
    if (!agy) return { ran: false, reason: 'no-agy' };
    const enabled = await readEnabledPlugins(path.join(this.home, '.claude'));
    // Unreadable settings must never look like "everything was disabled".
    if (!enabled) return { ran: false, reason: 'settings-unreadable' };
    const hash = await computeSkillsHash(enabled);
    const state = await this.readState();
    if (state && state.hash === hash && !state.lastError) return { ran: false, reason: 'unchanged' };
    // A changed fingerprint retries at once.
    if (state?.failedAt && state.failedHash === hash && this.now() - state.failedAt < FAILURE_BACKOFF_MS) return { ran: false, reason: 'backoff' };
    // --force when the fingerprint moved: a plain import skips plugins agy has, so edits would never arrive.
    const useForce = !state || state.hash !== hash;
    const failures: string[] = [];
    const imported = new Set<string>();
    const warningsBy = new Map<string, string[]>();
    const skippedBy = new Map<string, string>();
    const take = (r: RunOutcome, label: string) => {
      if (r.code !== 0) failures.push(`${label}: ${firstLine(r)}`);
      for (const line of parseImportOutput(r.stdout)) {
        if (line.status !== 'other') imported.add(line.name);
        if (line.warnings.length) warningsBy.set(line.name, [...(warningsBy.get(line.name) ?? []), ...line.warnings]);
      }
    };
    // Leftovers of a crashed run.
    await sweepStaging(this.opts.youcodedDir);
    // Only a name our import brings in becomes ours.
    const beforeTimes = await this.manifestTimes();
    const before = beforeTimes ? new Set(beforeTimes.keys()) : null;
    // Claim earlier runs' pending names (crash, or the other app copy sharing ~/.youcoded) only if agy's importedAt falls in the
    // window after the entry was saved; later = the person's own import. Past the window and absent: dropped.
    const staleAfter = 2 * (this.opts.deadlineMs ?? 90_000);
    const settled = new Set<string>();
    const claimed = new Set<string>();
    for (const p of state?.pending ?? []) {
      if (beforeTimes?.has(p.name)) { if (importedInWindow(beforeTimes.get(p.name)!, p.at, staleAfter)) claimed.add(p.name); settled.add(pendingKey(p)); }
      else if (this.now() - p.at > staleAfter) settled.add(pendingKey(p));
    }
    // Saved before importing; no import if it cannot be.
    const at = this.now();
    const mine = before ? [...new Set(enabled.flatMap((p) => [p.name, ...(p.manifestName ? [p.manifestName] : [])]))].filter((n) => !before.has(n)).map((name) => ({ name, at })) : [];
    for (const p of mine) settled.add(pendingKey(p));
    if (mine.length) {
      try { await this.updateState((disk) => ({ ...disk, pending: [...(disk.pending ?? []), ...mine] })); }
      catch (error) {
        this.opts.log?.('antigravity skills sync: could not save what it is about to import; not importing', { error: failureKind(error) });
        return { ran: true, reason: 'failed', error: 'YouCoded could not save its own record, so nothing was imported.' };
      }
    }
    // Never --force over a name agy had that is not ours: it is the person's own. Ours are then re-copied one by one.
    const oursBefore = new Set([...(state?.ours ?? []), ...claimed]);
    const theirs = (p: EnabledPlugin) => [p.name, ...(p.manifestName ? [p.manifestName] : [])].some((n) => !!before?.has(n) && !oursBefore.has(n));
    const leftAlone = useForce ? enabled.filter(theirs).map((p) => p.name) : [];
    if (leftAlone.length) this.opts.log?.('antigravity skills sync left plugins it did not add', { count: leftAlone.length });
    const bulkForce = useForce && !enabled.some((p) => p.standardLayout && theirs(p));
    take(await this.agyCommand(agy, ['plugin', 'import', 'claude', ...(bulkForce ? ['--force'] : [])]), 'import claude');
    if (useForce && !bulkForce) {
      for (const plugin of enabled.filter((p) => p.standardLayout && p.installPath && oursBefore.has(p.manifestName ?? p.name) && !theirs(p))) {
        take(await this.agyCommand(agy, ['plugin', 'import', plugin.installPath!, '--force']), plugin.name);
      }
    }
    for (const plugin of enabled.filter((p) => !p.standardLayout && p.installPath)) {
      // No manifest: retrying cannot help.
      if (!plugin.rootManifest) { skippedBy.set(plugin.name, 'It has no plugin.json, so Antigravity cannot import it.'); continue; }
      if (useForce && theirs(plugin)) continue; // the person's own, noted above
      const staged = await this.importStaged(agy, plugin, useForce);
      if ('skip' in staged) skippedBy.set(plugin.name, staged.skip); else take(staged, plugin.name);
    }
    // A name the person uninstalled is forgotten. No record = claim nothing.
    const ours = new Set([...(state?.ours ?? []).filter((name) => !before || before.has(name)), ...claimed]);
    // From the manifest, not printed lines: a run cut off may have written without printing.
    const afterTimes = await this.manifestTimes();
    for (const p of mine) { const t = afterTimes?.get(p.name); if (t !== undefined && importedInWindow(t, p.at, staleAfter)) ours.add(p.name); }
    const removed = failures.length ? [] : await this.removeStale(agy, enabled, ours, failures);
    for (const name of removed) ours.delete(name);
    const notConverted = await this.findNotConverted(enabled, warningsBy, skippedBy);
    const next: AgyImportState = {
      // Empty on failure, so it is retried.
      hash: failures.length ? '' : hash,
      importedAt: this.now(), imported: [...imported].sort(), ours: [...ours].sort(), notConverted,
      ...(failures.length ? { lastError: failures.join('; ').slice(0, 500), failedAt: this.now(), failedHash: hash } : {}),
    };
    // Merged with disk: another app process may have saved claims meanwhile.
    const after = removed.length ? await this.manifestNames() : (afterTimes ? new Set(afterTimes.keys()) : null);
    await this.updateState((disk) => {
      const all = new Set([...(disk.ours ?? []), ...ours]);
      for (const name of removed) all.delete(name);
      return { ...next, ours: [...all].filter((n) => !after || after.has(n)).sort(), pending: (disk.pending ?? []).filter((p) => !settled.has(pendingKey(p))) };
    });
    return failures.length
      ? { ran: true, reason: 'failed', imported: next.imported, removed, error: next.lastError! }
      : { ran: true, imported: next.imported, removed };
  }

  /** `import claude` cannot see a root-only plugin.json, so copy to a scratch folder, add `.claude-plugin/plugin.json`, import by
   *  path and delete. Never write into Claude Code's own plugin folder. Copy rules: skills-staging.ts. */
  private async importStaged(agy: string, plugin: EnabledPlugin, force: boolean): Promise<RunOutcome | { skip: string }> {
    // The name comes from a settings file and becomes a folder name.
    if (!SAFE_PLUGIN_NAME.test(plugin.name)) return { skip: 'Its name cannot be used as a folder name, so it was not copied to Antigravity.' };
    let stage: Stage | null = null;
    try {
      stage = await createStage(this.opts.youcodedDir, plugin.name);
      await copyPluginSafely(plugin.installPath!, stage.dir);
      await fs.promises.mkdir(path.join(stage.dir, '.claude-plugin'), { recursive: true });
      await fs.promises.copyFile(path.join(stage.dir, 'plugin.json'), path.join(stage.dir, '.claude-plugin', 'plugin.json'));
      return await this.agyCommand(agy, ['plugin', 'import', stage.dir, ...(force ? ['--force'] : [])]);
    } catch (error) {
      // Too big stays too big.
      if (error instanceof StageLimitError) return { skip: error.message };
      return { code: 1, stdout: '', stderr: `could not stage ${plugin.name}: ${String(error)}` };
    } finally {
      if (stage) await removeStage(this.opts.youcodedDir, stage.holder);
    }
  }

  /** Names, sources and times only; [] when none, null when unreadable. */
  private async readManifest(): Promise<Array<{ name?: unknown; source?: unknown; importedAt?: unknown }> | null> {
    let raw: string;
    try { raw = await fs.promises.readFile(path.join(this.home, '.gemini', 'config', 'import_manifest.json'), 'utf8'); }
    catch (error) { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? [] : null; /* benign: no manifest = nothing was ever imported */ }
    try { const imports = JSON.parse(raw)?.imports; return Array.isArray(imports) ? imports : null; } catch { return null; /* benign: torn = unknown, nothing is claimed */ }
  }

  /** Null = unreadable: claim nothing. */
  private async manifestNames(): Promise<Set<string> | null> {
    const times = await this.manifestTimes();
    return times ? new Set(times.keys()) : null;
  }

  /** importedAt in ms (NaN when missing); null when unreadable. */
  private async manifestTimes(): Promise<Map<string, number> | null> {
    const imports = await this.readManifest();
    return imports ? new Map(imports.flatMap((e) => (typeof e?.name === 'string' ? [[e.name, typeof e.importedAt === 'string' ? Date.parse(e.importedAt) : NaN] as const] : []))) : null;
  }

  /** Uninstalls only entries in `ours` that Claude no longer has enabled; a hand import is never touched. */
  private async removeStale(agy: string, enabled: EnabledPlugin[], ours: Set<string>, failures: string[]): Promise<string[]> {
    const keep = new Set<string>();
    for (const p of enabled) { keep.add(p.name); if (p.manifestName) keep.add(p.manifestName); }
    const imports = await this.readManifest();
    if (!imports) return [];
    const removed: string[] = [];
    for (const entry of imports) {
      if (entry?.source !== 'claude-code' || typeof entry.name !== 'string' || keep.has(entry.name) || !ours.has(entry.name)) continue;
      // Becomes an argument: must not smuggle in an option.
      if (!SAFE_PLUGIN_NAME.test(entry.name)) continue;
      const r = await this.agyCommand(agy, ['plugin', 'uninstall', entry.name]);
      if (r.code === 0) removed.push(entry.name); else failures.push(`uninstall ${entry.name}: ${firstLine(r)}`);
    }
    return removed;
  }

  /** Skills that may not work as written: importer warnings, Claude-only tool names, over-long text. Not `agy plugin validate`: it
   *  spawns per plugin and is mostly noise. */
  private async findNotConverted(enabled: EnabledPlugin[], warnings: Map<string, string[]>, skipped: Map<string, string>): Promise<NotConverted[]> {
    const out: NotConverted[] = [];
    for (const [plugin, reason] of skipped) out.push({ name: plugin, reason });
    for (const [plugin, list] of warnings) {
      for (const w of list) out.push({ name: plugin, reason: /SSE/i.test(w) ? 'A tool connection this plugin uses (a legacy streaming server) is not supported by Antigravity, so that part is left out.' : `Antigravity reported: ${w.slice(0, 200)}` });
    }
    for (const plugin of enabled) {
      if (!plugin.installPath) continue;
      for (const file of await markdownFiles(plugin.installPath)) {
        let text: string;
        try { text = await fs.promises.readFile(file.path, 'utf8'); } catch { continue; /* benign: unreadable = skipped from the scan */ }
        const tools = claudeOnlyToolsIn(text);
        if (tools.length) out.push({ name: file.label(plugin.name), reason: `Uses ${tools.join(', ')}, which Antigravity does not have; it may not work as written.` });
        if (Buffer.byteLength(text) > SKILL_BODY_LIMIT) out.push({ name: file.label(plugin.name), reason: 'Longer than Antigravity reads; the end is cut off.' });
      }
    }
    return out.slice(0, 200);
  }

  /** Re-reads first: the run's starting state may be stale. */
  private async updateState(change: (disk: AgyImportState) => AgyImportState): Promise<void> {
    const disk = (await this.readState()) ?? { hash: '', importedAt: 0, imported: [], ours: [], notConverted: [] };
    await this.writeState(change(disk));
  }

  private async writeState(state: AgyImportState): Promise<void> {
    await atomicWrite(this.stateFile, JSON.stringify(state, null, 2));
    this.usedMemo = true;
  }
}

interface ScanFile { path: string; label: (plugin: string) => string }

/** SKILL.md and command files, one level, bounded. */
async function markdownFiles(root: string): Promise<ScanFile[]> {
  const files: ScanFile[] = [];
  const entries = async (dir: string) => { try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; /* benign: no such folder */ } };
  for (const e of await entries(path.join(root, 'skills'))) {
    if (files.length >= MAX_SCANNED_FILES) break;
    if (e.isDirectory()) files.push({ path: path.join(root, 'skills', e.name, 'SKILL.md'), label: () => e.name });
  }
  for (const e of await entries(path.join(root, 'commands'))) {
    if (files.length >= MAX_SCANNED_FILES) break;
    if (e.isFile() && e.name.endsWith('.md')) files.push({ path: path.join(root, 'commands', e.name), label: (plugin) => `${plugin}-cmd-${e.name.slice(0, -3)}` });
  }
  return files;
}
