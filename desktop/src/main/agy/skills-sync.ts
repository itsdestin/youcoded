// AgySkillsSync: an Antigravity chat has the same enabled skills as the user's Claude Code chats.
// Mechanism = Google's own importer, `agy plugin import claude` (plus `agy plugin import <dir>` for plugins whose layout the
// importer cannot see, and `agy plugin uninstall` for removals — the importer never removes). Measured facts:
// docs/archive/investigations/2026-12-13-agy-session-provider/05-answers-and-phase0.md §9.
//
// WHY it runs only for people who use Antigravity: nothing here spawns agy, and nothing creates ~/.gemini, until an Antigravity
// chat has started once (the state file exists). Claude-only users never reach this code with a reason to run it.
// Never blocks the main process: async fs and child processes only (performance.md rule 1).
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
   * The plugins YouCoded itself added to Antigravity: names absent from agy's import manifest before YouCoded's import ran and present
   * after. Only these are ever uninstalled. Absent in a state written before this record existed: then nothing is removed.
   * WHY our own record: agy writes `source: claude-code` for YouCoded's import and for one the person runs by hand, so its manifest cannot tell them apart.
   * Names are agy's printed `[ok] <name>`, which is the plugin.json name and the manifest entry's name (checked on real agy 1.6.x, Task 36).
   * Limits: a name is forgotten only when a sync sees it gone, and a sync runs only when Claude's plugins change. So a plugin YouCoded added
   * that the person uninstalls and imports again by hand, with no sync in between, is still treated as YouCoded's; so is one they import by
   * hand over YouCoded's copy. Both cannot be told apart from the manifest (agy keeps one `importedAt` per entry, to the second, and a
   * re-import within that second leaves it unchanged, so it is not used as proof).
   */
  ours?: string[];
  /**
   * Names a run is about to import, saved BEFORE it imports: a run that quits, crashes or cannot write its result after the import would
   * otherwise lose the claim for good (the names are "already there" on every later run). The next run claims those now in the manifest.
   * `at` lets a name that never arrived be dropped once no import could still be running.
   */
  pending?: Array<{ name: string; at: number }>;
  notConverted: NotConverted[];
  /** Plain note about the last run that did not finish (timeout, agy error). Absent after a clean run. */
  lastError?: string;
  /** When the last failed run ended, and the fingerprint it failed on: the same fingerprint is not retried for FAILURE_BACKOFF_MS. */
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
  /** The absolute path of `agy`, or null when it is not installed (the same lookup AgyManager uses). */
  resolveAgy: () => Promise<string | null>;
  /** Where our own state lives (the `.youcoded` folder). */
  youcodedDir: string;
  /** Default `os.homedir()`. Claude's files are read under `<home>/.claude`; agy's import manifest under `<home>/.gemini/config`. */
  homeDir?: string;
  /** The environment agy's command is given, before buildAgyEnv removes what must not go further (tests). */
  parentEnv?: NodeJS.ProcessEnv;
  /** Tests run a fake script through `node`: these arguments go before the real ones. Never set in the app. */
  argsPrefix?: string[];
  run?: AgyRunner;
  /** Limit for one agy command. */
  commandTimeoutMs?: number;
  /** Limit for a whole sync (import, every staged plugin, every uninstall). */
  deadlineMs?: number;
  /** Quiet time after a skills change before syncing. */
  debounceMs?: number;
  /** Clock (tests). */
  now?: () => number;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

const pendingKey = (p: { name: string; at: number }) => `${p.at}:${p.name}`;
/** agy's importedAt (to the second) is no later than the window after a pending entry was saved. WHY NaN fails: no time, no proof. */
const importedInWindow = (importedAt: number, savedAt: number, window: number) => Number.isFinite(importedAt) && importedAt <= savedAt + window;

/** agy loads only this much of a skill's text (measured: `agy plugin validate` warns "only the first 24000 are loaded"). */
const SKILL_BODY_LIMIT = 24_000;
const MAX_SCANNED_FILES = 300;
/** WHY: a plugin that fails every time (no manifest, wedged agy) must not re-run the import and all staging on every chat start. */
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

  /** The saved state, or null when there is none (never an Antigravity chat) or it is unreadable. */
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

  /** For the status channel: the saved result, shaped for the renderer. Null before any Antigravity chat. */
  async status(): Promise<AgySkillsStatus | null> {
    const s = await this.readState();
    return s ? { importedAt: s.importedAt, imported: s.imported, notConverted: s.notConverted, ...(s.lastError ? { lastError: s.lastError } : {}) } : null;
  }

  /** True once an Antigravity chat has ever asked for a sync (the state file exists). */
  async hasEverUsed(): Promise<boolean> {
    if (this.usedMemo) return true;
    try { await fs.promises.access(this.stateFile); this.usedMemo = true; return true; } catch { return false; /* benign: file absent */ }
  }

  // ── triggers ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Called as an Antigravity chat starts or resumes, BEFORE agy opens it. WHY a hard wait limit: a slow or wedged import must
   * never hold a chat back. On the limit the chat starts anyway, the import keeps running, and the note is saved so the next
   * start retries (the state's hash stays unmatched). Never rejects.
   */
  async beforeChat(waitMs = 8000): Promise<SkillsSyncResult | { ran: false; reason: 'timeout' }> {
    // WHY the first chat creates the state file even when nothing could run: that is what turns on keeping skills current.
    // WHY only once agy is found: a computer without Antigravity never gets the file, so nothing is ever kept current for it.
    if (!(await this.opts.resolveAgy().catch(() => null /* benign: a failed lookup means no agy; the chat's own start reports it */))) return { ran: false, reason: 'no-agy' };
    await this.markUsed();
    const result = await atMost(this.sync(), waitMs);
    if (!result) this.opts.log?.('antigravity skills sync is still running; the chat starts without waiting', { waitMs });
    return result ?? { ran: false, reason: 'timeout' };
  }

  /** Skills changed in Claude Code. Does nothing at all until an Antigravity chat has ever started (so it never creates ~/.gemini). */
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

  // ── one sync ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Bring agy's plugins in line with Claude's enabled ones. Concurrent calls share the run in flight (a change that lands
   * meanwhile queues exactly one more run, which finds the hash unchanged and spawns nothing if the first already caught it).
   */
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
    // WHY one deadline over the whole sync: each command may take its own limit, and a sync runs many in a row (import, each
    // staged plugin, each uninstall) - without this a wedged agy could be waited on for minutes, command after command.
    const remaining = this.deadlineAt - this.now();
    if (remaining <= 0) return { code: 1, stdout: '', stderr: 'timed out: the whole sync ran past its time limit' };
    const env = buildAgyEnv(this.opts.parentEnv ?? process.env);
    return this.run(program, [...(this.opts.argsPrefix ?? []), ...args], env, this.home, Math.min(this.opts.commandTimeoutMs ?? 20_000, remaining));
  }

  private async doSync(): Promise<SkillsSyncResult> {
    const agy = await this.opts.resolveAgy();
    if (!agy) return { ran: false, reason: 'no-agy' };
    const enabled = await readEnabledPlugins(path.join(this.home, '.claude'));
    // WHY nothing happens when settings.json cannot be read: "unreadable" must never look like "everything was disabled".
    if (!enabled) return { ran: false, reason: 'settings-unreadable' };
    const hash = await computeSkillsHash(enabled);
    const state = await this.readState();
    if (state && state.hash === hash && !state.lastError) return { ran: false, reason: 'unchanged' };
    // WHY the same fingerprint only: a change in Claude's plugins is a new situation and retries at once.
    if (state?.failedAt && state.failedHash === hash && this.now() - state.failedAt < FAILURE_BACKOFF_MS) return { ran: false, reason: 'backoff' };
    // WHY --force whenever the fingerprint moved (or on the first import): a plain import SKIPS plugins agy already has,
    // so an edited or upgraded plugin would never reach it. --force re-copies and leaves no duplicates (measured).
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
    // WHY swept first: a crash or a killed run mid-copy leaves its random scratch folder behind; nothing else would ever remove it.
    await sweepStaging(this.opts.youcodedDir);
    // WHY read before importing: a name that is already there (the person's own import, or one from before YouCoded kept a record) is not
    // claimed even though our --force import prints it as [ok]; only a name our import brings in becomes ours.
    const beforeTimes = await this.manifestTimes();
    const before = beforeTimes ? new Set(beforeTimes.keys()) : null;
    // WHY earlier runs' pending names are claimed here: they were saved just before an import whose run never reached its end (quit, crash,
    // failed write) or belong to another app process (both share ~/.youcoded). Present AND imported within the time window after the entry
    // was saved (agy's own importedAt) = that import brought it in; imported later (the person, by hand, after the app quit before importing
    // it) = theirs, and the entry is dropped. A name absent after the window never arrived; dropped too. Others are left for their run.
    const staleAfter = 2 * (this.opts.deadlineMs ?? 90_000);
    const settled = new Set<string>();
    const claimed = new Set<string>();
    for (const p of state?.pending ?? []) {
      if (beforeTimes?.has(p.name)) { if (importedInWindow(beforeTimes.get(p.name)!, p.at, staleAfter)) claimed.add(p.name); settled.add(pendingKey(p)); }
      else if (this.now() - p.at > staleAfter) settled.add(pendingKey(p));
    }
    // WHY saved before importing, and no import when it cannot be: see AgyImportState.pending. Unknown manifest = nothing to claim, nothing saved.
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
    // WHY (final review M5): --force re-copies over whatever agy already has under a name. A name agy already had that YouCoded's record
    // does not hold is the person's own (imported or made by hand), and must not be overwritten: the bulk import then runs without
    // --force (agy skips names it already has), and YouCoded's own plugins are re-copied one by one instead.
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
      // WHY skipped, not failed: with no manifest there is nothing to import, and retrying cannot change that.
      if (!plugin.rootManifest) { skippedBy.set(plugin.name, 'It has no plugin.json, so Antigravity cannot import it.'); continue; }
      if (useForce && theirs(plugin)) continue; // the person's own, noted above
      const staged = await this.importStaged(agy, plugin, useForce);
      if ('skip' in staged) skippedBy.set(plugin.name, staged.skip); else take(staged, plugin.name);
    }
    // WHY a record kept only for names still present: one the person uninstalled is forgotten once a sync sees it gone (limits: AgyImportState.ours).
    // A state from before this record existed has none: nothing is claimed for it (never delete what we cannot prove we added).
    const ours = new Set([...(state?.ours ?? []).filter((name) => !before || before.has(name)), ...claimed]);
    // WHY from the manifest and not agy's printed lines: a run stopped at its time limit after agy wrote the manifest but before it printed
    // would otherwise clear its own pending entries and claim nothing. Same importedAt rule as above.
    const afterTimes = await this.manifestTimes();
    for (const p of mine) { const t = afterTimes?.get(p.name); if (t !== undefined && importedInWindow(t, p.at, staleAfter)) ours.add(p.name); }
    const removed = failures.length ? [] : await this.removeStale(agy, enabled, ours, failures);
    for (const name of removed) ours.delete(name);
    const notConverted = await this.findNotConverted(enabled, warningsBy, skippedBy);
    const next: AgyImportState = {
      // WHY the old hash on failure: the same fingerprint must be retried next time, not recorded as done.
      hash: failures.length ? '' : hash,
      importedAt: this.now(), imported: [...imported].sort(), ours: [...ours].sort(), notConverted,
      ...(failures.length ? { lastError: failures.join('; ').slice(0, 500), failedAt: this.now(), failedHash: hash } : {}),
    };
    // WHY merged with what is on disk now, not written over it: another app process may have saved its own pending names or claims meanwhile.
    // Only the pending entries this run settled are cleared; the record keeps only names still in the manifest.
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

  // ── plugins the importer cannot see ───────────────────────────────────────────────────────────────────────────────
  /**
   * A plugin with only a root plugin.json (the YouCoded marketplace layout) is invisible to `import claude`. Rather than write
   * into Claude Code's own plugin folder (Claude Code owns it; a change there would reach people who never use Antigravity),
   * copy it to a scratch folder of ours, add `.claude-plugin/plugin.json` there, import that by path, then delete the copy.
   * Symlinks are followed only when they stay inside the plugin (agy refuses a link out of the folder it imports, and we must
   * not carry ~/.ssh into ~/.gemini); the copy is capped in bytes and entries (skills-staging.ts).
   */
  private async importStaged(agy: string, plugin: EnabledPlugin, force: boolean): Promise<RunOutcome | { skip: string }> {
    // WHY refused before anything touches the disk: the name comes from Claude's settings file and becomes a folder name.
    if (!SAFE_PLUGIN_NAME.test(plugin.name)) return { skip: 'Its name cannot be used as a folder name, so it was not copied to Antigravity.' };
    let stage: Stage | null = null;
    try {
      stage = await createStage(this.opts.youcodedDir, plugin.name);
      await copyPluginSafely(plugin.installPath!, stage.dir);
      await fs.promises.mkdir(path.join(stage.dir, '.claude-plugin'), { recursive: true });
      await fs.promises.copyFile(path.join(stage.dir, 'plugin.json'), path.join(stage.dir, '.claude-plugin', 'plugin.json'));
      return await this.agyCommand(agy, ['plugin', 'import', stage.dir, ...(force ? ['--force'] : [])]);
    } catch (error) {
      // WHY a note and not a failure: too big stays too big; retrying it on every chat start would only repeat the copy.
      if (error instanceof StageLimitError) return { skip: error.message };
      return { code: 1, stdout: '', stderr: `could not stage ${plugin.name}: ${String(error)}` };
    } finally {
      if (stage) await removeStage(this.opts.youcodedDir, stage.holder);
    }
  }

  // ── removals ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The `imports` list of agy's own import manifest (names, sources and import times only, nothing else under ~/.gemini); [] when there is none, null when unreadable. */
  private async readManifest(): Promise<Array<{ name?: unknown; source?: unknown; importedAt?: unknown }> | null> {
    let raw: string;
    try { raw = await fs.promises.readFile(path.join(this.home, '.gemini', 'config', 'import_manifest.json'), 'utf8'); }
    catch (error) { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? [] : null; /* benign: no manifest = nothing was ever imported */ }
    try { const imports = JSON.parse(raw)?.imports; return Array.isArray(imports) ? imports : null; } catch { return null; /* benign: torn = unknown, nothing is claimed */ }
  }

  /** The names in agy's manifest, or null when it cannot be read (then nothing new is claimed as ours this run). */
  private async manifestNames(): Promise<Set<string> | null> {
    const times = await this.manifestTimes();
    return times ? new Set(times.keys()) : null;
  }

  /** Each manifest name with its `importedAt` in ms (NaN when missing or unreadable), or null when the manifest cannot be read. */
  private async manifestTimes(): Promise<Map<string, number> | null> {
    const imports = await this.readManifest();
    return imports ? new Map(imports.flatMap((e) => (typeof e?.name === 'string' ? [[e.name, typeof e.importedAt === 'string' ? Date.parse(e.importedAt) : NaN] as const] : []))) : null;
  }

  /**
   * The importer never removes, so a plugin disabled or deleted in Claude Code would stay in Antigravity for ever. Uninstall each
   * manifest entry that YouCoded itself added (`ours`, see AgyImportState) and Claude no longer has enabled. An entry from any other
   * source, or one the person imported by hand, is never touched.
   */
  private async removeStale(agy: string, enabled: EnabledPlugin[], ours: Set<string>, failures: string[]): Promise<string[]> {
    const keep = new Set<string>();
    for (const p of enabled) { keep.add(p.name); if (p.manifestName) keep.add(p.manifestName); }
    const imports = await this.readManifest();
    if (!imports) return [];
    const removed: string[] = [];
    for (const entry of imports) {
      if (entry?.source !== 'claude-code' || typeof entry.name !== 'string' || keep.has(entry.name) || !ours.has(entry.name)) continue;
      // WHY the name check: it becomes an argument; a manifest we do not fully trust must not smuggle in an option.
      if (!SAFE_PLUGIN_NAME.test(entry.name)) continue;
      const r = await this.agyCommand(agy, ['plugin', 'uninstall', entry.name]);
      if (r.code === 0) removed.push(entry.name); else failures.push(`uninstall ${entry.name}: ${firstLine(r)}`);
    }
    return removed;
  }

  // ── what did not come across ──────────────────────────────────────────────────────────────────────────────────────
  /**
   * Skills that arrive in Antigravity but may not work as written. Sources: the importer's own warnings (a legacy SSE MCP
   * server is skipped), Claude-only tool names in a skill or command, and skill text longer than agy loads.
   * WHY not `agy plugin validate --json`: it spawns once per plugin and warns "unknown field provides" on every YouCoded
   * plugin (noise), while its one useful finding — a body longer than 24000 bytes is cut — is a size check we do ourselves.
   */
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

  /** Read the state on disk now, change it, write it back. WHY read again: the state read at the start of the run may be stale (see pending). */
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

/** Every skills/<name>/SKILL.md and commands/<name>.md of one plugin (bounded; one level, as Claude Code lays them out). */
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
