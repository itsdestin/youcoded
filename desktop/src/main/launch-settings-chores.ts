import path from 'path';
import { createRequire } from 'module';
import { mutateSettings, type MutateSettingsResult } from './claude-settings';
import { reconcileHooksInto, type ReconcileHooksResult } from './hook-reconciler';
import { applyPromptSuggestionDisabled, type EnforcePromptSuggestionResult } from './disable-prompt-suggestion';
import { seedCleanupPeriodInto, type SeedRetentionResult } from './retention-default';
import { seedTuiFullscreenInto, type SeedTuiResult } from './tui-fullscreen-default';

// The launch chores that edit ~/.claude/settings.json: install-hooks in one locked cycle, the other three
// in a second. They cannot merge: legacy-cleanup.ts and the hook relay start run between, and order matters
// (install-hooks wins the relay entries; the reconciler must see the old clone already gone).

// Plain CommonJS under scripts/ (packaged as-is), resolved relative to dist/main.
const installHooksScript = path.join(__dirname, '../../scripts/install-hooks.js');

interface InstallHooksModule {
  isWorktreeSource(): boolean;
  stageHookScripts(opts: { stamp: string }): { hookDir: string; copied: boolean };
  applyAppHooks(settings: Record<string, unknown>, hookDir: string): { repaired: number };
  deployAutoTitleInstruction(): void;
}

function loadInstallHooks(): InstallHooksModule {
  return createRequire(__filename)(installHooksScript) as InstallHooksModule;
}

export interface InstallHooksChoreResult extends Omit<MutateSettingsResult, 'repaired'> {
  /** The hook scripts were copied into the stable dir (stamp mismatch or first launch). */
  copied: boolean;
  /** App-owned entries whose command pointed elsewhere and were repaired. */
  repaired: number;
  /** settings.json did not parse and was backed up to `backupPath` before the
   *  fresh write (claude-settings.ts's rule) — a different repair from the one above. */
  repairedFile?: MutateSettingsResult['repaired'];
  /** Skipped entirely: the bundled scripts live inside a dev worktree. */
  skippedWorktree?: boolean;
}

/** Stage the app's hook scripts (skipped when this build already staged them)
 *  and point settings.json's app-owned hooks at them — one locked cycle. */
export async function runInstallHooksChore(build: { version: string; packaged: boolean },
  opts: { lockWaitMs?: number } = {}): Promise<InstallHooksChoreResult> {
  const ih = loadInstallHooks();
  if (ih.isWorktreeSource()) return { written: false, copied: false, repaired: 0, skippedWorktree: true };
  const { hookDir, copied } = ih.stageHookScripts({ stamp: `${build.version}|${build.packaged ? 'packaged' : 'dev'}` });
  launchHookDir = hookDir;
  let repaired = 0;
  const { repaired: repairedFile, ...r } = await mutateSettings((settings) => { repaired = ih.applyAppHooks(settings, hookDir).repaired; }, opts);
  ih.deployAutoTitleInstruction();
  return { ...r, copied, repaired, ...(repairedFile ? { repairedFile } : {}) };
}

// Where this launch staged the hook scripts, for the background retry below.
let launchHookDir: string | undefined;

/** Retry only the locked settings.json write. Staging and the CLAUDE.md step already ran, and both block
 *  on file calls, which a timer after the window is up must never reach. */
async function retryAppHookEntries(opts: { lockWaitMs: number }): Promise<{ refused?: 'locked' }> {
  const hookDir = launchHookDir;
  if (!hookDir) return {};   // launch never staged (dev worktree): it wrote nothing to retry
  const ih = loadInstallHooks();
  return mutateSettings((settings) => { ih.applyAppHooks(settings, hookDir); }, opts);
}

export interface SettingsChoresResult extends MutateSettingsResult {
  hooks: ReconcileHooksResult;
  promptSuggestion: EnforcePromptSuggestionResult;
  retention: SeedRetentionResult;
  /** Phone only: fullscreen display mode seeded when absent (tui-fullscreen-default.ts). */
  tui: SeedTuiResult;
}

/** Plugin-hook reconcile, prompt-suggestion off, retention default: three
 *  callbacks, one locked cycle, in that order. */
export async function runSettingsChores({ phone = false, lockWaitMs }: { phone?: boolean; lockWaitMs?: number } = {}): Promise<SettingsChoresResult> {
  let hooks: ReconcileHooksResult = { added: 0, updatedPath: 0, updatedTimeout: 0, pruned: 0, manifestCount: 0 };
  let promptSuggestion: EnforcePromptSuggestionResult = { changed: false, prior: undefined };
  let retention: SeedRetentionResult = { changed: false, effective: undefined };
  let tui: SeedTuiResult = { changed: false, effective: undefined };
  const r = await mutateSettings((settings) => {
    hooks = reconcileHooksInto(settings);
    promptSuggestion = applyPromptSuggestionDisabled(settings);
    retention = seedCleanupPeriodInto(settings);
    // Same locked write.
    if (phone) tui = seedTuiFullscreenInto(settings);
  }, { lockWaitMs });
  if (r.refused) {
    // Nothing landed, so report each chore as unchanged, reconciler counts included (main.ts logs them).
    // A repaired file is different: everything did land, and `r.repaired` names the backup.
    hooks = { added: 0, updatedPath: 0, updatedTimeout: 0, pruned: 0, manifestCount: hooks.manifestCount };
    promptSuggestion = { changed: false, prior: promptSuggestion.prior };
    retention = { changed: false, effective: undefined };
    tui = { changed: false, effective: undefined };
  }
  return { ...r, hooks, promptSuggestion, retention, tui };
}

// The launch chores are awaited before the window exists, so their lock wait stays short. If refused,
// ONE background retry waits longer, install-hooks first then the chores. Logged only.
export const SETTINGS_RETRY_DELAY_MS = 5_000;
export const SETTINGS_RETRY_LOCK_WAIT_MS = 10_000;

export interface LockedSettingsRetryDeps {
  runInstallHooks: (opts: { lockWaitMs: number }) => Promise<{ refused?: 'locked' }>;
  runChores: (opts: { lockWaitMs: number }) => Promise<{ refused?: 'locked' }>;
  log: (level: 'INFO' | 'WARN', message: string, data?: Record<string, unknown>) => void;
}

/** Schedules the single retry; returns null (nothing scheduled) unless a launch
 *  chore was refused for the lock. Never throws, never blocks the caller. */
export function scheduleLockedSettingsRetry(
  launch: { installLocked: boolean; choresLocked: boolean },
  deps: LockedSettingsRetryDeps,
  delayMs = SETTINGS_RETRY_DELAY_MS,
): Promise<void> | null {
  if (!launch.installLocked && !launch.choresLocked) return null;
  // unref: a pending retry must never keep a quitting process alive.
  return new Promise<void>((resolve) => { (setTimeout(resolve, delayMs) as unknown as { unref?: () => void }).unref?.(); }).then(async () => {
    const opts = { lockWaitMs: SETTINGS_RETRY_LOCK_WAIT_MS };
    try {
      if (launch.installLocked) {
        const r = await deps.runInstallHooks(opts);
        deps.log(r.refused ? 'WARN' : 'INFO', r.refused ? 'Hook entries still not written after a second, longer wait' : 'Hook entries written on the second try', {});
        if (r.refused) return;
      }
      const c = await deps.runChores(opts);
      deps.log(c.refused ? 'WARN' : 'INFO', c.refused ? 'Settings chores still not written after a second, longer wait' : 'Settings chores written on the second try', {});
    } catch (e) {
      deps.log('WARN', 'Settings retry failed', { error: String(e) });
    }
  });
}

/** The launch wiring (main.ts, headless-boot.ts): the retry with the real
 *  chores. Fire-and-forget — it must never hold launch back. */
export function startLaunchSettingsRetry(launch: { installLocked: boolean; choresLocked: boolean },
  log: LockedSettingsRetryDeps['log'], phone = false): void {
  void scheduleLockedSettingsRetry(launch, {
    runInstallHooks: retryAppHookEntries,
    // Phone carried through: its chores also set Claude Code's fullscreen default.
    runChores: (o) => runSettingsChores({ ...o, phone }),
    log,
  });
}
