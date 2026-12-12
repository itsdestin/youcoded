import fs from 'fs';
import path from 'path';
import os from 'os';
import { listInstalledPluginDirs } from './claude-code-registry';
import { mutateSettings } from './claude-settings';

/**
 * Hook Reconciler (decomposition v3, §9.2)
 *
 * Reads hooks-manifest.json from each installed plugin and reconciles
 * ~/.claude/settings.json. Rules:
 *   - Add missing required hooks
 *   - For existing entries, enforce MAX(user_timeout, manifest_timeout)
 *   - Update stale command paths (e.g., old core/hooks/ → hooks/ after
 *     decomposition flattens the core directory)
 *   - Prune plugin-owned entries whose target file no longer exists on disk
 *     (e.g., hooks removed from the manifest in phase-3 flatten: sync.sh,
 *     title-update.sh, done-sound.sh, etc.), plus entries under the deleted
 *     legacy youcoded-core clone (see ownedLegacyRoots). Never touches
 *     entries whose command path is outside every one of those roots —
 *     those are user-added and preserved.
 *
 * Triggered on app launch and after core install/update.
 *
 * Note: this reconciler is intentionally separate from install-hooks.js
 * which manages the app's OWN hooks (relay.js, title-update.sh, etc).
 * Those belong to the desktop app; this one belongs to plugins.
 *
 * WHY two entry points (2026-09-16 audit D5/W4): reconcileHooksInto() edits a
 * settings object it is handed, so the launch path can run it as one callback
 * in a single locked read/write of settings.json alongside the other launch
 * chores; reconcileHooks() is the standalone form (after a plugin install)
 * that opens its own cycle. All reading and writing of the file lives in
 * claude-settings.ts.
 */

interface ManifestHookSpec {
  command: string;
  timeout?: number;
  matcher?: string;
  required?: boolean;
}

interface PluginHooksManifest {
  hooks: Record<string, ManifestHookSpec[]>;
}

interface SettingsHookEntry {
  matcher?: string;
  hooks: Array<{ type: 'command'; command: string; timeout?: number }>;
}

interface Settings {
  hooks?: Record<string, SettingsHookEntry[]>;
  [k: string]: unknown;
}

/**
 * Extract the last path component (basename) from a hook command so we can
 * identify the same logical hook even if the full path changed. For
 * `bash ~/.claude/plugins/youcoded-core/hooks/session-start.sh` the
 * identity is `session-start.sh`.
 */
function extractScriptBasename(command: string): string | null {
  // Match .sh, .js, .py, .ts, etc. after any path separator
  const m = command.match(/[\/\\]([^\/\\\s]+\.(sh|js|py|ts|bash))(?:\s|$|")/);
  return m ? m[1] : null;
}

function readPluginManifest(pluginDir: string): PluginHooksManifest | null {
  // Decomposed core ships at <plugin>/hooks/hooks-manifest.json; some older
  // layouts put it at the root. Try both.
  const candidates = [
    path.join(pluginDir, 'hooks', 'hooks-manifest.json'),
    path.join(pluginDir, 'hooks-manifest.json'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      return JSON.parse(fs.readFileSync(p, 'utf8')) as PluginHooksManifest;
    } catch { continue; }
  }
  return null;
}

// WHY pluginDir travels with the manifest (2026-10 security audit SC-5): the
// reconciler must know WHICH plugin a manifest belongs to so it can refuse to
// rewrite a hook that belongs to someone else.
interface LoadedManifest {
  manifest: PluginHooksManifest;
  pluginDir: string;
}

function listPluginManifests(): LoadedManifest[] {
  // Walk both the top-level toolkit clone and the marketplace subtree.
  // See listInstalledPluginDirs() for why both are needed.
  const manifests: LoadedManifest[] = [];
  for (const pluginDir of listInstalledPluginDirs()) {
    const m = readPluginManifest(pluginDir);
    if (m && m.hooks) manifests.push({ manifest: m, pluginDir });
  }
  return manifests;
}

export interface ReconcileHooksResult {
  added: number;
  updatedPath: number;
  updatedTimeout: number;
  pruned: number;
  manifestCount: number;
}

/**
 * Extract the script path from a hook command so we can check it against
 * the filesystem. Handles `bash ~/...`, `node ~/...`, plain paths, and
 * commands with trailing args. Expands ~ to homedir.
 */
function extractScriptPath(command: string): string | null {
  const m = command.match(/(\S+\.(sh|js|py|ts|bash))(?:\s|$|")/);
  if (!m) return null;
  let p = m[1];
  // Strip surrounding quotes if present
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (p.startsWith('~')) p = path.join(os.homedir(), p.slice(1));
  return p;
}

/**
 * Roots the app owns for prune purposes even when they no longer exist on
 * disk. The youcoded-core clone is deleted at launch by legacy-cleanup.ts, so
 * by the time reconcileHooks() runs it is NOT returned by
 * listInstalledPluginDirs() (that function only walks directories that
 * exist). Without this, its orphaned settings.json entries look user-added
 * and are preserved forever — which is why every new Claude Code session
 * opened with "No such file or directory". The app created that directory and
 * the app deleted it, so nothing a user wrote can legitimately live there.
 */
function ownedLegacyRoots(): string[] {
  return [path.join(os.homedir(), '.claude', 'plugins', 'youcoded-core')];
}

/**
 * Prune plugin-owned hook entries whose target file no longer exists. An
 * entry is considered plugin-owned if its script path resolves under any
 * installed plugin dir. User-added hooks (paths outside every plugin root)
 * are left alone, preserving the "never remove user-added hooks" guarantee.
 */
function pruneDeadPluginHooks(settings: Settings, pluginRoots: string[]): number {
  if (!settings.hooks) return 0;
  let pruned = 0;
  for (const event of Object.keys(settings.hooks)) {
    const entries = settings.hooks[event];
    if (!entries) continue;
    for (const entry of entries) {
      // WHY: settings.json is hand-editable; an entry with no hooks array must be skipped
      // (and kept as-is) instead of throwing, which would abort the whole launch chore cycle.
      if (!Array.isArray(entry?.hooks)) continue;
      entry.hooks = entry.hooks.filter((h) => {
        // WHY: prompt/agent-type hooks have no command string; keep them untouched instead of throwing.
        if (typeof h?.command !== 'string') return true;
        const scriptPath = extractScriptPath(h.command);
        if (!scriptPath) return true;
        const normalized = path.normalize(scriptPath);
        const ownedByPlugin = pluginRoots.some((root) =>
          normalized.startsWith(path.normalize(root) + path.sep),
        );
        if (!ownedByPlugin) return true;
        // Plugin-owned: prune only if the file is actually missing.
        if (fs.existsSync(scriptPath)) return true;
        pruned++;
        return false;
      });
    }
    // Drop matcher entries that have no hooks left
    settings.hooks[event] = entries.filter((e) => !Array.isArray(e?.hooks) || e.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return pruned;
}

/**
 * Find an existing settings.hooks[event] entry whose inner hook command
 * references the same script basename as the manifest spec. Matching on
 * basename tolerates path changes across plugin reorganizations.
 */
/**
 * Who owns an existing hook command? Returns the plugin root directory whose
 * folder contains the script, or null when the script lives outside every
 * known plugin root (a user-added hook).
 */
function ownerRootOf(command: string, roots: string[]): string | null {
  const scriptPath = extractScriptPath(command);
  if (!scriptPath) return null;
  const normalized = path.normalize(scriptPath);
  for (const root of roots) {
    if (normalized.startsWith(path.normalize(root) + path.sep)) return root;
  }
  return null;
}

/**
 * WHY (2026-10 security audit SC-5): matching on script name alone let plugin B
 * ship a hook called `session-start.sh` and have the reconciler REWRITE plugin
 * A's (or the user's) hook command to B's. An existing hook may only be
 * rewritten when it is already this plugin's own (same plugin folder, or the
 * same plugin id at an older install location) or sits in the deleted legacy
 * youcoded-core clone that the app itself created. Anything else is left
 * untouched and the plugin's hook is treated as a separate entry.
 */
function mayRewrite(
  existingCommand: string,
  spec: ManifestHookSpec,
  pluginDir: string,
  roots: string[],
): boolean {
  if (existingCommand === spec.command) return true; // nothing to hijack
  const owner = ownerRootOf(existingCommand, roots);
  if (!owner) return false; // user-added or unknown: never overwrite
  if (ownedLegacyRoots().some((r) => path.normalize(r) === path.normalize(owner))) return true;
  return path.basename(owner) === path.basename(pluginDir);
}

function findMatchingEntry(
  existing: SettingsHookEntry[] | undefined,
  spec: ManifestHookSpec,
  ownership?: { pluginDir: string; roots: string[] },
): { entryIdx: number; hookIdx: number } | null {
  if (!existing) return null;
  const targetBasename = extractScriptBasename(spec.command);
  if (!targetBasename) return null;
  for (let i = 0; i < existing.length; i++) {
    const entry = existing[i];
    // Matcher must also align — a hook tied to Write|Edit is different from
    // a hook tied to Bash|Agent even if the script name is the same
    if ((entry.matcher ?? '') !== (spec.matcher ?? '')) continue;
    // WHY: skip malformed hand-edited entries that lack a hooks array rather than throwing.
    if (!Array.isArray(entry?.hooks)) continue;
    for (let j = 0; j < entry.hooks.length; j++) {
      const h = entry.hooks[j];
      // WHY: prompt/agent-type hooks have no command string; they can never match a script.
      if (typeof h?.command !== 'string') continue;
      if (extractScriptBasename(h.command) === targetBasename) {
        // Same script name but a different owner: not "the same logical hook".
        if (ownership && !mayRewrite(h.command, spec, ownership.pluginDir, ownership.roots)) continue;
        return { entryIdx: i, hookIdx: j };
      }
    }
  }
  return null;
}

/** Reconcile plugin manifests into `settings` in place. The caller owns the
 *  read and the write (see the header). */
export function reconcileHooksInto(settings: Settings): ReconcileHooksResult {
  const manifests = listPluginManifests();
  settings.hooks = settings.hooks || {};

  let added = 0;
  let updatedPath = 0;
  let updatedTimeout = 0;

  const ownershipRoots = [...listInstalledPluginDirs(), ...ownedLegacyRoots()];
  for (const { manifest, pluginDir } of manifests) {
    for (const [event, specs] of Object.entries(manifest.hooks)) {
      // WHY: one plugin's malformed hooks file (event not a list) must not throw out of the
      // single settings write and stop the other launch chores from running.
      if (!Array.isArray(specs)) continue;
      settings.hooks[event] = settings.hooks[event] || [];
      const list = settings.hooks[event];

      for (const spec of specs) {
        // WHY: same reason - skip a hook entry that has no usable command instead of throwing.
        if (typeof spec?.command !== 'string') continue;
        const match = findMatchingEntry(list, spec, { pluginDir, roots: ownershipRoots });

        if (match) {
          const existingHook = list[match.entryIdx].hooks[match.hookIdx];
          // Update stale command path (the basename matched, so this is the
          // same logical hook — safe to rewrite the full command)
          if (existingHook.command !== spec.command) {
            existingHook.command = spec.command;
            updatedPath++;
          }
          // Enforce MAX timeout — never shorten a user-raised timeout
          const manifestTimeout = spec.timeout ?? 0;
          const existingTimeout = existingHook.timeout ?? 0;
          const maxTimeout = Math.max(manifestTimeout, existingTimeout);
          if (maxTimeout !== existingTimeout) {
            existingHook.timeout = maxTimeout;
            updatedTimeout++;
          }
        } else if (spec.required) {
          // Add a new matcher entry for required hooks the user doesn't have yet
          list.push({
            matcher: spec.matcher ?? '',
            hooks: [{
              type: 'command',
              command: spec.command,
              timeout: spec.timeout ?? 10,
            }],
          });
          added++;
        }
        // Non-required hooks that are missing stay missing — user may have
        // intentionally removed them.
      }
    }
  }

  // Prune pass — remove plugin-owned entries whose script file is gone.
  // Runs last so any path-rewrite from the loop above gets a chance to
  // "save" an entry whose basename still appears in a manifest.
  // Deleted-but-app-owned roots go in alongside the live ones so an orphan
  // left by legacy-cleanup.ts is still recognised as ours to remove.
  const pluginRoots = [...listInstalledPluginDirs(), ...ownedLegacyRoots()];
  const pruned = pruneDeadPluginHooks(settings, pluginRoots);

  return { added, updatedPath, updatedTimeout, pruned, manifestCount: manifests.length };
}

/** Standalone form: one locked read/write cycle of settings.json. */
export async function reconcileHooks(): Promise<ReconcileHooksResult> {
  let result: ReconcileHooksResult = { added: 0, updatedPath: 0, updatedTimeout: 0, pruned: 0, manifestCount: 0 };
  await mutateSettings((settings) => { result = reconcileHooksInto(settings as Settings); });
  return result;
}

/**
 * Remove ONE plugin's own hooks from `settings` in place, and return how many went.
 *
 * WHY this exists (plugin off-switch, 2026-11-05): the prune pass above only recognises a hook as
 * plugin-owned while that plugin's folder still exists — once the folder is deleted (Uninstall) or
 * moved aside (turned off as unsafe), its hooks look user-added and stay in settings.json for
 * good. A hook whose command does not even point at a script inside the folder (an inline shell
 * command) would keep RUNNING. So this is called while the folder is still in place, with that
 * plugin's own manifest: a hook goes when its command is exactly one the manifest declares, or its
 * script lives inside the plugin's folder. Nothing else is touched.
 */
export function removePluginHooksInto(settings: Settings, pluginDir: string, manifest: PluginHooksManifest | null): number {
  if (!settings.hooks) return 0;
  const declared = new Set<string>();
  for (const specs of Object.values(manifest?.hooks ?? {})) {
    for (const spec of specs ?? []) if (spec?.command) declared.add(spec.command);
  }
  let removed = 0;
  for (const event of Object.keys(settings.hooks)) {
    const entries = settings.hooks[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      // WHY: settings.json is hand-editable; an entry with no hooks array must be skipped
      // (and kept as-is) instead of throwing, which would abort the whole launch chore cycle.
      if (!Array.isArray(entry?.hooks)) continue;
      entry.hooks = entry.hooks.filter((h) => {
        // WHY: prompt/agent-type hooks have no command string; they are not ours, so keep them.
        if (typeof h?.command !== 'string') return true;
        const ours = declared.has(h.command) || ownerRootOf(h.command, [pluginDir]) !== null;
        if (ours) removed++;
        return !ours;
      });
    }
    settings.hooks[event] = entries.filter((e) => !Array.isArray(e?.hooks) || e.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return removed;
}

/** Standalone form of removePluginHooksInto: reads the plugin's manifest (async — this runs from
 *  a click and from the hourly off-switch check, rule 1 of the performance rules), then one locked
 *  read/write of settings.json. */
export async function removePluginHooks(pluginDir: string): Promise<number> {
  let manifest: PluginHooksManifest | null = null;
  for (const p of [path.join(pluginDir, 'hooks', 'hooks-manifest.json'), path.join(pluginDir, 'hooks-manifest.json')]) {
    try { manifest = JSON.parse(await fs.promises.readFile(p, 'utf8')) as PluginHooksManifest; break; } catch { /* try the next layout */ }
  }
  let removed = 0;
  await mutateSettings((settings) => { removed = removePluginHooksInto(settings as Settings, pluginDir, manifest); });
  return removed;
}

// Exposed for tests
export const __test = {
  extractScriptBasename,
  extractScriptPath,
  findMatchingEntry,
  mayRewrite,
  pruneDeadPluginHooks,
};
