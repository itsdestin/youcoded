// The plugin off-switch: plugins found unsafe are turned off. The list is served by
// wecoded-marketplace/worker/src/security/blocked-plugins.ts. Turned off means hooks and connected tools removed,
// unregistered from Claude Code, folder moved aside, settings kept.
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { pluginInstallDir, registerPluginInstall, unregisterPluginInstall } from './claude-code-registry';
import { reconcileHooks, removePluginHooks } from './hook-reconciler';
import { reconcileMcp, removePluginMcpServers } from './mcp-reconciler';
import { log } from './logger';
import { unlinkOldAddress } from './plugin-home';
import type { SkillConfigStore } from './skill-config-store';

interface BlockedPlugin { id: string; reason?: string }
export type Blocklist = Map<string, BlockedPlugin>;

// Security: caps on a network reply.
const MAX_ENTRIES = 1000;
const MAX_ID = 128;
const MAX_REASON = 500;

/** Reads `{ blocked: [{ id, reason? }] }`. Returns null when the shape is wrong, so a garbled
 *  reply is never mistaken for "nothing is blocked any more". Bad rows are skipped. */
export function parseBlocklist(raw: unknown): Blocklist | null {
  if (!raw || typeof raw !== 'object') return null;
  const rows = (raw as { blocked?: unknown }).blocked;
  if (!Array.isArray(rows)) return null;
  const list: Blocklist = new Map();
  for (const row of rows.slice(0, MAX_ENTRIES)) {
    if (!row || typeof row !== 'object') continue;
    const id = (row as { id?: unknown }).id;
    if (typeof id !== 'string') continue;
    const clean = id.trim();
    if (!clean || clean.length > MAX_ID) continue;
    const reason = (row as { reason?: unknown }).reason;
    list.set(clean, typeof reason === 'string' && reason.trim()
      ? { id: clean, reason: reason.trim().slice(0, MAX_REASON) }
      : { id: clean });
  }
  return list;
}

/** The last list this computer saw, or an empty one on a first run. */
async function readSavedBlocklist(file: string): Promise<Blocklist> {
  try {
    return parseBlocklist(JSON.parse(await fsp.readFile(file, 'utf8'))) ?? new Map();
  } catch {
    return new Map();
  }
}

/**
 * Fetch and save the list; on ANY failure return the last saved one. Never fall back to empty:
 * that would switch a harmful plugin back on when the network is cut.
 */
export async function fetchBlocklist(
  url: string,
  file: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ list: Blocklist; fresh: boolean }> {
  try {
    const resp = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (resp.ok) {
      const list = parseBlocklist(await resp.json());
      if (list) {
        await saveBlocklist(file, list);
        return { list, fresh: true };
      }
    }
  } catch { /* fall back to the saved list below */ }
  return { list: await readSavedBlocklist(file), fresh: false };
}

async function saveBlocklist(file: string, list: Blocklist): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    // Atomic: a half-written list would read as empty.
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ blocked: [...list.values()] }), 'utf8');
    await fsp.rename(tmp, file);
  } catch { /* best effort: the in-memory list still applies this run */ }
}

/** Apply the off-switch now and hourly. `onChanged` runs when a plugin was turned off or put back. */
export function startPluginOffSwitch(
  provider: { enforceBlocklist: () => Promise<{ turnedOff: string[]; turnedOn: string[] }> },
  onChanged: () => void,
): void {
  const apply = async () => {
    try {
      const { turnedOff, turnedOn } = await provider.enforceBlocklist();
      if (turnedOff.length || turnedOn.length) onChanged();
    } catch (e) { log('ERROR', 'plugin-off-switch', 'check failed', { error: String(e) }); }
  };
  void apply();
  setInterval(() => { void apply(); }, 60 * 60 * 1000).unref();
}

/** What install and update say for a plugin on the off-switch list. */
export const BLOCKED_MESSAGE = 'This plugin was turned off because it was found to be unsafe.';

/** Holds a turned-off plugin's folder OUTSIDE the plugins folder, so nothing can load it, yet it can
 *  come back whole. Read at call time so tests can move the home folder. */
export function turnedOffDir(id: string): string {
  return path.join(os.homedir(), '.claude', 'youcoded-turned-off-plugins', id);
}

/** Remove a plugin's hooks and connected tools while its folder still exists: the reconcilers
 *  cannot clean up after a missing folder. Best effort. */
export async function detachPluginExtras(dir: string): Promise<void> {
  await removePluginHooks(dir).catch((e) => log('ERROR', 'plugin-off-switch', 'could not remove plugin hooks', { dir, error: String(e) }));
  await removePluginMcpServers(dir).catch((e) => log('ERROR', 'plugin-off-switch', 'could not remove plugin connected tools', { dir, error: String(e) }));
}

const isDir = (p: string) => fsp.stat(p).then((st) => st.isDirectory(), () => false);

export class PluginOffSwitch {
  private list: Blocklist | null = null;
  private loading: Promise<Blocklist> | null = null;
  private running: Promise<unknown> | null = null;

  /** `url` "" skips the network and uses only the saved list. `onChange` runs when the list or
   *  any plugin changed, so the provider drops its cached Library list. */
  constructor(
    private readonly url: string,
    private readonly file: string,
    private readonly store: SkillConfigStore,
    private readonly onChange: () => void,
  ) {}

  /** The last list this computer saw. Never fetches. */
  async getList(): Promise<Blocklist> {
    if (this.list) return this.list;
    this.loading ??= readSavedBlocklist(this.file).then((list) => (this.list ??= list));
    return this.loading;
  }

  /** True when `id`, or the plugin/bundle it belongs to, is listed. */
  static isBlocked(list: Blocklist, id: string, parent?: string): boolean {
    return list.has(id) || (parent !== undefined && list.has(parent));
  }

  /** Bounded wait: without it the launch screen can miss the "Turned off" card until next launch. */
  async waitForLaunchCheck(): Promise<void> {
    if (!this.running) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((r) => { timer = setTimeout(r, 3000); })]);
    clearTimeout(timer);
  }

  /** Fetch the list and make installed plugins match it: turn off every listed one, put back any
   *  we turned off that is no longer listed. Returns what changed. */
  enforce(fetchImpl?: typeof fetch): Promise<{ turnedOff: string[]; turnedOn: string[] }> {
    const run = this.enforceNow(fetchImpl);
    const tracked: Promise<unknown> = run.catch(() => {}).finally(() => { if (this.running === tracked) this.running = null; });
    this.running = tracked;
    return run;
  }

  private async enforceNow(fetchImpl?: typeof fetch): Promise<{ turnedOff: string[]; turnedOn: string[] }> {
    const list = this.url ? (await fetchBlocklist(this.url, this.file, fetchImpl)).list : await readSavedBlocklist(this.file);
    const listChanged = !this.list || !sameIds(this.list, list);
    this.list = list;
    const turnedOff: string[] = [];
    const turnedOn: string[] = [];
    // ~/.claude is shared with the live app: a dev copy shows the list but never rewrites the install.
    const devCopy = Boolean(process.env.YOUCODED_PROFILE) && process.env.YOUCODED_BUNDLED_UPGRADE !== '1';
    if (!devCopy) {
      for (const [id, pkg] of Object.entries(this.store.getInstalledPlugins()) as Array<[string, { turnedOff?: boolean; version?: string }]>) {
        try {
          if (list.has(id)) {
            // Every time: a sync or hand copy can put it back.
            if (await this.turnOff(id) && !pkg.turnedOff) turnedOff.push(id);
            this.store.setPackageTurnedOff(id, true);
          } else if (pkg.turnedOff) {
            if (await this.turnOn(id, pkg.version)) turnedOn.push(id);
            this.store.setPackageTurnedOff(id, false);
          }
        } catch (e) {
          log('ERROR', 'plugin-off-switch', 'could not apply the off-switch to a plugin', { id, error: String(e) });
        }
      }
    }
    if (turnedOff.length || turnedOn.length) {
      log('WARN', 'plugin-off-switch', 'plugins changed', { turnedOff, turnedOn });
      await reconcileHooks().catch((e) => log('ERROR', 'plugin-off-switch', 'hook reconcile failed', { error: String(e) }));
      await reconcileMcp().catch((e) => log('ERROR', 'plugin-off-switch', 'MCP reconcile failed', { error: String(e) }));
    }
    if (listChanged || turnedOff.length || turnedOn.length) this.onChange();
    return { turnedOff, turnedOn };
  }

  /** Hooks and connected tools first (while the folder says which are its own), then unhook it,
   *  then move the folder aside. True when there was a folder to move. Safe to repeat. */
  private async turnOff(id: string): Promise<boolean> {
    const dir = pluginInstallDir(id);
    const present = await isDir(dir);
    if (present) await detachPluginExtras(dir);
    await unregisterPluginInstall(id);
    unlinkOldAddress(id);
    if (!present) return false;
    const held = turnedOffDir(id);
    await fsp.mkdir(path.dirname(held), { recursive: true });
    await fsp.rm(held, { recursive: true, force: true });
    try {
      await fsp.rename(dir, held);
    } catch (e) {
      // Security: a folder left in place loads again next launch; settings live elsewhere.
      log('ERROR', 'plugin-off-switch', 'could not move the plugin aside; deleting it instead', { id, error: String(e) });
      await fsp.rm(dir, { recursive: true, force: true });
    }
    return true;
  }

  /** Put back a plugin no longer listed. True when its folder came back. */
  private async turnOn(id: string, version?: string): Promise<boolean> {
    const held = turnedOffDir(id);
    const dir = pluginInstallDir(id);
    if (!(await isDir(held))) {
      // An earlier run may have moved the folder back but failed to register it: finish that.
      if (!(await isDir(dir))) return false; // removed meanwhile: the Library then offers a fresh install
      await registerPluginInstall({ id, installPath: dir, version });
      return true;
    }
    if (await fsp.stat(dir).then(() => true, () => false)) {
      await fsp.rm(held, { recursive: true, force: true }); // reinstalled by hand: keep that copy
    } else {
      await fsp.rename(held, dir);
    }
    await registerPluginInstall({ id, installPath: dir, version });
    return true;
  }
}

/** Same ids in both lists (reasons are not compared: the UI shows one fixed sentence). */
function sameIds(a: Blocklist, b: Blocklist): boolean {
  if (a.size !== b.size) return false;
  for (const id of a.keys()) if (!b.has(id)) return false;
  return true;
}
