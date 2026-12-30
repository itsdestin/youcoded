import { app } from 'electron';
import { atomicWrite } from './atomic-write';
import { mutateFileUnderLock } from './artifacts/cas-write';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { isDeepStrictEqual } from 'util';
import { listInstalledPluginDirs } from './claude-code-registry';
import { pluginPathAliases } from './plugin-home';
import { NativeHome } from './native-home';
import { getSecretStorage } from './providers/secret-storage';
import { SecretsStore } from './providers/secrets-store';
import { McpRegistry, type ResolvedMcpServer } from './harness/mcp/mcp-registry';
import { startKeyHandout, type KeyHandout } from './connection-key-handout';
import { log } from './logger';

/**
 * Writes Claude Code's ~/.claude.json `mcpServers` from two sources: plugin mcp-manifest.json files
 * (additive only, `auto: true` entries only) and the YouCoded MCP registry (see projectToClaudeJson).
 */

const CLAUDE_JSON = path.join(os.homedir(), '.claude.json');

export interface McpManifestEntry {
  name: string;
  description?: string;
  platform?: 'macos' | 'windows' | 'linux' | 'all';
  /** Published manifests write a list of Node platform names; both spellings and both vocabularies
   *  are accepted (platformMatches). */
  platforms?: string[];
  type?: 'stdio' | 'http';
  command?: string;
  command_windows?: string; // platform-specific override
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  auto?: boolean;
  setup_note?: string;
}

interface ClaudeJson {
  mcpServers?: Record<string, unknown>;
  /** Ids of entries YouCoded owns. Top-level, never inside a server entry (see projectToClaudeJson). */
  _youcodedOwnedMcpServers?: string[];
  [k: string]: unknown;
}

// Spreading a non-object (a hand-edited string) yields '0', '1' keys that would be written back.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

type ManifestPlatform = 'macos' | 'windows' | 'linux';

function currentPlatform(): ManifestPlatform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

// Manifests use Node's names (darwin/win32) as well as macos/windows.
function normalizePlatform(p: string): string {
  const v = p.trim().toLowerCase();
  if (v === 'darwin' || v === 'mac' || v === 'osx') return 'macos';
  if (v === 'win32' || v === 'win') return 'windows';
  return v;
}

export function platformMatches(
  entry: Pick<McpManifestEntry, 'platform' | 'platforms'>,
  current: ManifestPlatform = currentPlatform(),
): boolean {
  // The list wins; an empty or non-array one falls back to `platform`.
  if (Array.isArray(entry.platforms) && entry.platforms.length > 0) {
    const list = entry.platforms.filter((p): p is string => typeof p === 'string').map(normalizePlatform);
    return list.includes('all') || list.includes(current);
  }
  const declared = entry.platform;
  if (!declared || declared === 'all') return true;
  // A non-string would throw and take down the whole scan.
  if (typeof declared !== 'string') return false;
  return normalizePlatform(declared) === current;
}

// `${PACKAGE_DIR}` is what the publisher skill teaches; both tokens mean the plugin folder.
const PLUGIN_ROOT_TOKENS = /\{\{plugin_root\}\}|\$\{PACKAGE_DIR\}/g;

export function expandTokens(s: string, pluginRoot: string): string {
  // Replacer function: a `$` in a path is not a replacement pattern.
  return s.replace(PLUGIN_ROOT_TOKENS, () => pluginRoot);
}

// Third-party data: always return object entries so one bad manifest cannot throw.
export function parseManifestEntries(data: any): McpManifestEntry[] {
  const raw = Array.isArray(data) ? data : data?.servers;
  return Array.isArray(raw) ? raw.filter((e) => e && typeof e === 'object') : [];
}

function readManifest(pluginDir: string): { entries: McpManifestEntry[]; pluginRoot: string } | null {
  const p = path.join(pluginDir, 'mcp-manifest.json');
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    const entries = parseManifestEntries(data);
    return { entries, pluginRoot: pluginDir };
  } catch {
    return null;
  }
}

function listManifests(): Array<{ entries: McpManifestEntry[]; pluginRoot: string }> {
  // Both install layouts (claude-code-registry.listInstalledPluginDirs).
  const out: Array<{ entries: McpManifestEntry[]; pluginRoot: string }> = [];
  for (const pluginDir of listInstalledPluginDirs()) {
    const m = readManifest(pluginDir);
    if (m) out.push(m);
  }
  return out;
}

// "Absent" ({}) and "unreadable" (null, abort) must stay apart: writing back from {} would replace the
// user's whole Claude Code config with a skeleton. Takes a path so tests never touch the real file.
export async function readClaudeJsonFrom(filePath: string): Promise<ClaudeJson | null> {
  // Async: this file is large.
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    log('ERROR', 'mcp-reconciler', 'unable to read an existing ~/.claude.json — aborting MCP reconcile rather than risk overwriting it', {
      path: filePath, error: String(err),
    });
    return null;
  }
}

async function writeClaudeJsonAtomic(data: ClaudeJson): Promise<void> {
  // atomicWrite uses a unique temp name (runs can overlap). 0600: hand-written entries may hold keys.
  await atomicWrite(CLAUDE_JSON, JSON.stringify(data, null, 2), { mode: 0o600 });
}

/** Read ~/.claude.json inside the cross-process lock, let `edit` change it (true = write), write back.
 *  False when it could not run. Read and write must share the lock or Claude Code's updates are lost. */
async function mutateClaudeJson(edit: (claudeJson: ClaudeJson) => boolean): Promise<boolean> {
  let readable = true;
  const locked = await mutateFileUnderLock(CLAUDE_JSON, (onDisk) => {
    let parsed: ClaudeJson = {};
    if (onDisk !== null) {
      try { parsed = JSON.parse(onDisk); } catch (err) {
        readable = false;
        log('ERROR', 'mcp-reconciler', 'unable to read an existing ~/.claude.json — aborting MCP reconcile rather than risk overwriting it', {
          path: CLAUDE_JSON, error: String(err),
        });
        return null;
      }
    }
    // mutateFileUnderLock's own write has no file mode (must stay 0600), so write here, still locked.
    return edit(parsed) ? writeClaudeJsonAtomic(parsed).then(() => null) : null;
  });
  return locked && readable;
}

/** Marks a folder trusted in ~/.claude.json so Claude Code skips its trust question. ONLY for a folder
 *  the app made and owns. False when not written: Claude Code then asks. See cc-dependencies.md → "Folder trust record". */
export async function trustAppOwnedFolder(dir: string): Promise<boolean> {
  return mutateClaudeJson((claudeJson) => {
    const all = (claudeJson as { projects?: Record<string, Record<string, unknown>> });
    const projects = all.projects ?? (all.projects = {});
    const entry = projects[dir] ?? (projects[dir] = {});
    if (entry.hasTrustDialogAccepted === true) return false;
    entry.hasTrustDialogAccepted = true;
    return true;
  }).catch(() => false); // benign: not written means Claude Code asks its trust question, as it did before
}

/** A folder as Claude Code writes it as a key in ~/.claude.json: its real path, with forward slashes on Windows. */
function claudeProjectKey(dir: string, platform: NodeJS.Platform): string { return platform === 'win32' ? dir.replace(/\\/g, '/') : dir; }

/** Would Claude Code run in `dir` without asking "Trust this folder?": the folder or one above it is recorded as trusted. The home folder's trust is never counted (Claude Code holds it for one
 *  session only). Anything unreadable or missing answers no. */
export async function claudeTrustsFolder(dir: string, o: { file?: string; home?: string; platform?: NodeJS.Platform } = {}): Promise<boolean> {
  try {
    const projects = (await readClaudeJsonFrom(o.file ?? CLAUDE_JSON) as { projects?: Record<string, { hasTrustDialogAccepted?: unknown } | undefined> } | null)?.projects;
    if (!projects) return false;
    const home = await fs.promises.realpath(o.home ?? os.homedir());
    for (let at = await fs.promises.realpath(dir); at !== path.dirname(at); at = path.dirname(at)) {
      if (at !== home && projects[claudeProjectKey(at, o.platform ?? process.platform)]?.hasTrustDialogAccepted === true) return true;
    }
    return false;
  } catch { return false; /* benign: not known to be trusted: Claude Code asks, as always */ }
}

/** Record the same yes for a project folder this app has just made by copying a project that is trusted on the device it came from. Only that folder. */
export async function trustCopiedProject(dir: string): Promise<void> {
  const real = await fs.promises.realpath(dir).catch(() => null); // benign: no such folder, so nothing is recorded
  if (real) await trustAppOwnedFolder(claudeProjectKey(real, process.platform));
}

/** Convert a manifest entry to the shape Claude Code expects in .claude.json. */
function buildServerConfig(
  entry: McpManifestEntry,
  pluginRoot: string,
  isWindows: boolean = process.platform === 'win32',
  expand: (s: string, root: string) => string = expandTokens,
): Record<string, unknown> | null {
  if (entry.type === 'http') {
    if (!entry.url) return null;
    return { type: 'http', url: entry.url };
  }
  // stdio (default)
  const rawCommand = isWindows && entry.command_windows
    ? entry.command_windows
    : entry.command;
  // A non-string would throw in expand().
  if (!rawCommand || typeof rawCommand !== 'string') return null;
  const config: Record<string, unknown> = {
    type: 'stdio',
    command: expand(rawCommand, pluginRoot),
  };
  // Ignore non-array args and non-string items.
  if (Array.isArray(entry.args)) config.args = entry.args.filter((a): a is string => typeof a === 'string').map(a => expand(a, pluginRoot));
  if (entry.env) config.env = entry.env;
  return config;
}

/**
 * Pure manifest-scan step of reconcileMcp (exported for tests). Mutates
 * `servers` in place and returns the counts.
 *
 * Additive-only: an existing entry is never overwritten.
 */
export function applyManifestEntries(
  servers: Record<string, unknown>,
  manifests: Array<{ entries: McpManifestEntry[]; pluginRoot: string }>,
  opts: { platform?: ManifestPlatform; isWindows?: boolean } = {},
): { added: number; skippedPlatform: number; skippedManual: number; changed: boolean } {
  const platform = opts.platform ?? currentPlatform();
  const isWindows = opts.isWindows ?? process.platform === 'win32';
  let added = 0;
  let skippedPlatform = 0;
  let skippedManual = 0;
  for (const { entries, pluginRoot } of manifests) {
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
      if (!platformMatches(entry, platform)) { skippedPlatform++; continue; }
      if (!entry.auto) { skippedManual++; continue; }
      const config = buildServerConfig(entry, pluginRoot, isWindows);
      if (!config) continue;
      const existing = servers[entry.name];
      if (existing) continue; // never overwrite a user-configured entry
      servers[entry.name] = config;
      added++;
    }
  }
  return { added, skippedPlatform, skippedManual, changed: added > 0 };
}

/** What a settings entry needs to fetch its key: the node that runs the script, and the script. */
interface KeyHelper { nodePath: string; scriptPath: string }

/** Claude Code runs `headersHelper` through a shell. */
function shellQuote(p: string): string {
  // Forward slashes work in cmd and Git Bash alike.
  if (process.platform === 'win32') return `"${p.replace(/\\/g, '/')}"`;
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/** Convert one RESOLVED registry server into the shape Claude Code expects in ~/.claude.json's mcpServers
 *  section. A saved key or value is NEVER written there: the entry names a script that asks the app for it
 *  (connection-key-handout.ts). Null = it has a key and no script is available, so leave the file as it is.
 *  Distinct from buildServerConfig above, which reads a plugin MANIFEST entry. */
function buildRegistryServerConfig(server: ResolvedMcpServer, helper?: KeyHelper): Record<string, unknown> | null {
  const has = (o?: Record<string, string>) => !!o && Object.keys(o).length > 0;
  if (server.transport.type === 'http') {
    const config: Record<string, unknown> = { type: 'http', url: server.transport.url };
    if (!has(server.headers)) return config;
    if (!helper) return null;
    // The script learns which connection from Claude Code (CLAUDE_CODE_MCP_SERVER_NAME), so no name from a
    // synced file is ever part of this shell command.
    config.headersHelper = `${shellQuote(helper.nodePath)} ${shellQuote(helper.scriptPath)} headers`;
    return config;
  }
  // stdio
  const { command, args = [], cwd } = server.transport;
  let config: Record<string, unknown> = { type: 'stdio', command };
  if (server.transport.args) config.args = args;
  if (has(server.env)) {
    if (!helper) return null;
    config = { type: 'stdio', command: helper.nodePath, args: [helper.scriptPath, 'run', server.id, command, ...args] };
  }
  if (cwd) config.cwd = cwd;
  return config;
}

/**
 * Pure projection of the YouCoded MCP registry into ~/.claude.json.
 * Ownership is the TOP-LEVEL `_youcodedOwnedMcpServers` list: an unknown key inside a server entry might
 * break Claude Code's MCP loading. Owned entries that left the registry are removed; unowned entries are
 * never modified, and a colliding id is skipped and reported.
 */
export function projectToClaudeJson(
  claudeJson: ClaudeJson,
  servers: ResolvedMcpServer[],
  helper?: KeyHelper
): { claudeJson: ClaudeJson; skippedCollisions: string[] } {
  const previouslyOwned = Array.isArray(claudeJson._youcodedOwnedMcpServers)
    ? claudeJson._youcodedOwnedMcpServers
    : [];
  // Non-object mcpServers counts as absent.
  const mcpServers: Record<string, unknown> = {
    ...(isPlainObject(claudeJson.mcpServers) ? claudeJson.mcpServers : {}),
  };
  const stillInRegistry = new Set(servers.map((s) => s.id));

  // Owned before but gone from the registry: remove.
  for (const id of previouslyOwned) {
    if (!stillInRegistry.has(id)) delete mcpServers[id];
  }

  const nowOwned: string[] = [];
  const skippedCollisions: string[] = [];
  for (const server of servers) {
    // Disabled entries are never projected, even if a caller passes list().
    if (server.enabled === false) continue;
    const config = server.credentialError ? null : buildRegistryServerConfig(server, helper);
    if (server.credentialError || (!config && !server.missingSecrets?.length)) {
      // Keep a working projection while the wallet or the key script is unavailable; never publish partial credentials.
      if (previouslyOwned.includes(server.id) && Object.prototype.hasOwnProperty.call(mcpServers, server.id)) nowOwned.push(server.id);
      continue;
    }
    // Missing secrets (synced from another device): needs setup, not projected.
    if (!config || (server.missingSecrets && server.missingSecrets.length > 0)) continue;
    // Collision guard: never take over an entry we did not write.
    const idAlreadyExists = Object.prototype.hasOwnProperty.call(mcpServers, server.id);
    if (idAlreadyExists && !previouslyOwned.includes(server.id)) {
      skippedCollisions.push(server.id);
      continue;
    }
    mcpServers[server.id] = config;
    nowOwned.push(server.id);
  }

  return {
    claudeJson: {
      ...claudeJson,
      mcpServers,
      _youcodedOwnedMcpServers: nowOwned,
    },
    skippedCollisions,
  };
}

export interface ReconcileMcpResult {
  added: number;
  skippedPlatform: number;
  skippedManual: number;
  manifestCount: number;
  /** Ids skipped because an entry YouCoded does not own already has them. */
  skippedCollisions: string[];
  /** True when ~/.claude.json could not be read; nothing was written. */
  aborted: boolean;
}

const which = require('which') as (command: string) => Promise<string>;

// Started when a saved connection first has a key; it then serves for as long as the app runs.
let handout: Promise<KeyHandout> | null = null;
async function keyHelper(registry: McpRegistry): Promise<KeyHelper | undefined> {
  try {
    const nodePath = await which('node');
    handout ??= startKeyHandout({
      dir: path.join(app.getPath('userData'), 'connection-keys'),
      resolve: (id) => registry.resolve(id),
    });
    return { nodePath, scriptPath: (await handout).scriptPath };
  } catch (e) {
    handout = null;
    log('ERROR', 'mcp-reconciler', 'cannot hand connection keys to Claude Code, so keyed connections are left as they were', { error: String(e) });
    return undefined;
  }
}

// One reconcile at a time, so overlapping runs cannot drop each other's changes.
let reconcileChain: Promise<unknown> = Promise.resolve();
export function reconcileMcp(): Promise<ReconcileMcpResult> {
  const run = reconcileChain.then(reconcileMcpNow, reconcileMcpNow);
  reconcileChain = run.catch(() => {});
  return run;
}

/**
 * Pure: delete the entries this plugin's manifest put in `servers`; returns the names. Only entries
 * structurally identical to what we write go, so edited or same-named ones are kept.
 */
export function removeManifestEntries(
  servers: Record<string, unknown>,
  manifest: { entries: McpManifestEntry[]; pluginRoot: string },
): string[] {
  const removed: string[] = [];
  // Guard so uninstall cannot throw.
  for (const entry of Array.isArray(manifest.entries) ? manifest.entries : []) {
    if (!entry || typeof entry.name !== 'string' || !entry.name || !(entry.name in servers)) continue;
    const existing = servers[entry.name];
    const candidates = [false, true].map((isWindows) => buildServerConfig(entry, manifest.pluginRoot, isWindows));
    if (candidates.some((c) => c !== null && isDeepStrictEqual(existing, c))) {
      delete servers[entry.name];
      removed.push(entry.name);
    }
  }
  return removed;
}

/** Remove a plugin's tools from ~/.claude.json. Call while its folder still exists. Queued with
 *  reconcileMcp. */
export function removePluginMcpServers(pluginDir: string): Promise<string[]> {
  const job = async (): Promise<string[]> => {
    let entries: McpManifestEntry[];
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(pluginDir, 'mcp-manifest.json'), 'utf8'));
      entries = parseManifestEntries(data);
    } catch { return []; }
    let removed: string[] = [];
    await mutateClaudeJson((claudeJson) => {
      if (!isPlainObject(claudeJson.mcpServers)) return false;
      // Entries written before the plugins moved carry the old address.
      removed = pluginPathAliases(pluginDir).flatMap((pluginRoot) =>
        removeManifestEntries(claudeJson.mcpServers as Record<string, unknown>, { entries, pluginRoot }));
      return removed.length > 0;
    });
    return removed;
  };
  const run = reconcileChain.then(job, job);
  reconcileChain = run.catch(() => {});
  return run;
}

async function reconcileMcpNow(): Promise<ReconcileMcpResult> {
  const manifests = listManifests();

  // Resolve secrets BEFORE locking the file: decryption can be slow (a keyring prompt).
  const registry = new McpRegistry(new NativeHome(), new SecretsStore(app.getPath('userData'), getSecretStorage()));
  const resolved = await registry.resolveAllEnabled();
  const keyed = resolved.some((s) => s.envRefs || s.headerRefs || s.env || s.headers);
  const helper = keyed ? await keyHelper(registry) : undefined;

  let added = 0, skippedPlatform = 0, skippedManual = 0;
  let skippedCollisions: ReconcileMcpResult['skippedCollisions'] = [];
  const ok = await mutateClaudeJson((claudeJson) => {
    const servers = (claudeJson.mcpServers as Record<string, unknown>) || {};

    // Manifest servers: additive only.
    const m = applyManifestEntries(servers, manifests);
    ({ added, skippedPlatform, skippedManual } = m);
    claudeJson.mcpServers = servers;

    // Then the YouCoded registry on top.
    const p = projectToClaudeJson(claudeJson, resolved, helper);
    skippedCollisions = p.skippedCollisions;

    // added/skipped* count the manifest scan only.
    const mcpServersChanged = JSON.stringify(claudeJson.mcpServers) !== JSON.stringify(p.claudeJson.mcpServers);
    const ownershipChanged = JSON.stringify(claudeJson._youcodedOwnedMcpServers ?? []) !== JSON.stringify(p.claudeJson._youcodedOwnedMcpServers ?? []);
    if (!(m.changed || mcpServersChanged || ownershipChanged)) return false;
    // Hand the projected result back to be written by replacing the contents in place.
    for (const k of Object.keys(claudeJson)) delete claudeJson[k];
    Object.assign(claudeJson, p.claudeJson);
    return true;
  });
  if (!ok) {
    // Return rather than throw: must not block startup or an install.
    return { added: 0, skippedPlatform: 0, skippedManual: 0, manifestCount: manifests.length, skippedCollisions: [], aborted: true };
  }
  return { added, skippedPlatform, skippedManual, manifestCount: manifests.length, skippedCollisions, aborted: false };
}
