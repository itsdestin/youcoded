import { app } from 'electron';
import { atomicWrite } from './atomic-write';
import { mutateFileUnderLock } from './artifacts/cas-write';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { isDeepStrictEqual } from 'util';
import { listInstalledPluginDirs } from './claude-code-registry';
import { NativeHome } from './native-home';
import { getSecretStorage } from './providers/secret-storage';
import { SecretsStore } from './providers/secrets-store';
import { McpRegistry, type ResolvedMcpServer } from './harness/mcp/mcp-registry';
import { log } from './logger';

/**
 * MCP Reconciler (decomposition v3 §9.3; native MCP phase 1, Task 7)
 *
 * Reconciles Claude Code's ~/.claude.json `mcpServers` section from TWO
 * sources:
 *
 *   1. Plugin manifests (~/.claude/plugins/ * /mcp-manifest.json) — the
 *      original, additive-only path. Only auto-registers `auto: true`
 *      entries, filtered by `platform` / `platforms`, expanding
 *      `{{plugin_root}}` and its alias `${PACKAGE_DIR}`. Never removes an
 *      existing entry and never overwrites one, except an untouched entry an
 *      older build wrote with a literal `${PACKAGE_DIR}` (see
 *      applyManifestEntries).
 *   2. The YouCoded MCP registry (~/.youcoded/mcp.json, via McpRegistry) —
 *      new in Task 7. See `projectToClaudeJson`'s header comment for the
 *      ownership rule that governs this source, INCLUDING the collision
 *      guard added in the fix pass: an id that already exists in mcpServers
 *      and that YouCoded did not previously own (hand-written by the user via
 *      `claude mcp add <id> ...`, or scanned from a plugin manifest) is never
 *      overwritten — it is skipped and reported, not silently replaced.
 *
 * Servers with `auto: false` (setup required, e.g., iMessages full-disk-access,
 * Todoist OAuth) are skipped — those need the user to act before they work,
 * and surfacing that belongs in the marketplace UI, not a silent reconciler.
 *
 * OPEN QUESTION (flagged in task-7-report.md, not resolved by this task): the
 * plan's Task 7 step 4 says the manifest scan "moves to feeding the registry".
 * That migration is deliberately NOT done here — see the report for why.
 */

const CLAUDE_JSON = path.join(os.homedir(), '.claude.json');

export interface McpManifestEntry {
  name: string;
  description?: string;
  platform?: 'macos' | 'windows' | 'linux' | 'all';
  /** WHY: published marketplace manifests (spotify-services,
   *  youcoded-messaging) — and the publisher skill that coaches authors —
   *  write a LIST of Node platform names (`["darwin", "win32"]`), which the
   *  single `platform` field cannot express. Reading only `platform` meant the
   *  filter silently let those servers through everywhere. Both spellings and
   *  both vocabularies are accepted; see platformMatches. */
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
  /** Ids of mcpServers entries YouCoded currently owns (see
   *  projectToClaudeJson). A plain top-level key, deliberately NOT nested
   *  inside individual server entries — see the OWNER DECISION comment on
   *  projectToClaudeJson below. */
  _youcodedOwnedMcpServers?: string[];
  [k: string]: unknown;
}

// Guard for the write path against a hand-edited/corrupted ~/.claude.json
// where `mcpServers` is present but not an object (e.g. a string or number).
// Spreading a non-object with `{ ...value }` does NOT throw in JS — for a
// string it produces numeric-indexed keys ('0', '1', ...) that would then get
// written back into the real config as garbage entries. Treat anything that
// isn't a plain object the same as "absent".
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

type ManifestPlatform = 'macos' | 'windows' | 'linux';

function currentPlatform(): ManifestPlatform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

// WHY: manifests in the wild use Node's names (darwin/win32) as well as the
// app's own (macos/windows). Normalise both so neither vocabulary is silently
// treated as "no match". Unknown words map to themselves and simply never match.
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
  // WHY: `platforms` (a list) wins when present because it is the more
  // specific declaration; an empty or non-array value falls back to the
  // single field so a malformed list never hides a server that also declares
  // `platform`.
  if (Array.isArray(entry.platforms) && entry.platforms.length > 0) {
    const list = entry.platforms.filter((p): p is string => typeof p === 'string').map(normalizePlatform);
    return list.includes('all') || list.includes(current);
  }
  const declared = entry.platform;
  if (!declared || declared === 'all') return true;
  // WHY: a non-string `platform` (e.g. 5) would throw in normalizePlatform and take down the
  // whole scan; treat it as "no match" so only that entry is skipped.
  if (typeof declared !== 'string') return false;
  return normalizePlatform(declared) === current;
}

// WHY: `${PACKAGE_DIR}` is the token the marketplace publisher skill and two
// published manifests use; only `{{plugin_root}}` used to be expanded, so those
// servers were written to ~/.claude.json with a literal placeholder and never
// started. Treat both as the plugin's install directory — this fixes the whole
// class (every community manifest that followed the publisher's guidance),
// not just the two known ones.
const PLUGIN_ROOT_TOKENS = /\{\{plugin_root\}\}|\$\{PACKAGE_DIR\}/g;
// Built by concatenation so it cannot be mistaken for a template string.
const UNEXPANDED_PACKAGE_DIR = '$' + '{PACKAGE_DIR}';

export function expandTokens(s: string, pluginRoot: string): string {
  // A replacer function, not a string, so a `$` in a real path is never read
  // as a replacement pattern.
  return s.replace(PLUGIN_ROOT_TOKENS, () => pluginRoot);
}

// WHY: manifests come from third-party plugins; `servers` may be an object or string. Always
// return an array of object entries so one bad manifest cannot throw in the scan or in uninstall.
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
  // See claude-code-registry.listInstalledPluginDirs() — walks top-level
  // toolkit clone AND the marketplace subtree so both install paths surface.
  const out: Array<{ entries: McpManifestEntry[]; pluginRoot: string }> = [];
  for (const pluginDir of listInstalledPluginDirs()) {
    const m = readManifest(pluginDir);
    if (m) out.push(m);
  }
  return out;
}

// Fix (Finding 2, 2026-07-31): "absent" and "present but unreadable" are NOT
// the same thing, and the old catch-all `catch { return {}; }` treated them
// identically. `~/.claude.json` is Destin's LIVE Claude Code config — 59
// top-level keys, project history, onboarding state — and the caller below
// (reconcileMcp) writes `projected` back out whenever `mcpServers`/ownership
// differ from what it read. With a non-empty registry, an unreadable file
// (corrupt JSON from a partial write, EACCES, a read racing an external
// writer) reading as `{}` makes EVERY key look "changed" — the file gets
// atomically REPLACED with a bare `{mcpServers, _youcodedOwnedMcpServers}`
// skeleton, irrecoverably losing everything else, on every launch and every
// plugin install. Returning `null` here (never a throw — this must not crash
// launch) signals "abort, don't write" to the caller instead. Takes an
// explicit path (rather than reading the module-level CLAUDE_JSON constant)
// so tests can exercise this exact absent-vs-unreadable distinction against a
// temp file — never the real file.
export async function readClaudeJsonFrom(filePath: string): Promise<ClaudeJson | null> {
  // WHY async (2026-10-22 freeze hunt): this runs at launch and on every plugin install, and the
  // file is large (59 top-level keys + project history). An ENOENT read is "absent" ({}), exactly
  // what the old existsSync check answered; every OTHER failure is "unreadable" (null), as before.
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

function readClaudeJson(): Promise<ClaudeJson | null> {
  return readClaudeJsonFrom(CLAUDE_JSON);
}

async function writeClaudeJsonAtomic(data: ClaudeJson): Promise<void> {
  // WHY the shared atomicWrite (temp file + rename, unique temp name per call): the old fixed
  // `<file>.<pid>.tmp` was safe only because the write was synchronous. Now two reconciles in one
  // process (launch + a plugin install) can overlap, and a shared temp name would make the second
  // rename fail. The result on disk is the same: the old whole file or the new whole file.
  // 0600: this file holds decrypted MCP env vars and headers (security hardening 2026-10-30).
  await atomicWrite(CLAUDE_JSON, JSON.stringify(data, null, 2), { mode: 0o600 });
}

/** Read ~/.claude.json fresh INSIDE the cross-process lock, let `edit` change it in place (return
 *  true to write), and write it back. Returns false when it could not run (file unreadable, or lock
 *  not obtained) — the same "abort, never write" outcome as readClaudeJsonFrom's null.
 *  WHY: the old read-then-write-later left a window (secret decryption can be slow) in which
 *  Claude Code's own updates to the file were overwritten by our stale copy. */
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
    // WHY we write here and return null: mutateFileUnderLock's own write has no file mode, and this
    // file holds decrypted MCP keys (must stay 0600). We are still inside the lock at this point.
    return edit(parsed) ? writeClaudeJsonAtomic(parsed).then(() => null) : null;
  });
  return locked && readable;
}

/** Marks one folder as trusted in Claude Code's own record (~/.claude.json → projects[dir].hasTrustDialogAccepted),
 *  so Claude Code does not open with "Do you trust the files in this folder?" there. ONLY for a folder the app made
 *  and owns. WHY (Destin's iPhone, 2026-12-11; his "ok, thats fine" to skipping it): a chat started with no folder
 *  runs in the app's own empty folder, and the question named it "DC467A9C-8", which nobody could answer
 *  knowingly. Same lock and whole-file write as the MCP reconcile. Returns false when it could not be written:
 *  Claude Code then simply asks, as before. cc-dependencies.md → "Folder trust record". */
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
  // WHY: a non-string command would throw in expand(); skip such an entry instead.
  if (!rawCommand || typeof rawCommand !== 'string') return null;
  const config: Record<string, unknown> = {
    type: 'stdio',
    command: expand(rawCommand, pluginRoot),
  };
  // WHY: `args` as a string would throw on .map; ignore non-array args and non-string items.
  if (Array.isArray(entry.args)) config.args = entry.args.filter((a): a is string => typeof a === 'string').map(a => expand(a, pluginRoot));
  if (entry.env) config.env = entry.env;
  return config;
}

/** What older builds wrote for this entry: `{{plugin_root}}` expanded but
 *  `${PACKAGE_DIR}` left literal. */
function legacyExpand(s: string, root: string): string {
  return s.replace(/\{\{plugin_root\}\}/g, () => root);
}

/**
 * Pure manifest-scan step of reconcileMcp (exported for tests). Mutates
 * `servers` in place and returns the counts.
 *
 * Additive-only, as before, with ONE narrow exception: an existing entry that
 * is exactly what an older build wrote for this same manifest entry AND still
 * carries the literal `${PACKAGE_DIR}` placeholder is replaced. WHY: that
 * entry can never have worked (nothing expands the token), and without the
 * repair every user who installed such a plugin before this fix would keep the
 * broken entry forever because the scan never overwrites. The deep-equality
 * check means an entry the user touched in any way is still left alone.
 */
export function applyManifestEntries(
  servers: Record<string, unknown>,
  manifests: Array<{ entries: McpManifestEntry[]; pluginRoot: string }>,
  opts: { platform?: ManifestPlatform; isWindows?: boolean } = {},
): { added: number; repaired: number; skippedPlatform: number; skippedManual: number; changed: boolean } {
  const platform = opts.platform ?? currentPlatform();
  const isWindows = opts.isWindows ?? process.platform === 'win32';
  let added = 0;
  let repaired = 0;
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
      if (existing) {
        // Never overwrite a user-configured entry — trust their customizations
        // (see the repair exception in this function's header).
        const legacy = buildServerConfig(entry, pluginRoot, isWindows, legacyExpand);
        // Structural, not text, equality: ~/.claude.json may have been rewritten
        // by another tool with its keys in a different order (review 2026-09-23;
        // Android's jsonEquals is the same rule).
        if (JSON.stringify(legacy).includes(UNEXPANDED_PACKAGE_DIR) && isDeepStrictEqual(existing, legacy)) {
          servers[entry.name] = config;
          repaired++;
        }
        continue;
      }
      servers[entry.name] = config;
      added++;
    }
  }
  return { added, repaired, skippedPlatform, skippedManual, changed: added + repaired > 0 };
}

/** Convert one RESOLVED registry server (secrets already decrypted) into the
 *  shape Claude Code expects in ~/.claude.json's mcpServers section. Distinct
 *  from buildServerConfig above: that one reads a plugin MANIFEST entry, this
 *  one reads a registry entry — different source shapes, same destination. */
function buildRegistryServerConfig(server: ResolvedMcpServer): Record<string, unknown> {
  if (server.transport.type === 'http') {
    const config: Record<string, unknown> = { type: 'http', url: server.transport.url };
    if (server.headers && Object.keys(server.headers).length > 0) config.headers = server.headers;
    return config;
  }
  // stdio
  const config: Record<string, unknown> = { type: 'stdio', command: server.transport.command };
  if (server.transport.args) config.args = server.transport.args;
  if (server.transport.cwd) config.cwd = server.transport.cwd;
  if (server.env && Object.keys(server.env).length > 0) config.env = server.env;
  return config;
}

/**
 * Pure projection of the YouCoded MCP registry into Claude Code's
 * ~/.claude.json shape. Kept pure so every case is unit-testable without ever
 * touching a real config file — `reconcileMcp` below is the only impure
 * caller (reads the file, calls this, writes atomically).
 *
 * OWNERSHIP (2026-07-30, spec 2026-07-30-native-mcp-design §3.3 — owner
 * decision overriding the original plan's per-entry marker):
 * YouCoded manages exactly the entries it marked as its own, tracked in a
 * TOP-LEVEL `_youcodedOwnedMcpServers: string[]` key, NOT a per-entry flag.
 * Claude Code demonstrably tolerates arbitrary top-level keys (Destin's real
 * file carries 59) but whether it tolerates an unknown key INSIDE an
 * mcpServers entry is unverified — writing one there could silently break MCP
 * loading in his live sessions if that schema turns out to be strict, so
 * server entries stay schema-clean.
 *
 * An entry it does not own is never modified or removed. An owned entry that
 * has left the registry (disabled or deleted) IS removed — that is how
 * disabling a server in YouCoded turns it off for Claude Code too, which is
 * what "YouCoded owns it" has to mean. The owned-id list is rebuilt fresh on
 * every call from THIS run's registry, so it can never drift from reality.
 *
 * COLLISION GUARD (fix pass, 2026-07-31): "an entry it does not own is never
 * modified" has to hold on the WRITE side too, not just the prune side above.
 * `sanitizeServerId()` applies no namespace prefix, so a human-picked id like
 * `gmail` from `claude mcp add gmail ...` collides exactly with a YouCoded
 * registry entry labeled "Gmail". Before writing a registry server's config,
 * check whether its id already exists in `mcpServers` AND is absent from
 * `previouslyOwned` — that combination means "something else put this key
 * here" (a hand-written entry, or a plugin-manifest-scanned one from the loop
 * in `reconcileMcp` that runs before this function). That id is skipped, not
 * overwritten, and reported back in `skippedCollisions` so a caller can offer
 * it as an explicit "adopt" action later (phase 2) instead of silently taking
 * it. An id already in `previouslyOwned` is a legitimate update, not a
 * collision, and proceeds as before.
 */
export function projectToClaudeJson(
  claudeJson: ClaudeJson,
  servers: ResolvedMcpServer[]
): { claudeJson: ClaudeJson; skippedCollisions: string[] } {
  const previouslyOwned = Array.isArray(claudeJson._youcodedOwnedMcpServers)
    ? claudeJson._youcodedOwnedMcpServers
    : [];
  // Non-object mcpServers (hand-edited/corrupted file: a string, a number)
  // is treated as absent rather than spread — see isPlainObject's comment.
  const mcpServers: Record<string, unknown> = {
    ...(isPlainObject(claudeJson.mcpServers) ? claudeJson.mcpServers : {}),
  };
  const stillInRegistry = new Set(servers.map((s) => s.id));

  // An id we owned last run that isn't in THIS run's registry has left
  // (disabled or deleted in YouCoded) — remove it. Deleting a key that's
  // already gone (the user hand-deleted the entry too) is a no-op, not a
  // crash — Set/delete on a missing key is always safe.
  for (const id of previouslyOwned) {
    if (!stillInRegistry.has(id)) delete mcpServers[id];
  }

  const nowOwned: string[] = [];
  const skippedCollisions: string[] = [];
  for (const server of servers) {
    // Defensive: projectToClaudeJson's contract is "enabled, resolved
    // servers only" regardless of what the caller passes — resolveAllEnabled()
    // already filters disabled ones, but a disabled entry must never be
    // projected even if a future caller passes list() by mistake.
    if (server.enabled === false) continue;
    if (server.credentialError) {
      // WHY: keep a previously working projection and its ownership while the
      // wallet is inaccessible; never publish partial credentials or adopt an
      // unowned entry. Independent servers still reconcile normally.
      if (previouslyOwned.includes(server.id) && Object.prototype.hasOwnProperty.call(mcpServers, server.id)) nowOwned.push(server.id);
      continue;
    }
    // A server synced from another device without its matching secret is
    // "needs setup" (McpRegistry.resolveEntry's missingSecrets) — projecting
    // it would hand Claude Code a command/header missing a required value,
    // so it's skipped until the secret actually resolves.
    if (server.missingSecrets && server.missingSecrets.length > 0) continue;
    // Collision guard — see this function's header comment. `mcpServers`
    // here still reflects the incoming file (pruning above only removes ids
    // NOT in `servers`, so it can never remove the very id being checked).
    const idAlreadyExists = Object.prototype.hasOwnProperty.call(mcpServers, server.id);
    if (idAlreadyExists && !previouslyOwned.includes(server.id)) {
      skippedCollisions.push(server.id);
      continue;
    }
    mcpServers[server.id] = buildRegistryServerConfig(server);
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
  /** Registry server ids skipped this run because the id collided with an
   *  entry (hand-written by the user, or manifest-scanned) that YouCoded does
   *  not own — see projectToClaudeJson's collision guard. Empty in the common
   *  case; a non-empty list is worth logging so a collision doesn't go
   *  unnoticed even though phase 1 has no UI to surface it yet. */
  skippedCollisions: string[];
  /** Fix (Finding 2): true when ~/.claude.json existed but could not be read
   *  (corrupt JSON, EACCES, a partial read racing an external writer) — the
   *  reconcile aborted WITHOUT writing anything, real cause already logged by
   *  readClaudeJsonFrom. Every other field is the zero-work default in this
   *  case (manifests are scanned above the read, so manifestCount can still
   *  be non-zero even though nothing was written). */
  aborted: boolean;
}

// WHY a mutex (review 2026-10-22): reconcile is read, await (secret decrypt), write. A launch run and a
// plugin-install run overlapping in one process could each read the old file and the later write would
// drop the earlier one's changes. Runs now go one at a time, in order; a failure doesn't block the next.
let reconcileChain: Promise<unknown> = Promise.resolve();
export function reconcileMcp(): Promise<ReconcileMcpResult> {
  const run = reconcileChain.then(reconcileMcpNow, reconcileMcpNow);
  reconcileChain = run.catch(() => {});
  return run;
}

/**
 * Pure: delete from `servers` every entry this plugin's manifest put there, and return the names.
 *
 * WHY (plugin off-switch, 2026-11-05): the manifest scan is additive-only, so a plugin's connected
 * tools stayed in ~/.claude.json after Uninstall — and one that is an online service (`type: http`)
 * or an `npx` command would keep being started by Claude Code with the plugin gone. An entry goes
 * only when it is STRUCTURALLY IDENTICAL to what we wrote for this plugin (current or older token
 * expansion, either platform's command), the same "untouched" test the repair path above uses, so
 * an entry the person edited or one that merely shares a name is left alone.
 */
export function removeManifestEntries(
  servers: Record<string, unknown>,
  manifest: { entries: McpManifestEntry[]; pluginRoot: string },
): string[] {
  const removed: string[] = [];
  // WHY: guard here too so any caller passing a non-array cannot throw during uninstall.
  for (const entry of Array.isArray(manifest.entries) ? manifest.entries : []) {
    if (!entry || typeof entry.name !== 'string' || !entry.name || !(entry.name in servers)) continue;
    const existing = servers[entry.name];
    const candidates = [false, true].flatMap((isWindows) => [
      buildServerConfig(entry, manifest.pluginRoot, isWindows),
      buildServerConfig(entry, manifest.pluginRoot, isWindows, legacyExpand),
    ]);
    if (candidates.some((c) => c !== null && isDeepStrictEqual(existing, c))) {
      delete servers[entry.name];
      removed.push(entry.name);
    }
  }
  return removed;
}

/** Remove one plugin's connected tools from ~/.claude.json. Call it while the plugin's folder is
 *  still in place (its manifest says what to remove). Queued with reconcileMcp so the two never
 *  overwrite each other's changes. Never writes when the file can't be read (see readClaudeJsonFrom). */
export function removePluginMcpServers(pluginDir: string): Promise<string[]> {
  const job = async (): Promise<string[]> => {
    let entries: McpManifestEntry[];
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(pluginDir, 'mcp-manifest.json'), 'utf8'));
      entries = parseManifestEntries(data);
    } catch { return []; }
    // WHY read-modify-write under the file lock: Claude Code writes this same file constantly;
    // reading, then writing later from that stale copy, silently dropped its newer changes.
    let removed: string[] = [];
    await mutateClaudeJson((claudeJson) => {
      if (!isPlainObject(claudeJson.mcpServers)) return false;
      removed = removeManifestEntries(claudeJson.mcpServers, { entries, pluginRoot: pluginDir });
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

  // WHY resolve BEFORE reading ~/.claude.json: secret decryption can be slow (a keyring prompt),
  // and the file used to be read first, so Claude Code's updates during the wait were overwritten
  // by our stale copy. Now the read -> change -> write happens in one short step under the lock.
  // A fresh, cheap NativeHome/SecretsStore pair — same construction ipc-handlers.ts uses for
  // ProviderRegistry; no shared connections to pool here, just a read.
  const registry = new McpRegistry(new NativeHome(), new SecretsStore(app.getPath('userData'), getSecretStorage()));
  const resolved = await registry.resolveAllEnabled();

  let added = 0, skippedPlatform = 0, skippedManual = 0;
  let skippedCollisions: ReconcileMcpResult['skippedCollisions'] = [];
  const ok = await mutateClaudeJson((claudeJson) => {
    const servers = (claudeJson.mcpServers as Record<string, unknown>) || {};

    // Legacy path (decomposition v3 §9.3): plugin-bundled servers declared in
    // mcp-manifest.json. Additive-only — never removed, and never overwritten
    // except the one never-worked `${PACKAGE_DIR}` repair documented on
    // applyManifestEntries.
    const m = applyManifestEntries(servers, manifests);
    ({ added, skippedPlatform, skippedManual } = m);
    claudeJson.mcpServers = servers;

    // New path: project the YouCoded-owned MCP registry on top.
    const p = projectToClaudeJson(claudeJson, resolved);
    skippedCollisions = p.skippedCollisions;

    // added/skippedPlatform/skippedManual keep their ORIGINAL meaning (manifest-scan counts only).
    const mcpServersChanged = JSON.stringify(claudeJson.mcpServers) !== JSON.stringify(p.claudeJson.mcpServers);
    const ownershipChanged = JSON.stringify(claudeJson._youcodedOwnedMcpServers ?? []) !== JSON.stringify(p.claudeJson._youcodedOwnedMcpServers ?? []);
    if (!(m.changed || mcpServersChanged || ownershipChanged)) return false;
    // Hand the projected result back to be written by replacing the contents in place.
    for (const k of Object.keys(claudeJson)) delete claudeJson[k];
    Object.assign(claudeJson, p.claudeJson);
    return true;
  });
  if (!ok) {
    // Abort rather than proceed from `{}` (unreadable file) or without the lock — returning a
    // result (never throwing) keeps this from blocking app startup / a plugin install.
    return { added: 0, skippedPlatform: 0, skippedManual: 0, manifestCount: manifests.length, skippedCollisions: [], aborted: true };
  }
  return { added, skippedPlatform, skippedManual, manifestCount: manifests.length, skippedCollisions, aborted: false };
}
