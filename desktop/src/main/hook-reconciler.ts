import fs from 'fs';
import path from 'path';
import os from 'os';
import { listInstalledPluginDirs } from './claude-code-registry';
import { mutateSettings } from './claude-settings';
import { pluginPathAliases } from './plugin-home';

/**
 * Reconciles each plugin's hooks-manifest.json into ~/.claude/settings.json: add missing
 * required hooks, MAX the timeouts, update stale paths, prune plugin-owned entries whose file is
 * gone (and ones under the deleted legacy youcoded-core clone). Hooks outside those roots are
 * user-added and preserved. The app's OWN hooks belong to install-hooks.js.
 * reconcileHooksInto() lets launch share one locked write (claude-settings.ts).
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
 * A hook's identity across path changes: `bash ~/.claude/plugins/youcoded-core/hooks/<name>.sh` → `<name>.sh`.
 */
function extractScriptBasename(command: string): string | null {
  const m = command.match(/[\/\\]([^\/\\\s]+\.(sh|js|py|ts|bash))(?:\s|$|")/);
  return m ? m[1] : null;
}

function readPluginManifest(pluginDir: string): PluginHooksManifest | null {
  // Some older plugin layouts put it at the root.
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

// pluginDir: so a manifest cannot rewrite another plugin's hook.
interface LoadedManifest {
  manifest: PluginHooksManifest;
  pluginDir: string;
}

function listPluginManifests(): LoadedManifest[] {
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

/** The script path in a hook command (`bash ~/x.sh args`), with ~ expanded. */
function extractScriptPath(command: string): string | null {
  // Quoted first: a home folder with a space ("C:\Users\John Smith") is only one path inside quotes.
  const m = command.match(/"([^"]+\.(?:sh|js|py|ts|bash))"|'([^']+\.(?:sh|js|py|ts|bash))'/)
    ?? command.match(/()()(\S+\.(?:sh|js|py|ts|bash))(?:\s|$|")/);
  if (!m) return null;
  let p = m[1] || m[2] || m[3];
  if (p.startsWith('~')) p = path.join(os.homedir(), p.slice(1));
  return p;
}

/**
 * Owned even when absent: legacy-cleanup.ts deletes the youcoded-core clone, and without this
 * its orphaned entries look user-added and error in every new Claude Code session.
 */
function ownedLegacyRoots(): string[] {
  return [path.join(os.homedir(), '.claude', 'plugins', 'youcoded-core')];
}

/** Prunes plugin-owned entries whose file is gone. Never removes user-added hooks. */
function pruneDeadPluginHooks(settings: Settings, pluginRoots: string[]): number {
  if (!settings.hooks) return 0;
  let pruned = 0;
  for (const event of Object.keys(settings.hooks)) {
    const entries = settings.hooks[event];
    if (!entries) continue;
    for (const entry of entries) {
      // settings.json is hand-editable: throwing here would abort the whole launch chore cycle.
      if (!Array.isArray(entry?.hooks)) continue;
      entry.hooks = entry.hooks.filter((h) => {
        // prompt/agent-type hooks have no command string.
        if (typeof h?.command !== 'string') return true;
        const scriptPath = extractScriptPath(h.command);
        if (!scriptPath) return true;
        const normalized = path.normalize(scriptPath);
        const ownedByPlugin = pluginRoots.some((root) =>
          normalized.startsWith(path.normalize(root) + path.sep),
        );
        if (!ownedByPlugin) return true;
        if (fs.existsSync(scriptPath)) return true;
        pruned++;
        return false;
      });
    }
    settings.hooks[event] = entries.filter((e) => !Array.isArray(e?.hooks) || e.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return pruned;
}

/** The plugin root containing the command's script, or null (a user-added hook). */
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
 * A same-named script is not enough to rewrite a hook: it must be this plugin's own (same plugin
 * id) or in the deleted legacy youcoded-core clone. Otherwise the two stay separate entries.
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
    // Same script under a different matcher is a different hook.
    if ((entry.matcher ?? '') !== (spec.matcher ?? '')) continue;
    if (!Array.isArray(entry?.hooks)) continue;
    for (let j = 0; j < entry.hooks.length; j++) {
      const h = entry.hooks[j];
      if (typeof h?.command !== 'string') continue;
      if (extractScriptBasename(h.command) === targetBasename) {
        if (ownership && !mayRewrite(h.command, spec, ownership.pluginDir, ownership.roots)) continue;
        return { entryIdx: i, hookIdx: j };
      }
    }
  }
  return null;
}

/** Edits `settings` in place; the caller owns the read and write. */
export function reconcileHooksInto(settings: Settings): ReconcileHooksResult {
  const manifests = listPluginManifests();
  settings.hooks = settings.hooks || {};

  let added = 0;
  let updatedPath = 0;
  let updatedTimeout = 0;

  // WHY aliases: hooks written before the plugins moved still name the old address.
  const ownershipRoots = [...listInstalledPluginDirs().flatMap(pluginPathAliases), ...ownedLegacyRoots()];
  for (const { manifest, pluginDir } of manifests) {
    for (const [event, specs] of Object.entries(manifest.hooks)) {
      // One plugin's malformed manifest must not stop the other launch chores.
      if (!Array.isArray(specs)) continue;
      settings.hooks[event] = settings.hooks[event] || [];
      const list = settings.hooks[event];

      for (const spec of specs) {
        if (typeof spec?.command !== 'string') continue;
        const match = findMatchingEntry(list, spec, { pluginDir, roots: ownershipRoots });

        if (match) {
          const existingHook = list[match.entryIdx].hooks[match.hookIdx];
          if (existingHook.command !== spec.command) {
            existingHook.command = spec.command;
            updatedPath++;
          }
          // Never shorten a user-raised timeout.
          const manifestTimeout = spec.timeout ?? 0;
          const existingTimeout = existingHook.timeout ?? 0;
          const maxTimeout = Math.max(manifestTimeout, existingTimeout);
          if (maxTimeout !== existingTimeout) {
            existingHook.timeout = maxTimeout;
            updatedTimeout++;
          }
        } else if (spec.required) {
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
        // Missing non-required hooks stay missing: the user may have removed them.
      }
    }
  }

  // Prune last, so a path rewrite above can save an entry first.
  const pluginRoots = [...listInstalledPluginDirs().flatMap(pluginPathAliases), ...ownedLegacyRoots()];
  const pruned = pruneDeadPluginHooks(settings, pluginRoots);

  return { added, updatedPath, updatedTimeout, pruned, manifestCount: manifests.length };
}

export async function reconcileHooks(): Promise<ReconcileHooksResult> {
  let result: ReconcileHooksResult = { added: 0, updatedPath: 0, updatedTimeout: 0, pruned: 0, manifestCount: 0 };
  await mutateSettings((settings) => { result = reconcileHooksInto(settings as Settings); });
  return result;
}

/**
 * Removes ONE plugin's hooks (declared in its manifest, or scripts in its folder). Call while
 * the folder is still in place: after removal they look user-added, and inline commands would
 * keep RUNNING.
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
      if (!Array.isArray(entry?.hooks)) continue;
      entry.hooks = entry.hooks.filter((h) => {
        if (typeof h?.command !== 'string') return true;
        const ours = declared.has(h.command) || ownerRootOf(h.command, pluginPathAliases(pluginDir)) !== null;
        if (ours) removed++;
        return !ours;
      });
    }
    settings.hooks[event] = entries.filter((e) => !Array.isArray(e?.hooks) || e.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return removed;
}

/** Async reads: this runs from a click and from the hourly off-switch check. */
export async function removePluginHooks(pluginDir: string): Promise<number> {
  let manifest: PluginHooksManifest | null = null;
  for (const p of [path.join(pluginDir, 'hooks', 'hooks-manifest.json'), path.join(pluginDir, 'hooks-manifest.json')]) {
    try { manifest = JSON.parse(await fs.promises.readFile(p, 'utf8')) as PluginHooksManifest; break; } catch { /* try the next layout */ }
  }
  let removed = 0;
  await mutateSettings((settings) => { removed = removePluginHooksInto(settings as Settings, pluginDir, manifest); });
  return removed;
}

export const __test = {
  extractScriptBasename,
  extractScriptPath,
  findMatchingEntry,
  mayRewrite,
  pruneDeadPluginHooks,
};
