// Installs an integration through the plugin installer. A `postInstallCommand` comes back so the screen can run setup
// in a new session. The api-key, macos-only and script setup types are not built yet.

import fs from "fs";
import path from "path";
import os from "os";
import type { IntegrationEntry, IntegrationIndex, IntegrationState, SkillEntry } from "../shared/types";
import { installPlugin, uninstallPlugin } from "./plugin-installer";
import { withGitInstalled } from "./git-on-demand";
import { platformListDisplay } from "../shared/platform-display";
import { atomicWriteSync } from "./atomic-write";
import { readStoreFile } from "./store-file";

const REGISTRY_BASE = `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${process.env.YOUCODED_MARKETPLACE_BRANCH || "master"}`;

const CACHE_DIR = path.join(os.homedir(), ".claude", "youcoded-marketplace-cache");
const INTEGRATIONS_CACHE = path.join(CACHE_DIR, "integrations.json");
const MANIFEST_PATH = path.join(os.homedir(), ".claude", "integrations.json");
const CACHE_TTL = 24 * 60 * 60 * 1000;

// Install response = state + optional post-install hint. The renderer consumes
// `postInstallCommand` to spawn a new Sonnet session and run the command.
export interface IntegrationInstallResult extends IntegrationState {
  postInstallCommand?: string;
}

// A callback, not the provider class, so tests can fake it.
export interface IntegrationInstallerDeps {
  getPluginEntryById?: (id: string) => Promise<SkillEntry | null>;
}

// Map the current platform to the string the registry uses in `platforms`.
function currentPlatform(): "darwin" | "linux" | "win32" | "unknown" {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "linux") return "linux";
  if (process.platform === "win32") return "win32";
  return "unknown";
}

// A plugin folder an uninstall could not delete; carries the real reason.
export class IntegrationUninstallError extends Error {}

export class IntegrationInstaller {
  private deps: IntegrationInstallerDeps;
  private fetched = false;

  constructor(deps: IntegrationInstallerDeps = {}) {
    this.deps = deps;
    // Built before the app's channels register: a full disk must not leave a window with nothing behind it.
    try { if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true }); }
    catch (err) { console.warn('[integrations] could not create the cache folder:', err); }
  }

  async listCatalog(): Promise<IntegrationIndex> {
    // Fetched once per launch (then kept 24 h); the saved copy from earlier launches is only for offline.
    const cached = this.fetched ? this.readCache(INTEGRATIONS_CACHE, CACHE_TTL) : null;
    if (cached) return cached;
    try {
      const resp = await fetch(`${REGISTRY_BASE}/integrations/index.json`, { signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) return this.readCache(INTEGRATIONS_CACHE, Infinity) ?? empty();
      const data = await resp.json() as IntegrationIndex;
      this.writeCache(INTEGRATIONS_CACHE, data);
      this.fetched = true;
      return data;
    } catch {
      return this.readCache(INTEGRATIONS_CACHE, Infinity) ?? empty();
    }
  }

  // Manifest = ~/.claude/integrations.json. Single source of truth for which
  // integrations are installed/connected on this machine. Atomic rewrites.
  readManifest(): Record<string, IntegrationState> {
    try { return this.readManifestForUpdate(); } catch { return {}; }
  }

  // Throws if the manifest cannot be read right now, so no writer replaces it with a partial one.
  private readManifestForUpdate(): Record<string, IntegrationState> {
    return readStoreFile(MANIFEST_PATH)?.integrations || {};
  }

  writeManifest(data: Record<string, IntegrationState>): void {
    atomicWriteSync(MANIFEST_PATH, JSON.stringify({ integrations: data }, null, 2));
  }

  async status(slug: string): Promise<IntegrationState> {
    const manifest = this.readManifest();
    return manifest[slug] ?? { slug, installed: false, connected: false };
  }

  async install(slug: string, opts: { fetchGit?: boolean } = {}): Promise<IntegrationInstallResult> {
    const catalog = await this.listCatalog();
    const entry = (catalog.integrations || []).find((e) => e.slug === slug);
    if (!entry) return this.recordFailure(slug, `Integration not found: ${slug}`);

    // Refuse to install a planned ("Coming soon") entry even if the UI is
    // out of sync — avoids a corrupted manifest that claims it's installed.
    if (entry.status !== "available") {
      return this.recordFailure(slug, `This integration is not available (${entry.status}).`);
    }

    // Display names: this message can reach the screen.
    if (entry.platforms && entry.platforms.length > 0) {
      const cur = currentPlatform();
      if (cur === "unknown" || !entry.platforms.includes(cur as any)) {
        return this.recordFailure(slug, `Not supported on this platform — needs ${platformListDisplay(entry.platforms)}`);
      }
    }

    if (entry.setup.type === "plugin") {
      return this.installPluginBacked(entry, opts.fetchGit !== false);
    }

    // An error, not a success that does nothing.
    return this.recordFailure(slug, `This integration's setup method isn't supported in this version.`);
  }

  private async installPluginBacked(entry: IntegrationEntry, fetchGit: boolean): Promise<IntegrationInstallResult> {
    const pluginId = entry.setup.pluginId;
    if (!pluginId) return this.recordFailure(entry.slug, "setup.pluginId missing");
    if (!this.deps.getPluginEntryById) {
      return this.recordFailure(entry.slug, "plugin lookup unavailable");
    }

    const plugin = await this.deps.getPluginEntryById(pluginId);
    if (!plugin) return this.recordFailure(entry.slug, `Plugin not found in marketplace: ${pluginId}`);

    // Hand off to the real plugin installer. It wires up all four Claude Code
    // registries so /reload-plugins picks the plugin up.
    // Pressed by the person at this computer, so Git is fetched if it is all that is missing (git-on-demand.ts).
    const run = () => installPlugin({
      id: plugin.id,
      sourceType: plugin.sourceType || "local",
      sourceRef: plugin.sourceRef || plugin.id,
      sourceSubdir: plugin.sourceSubdir,
      sourceMarketplace: (plugin as any).sourceMarketplace,
      description: plugin.description,
      author: plugin.author,
      version: plugin.version,
    });
    const result = fetchGit ? await withGitInstalled(run, () => { /* the built-ins are fetched again at the next launch */ }) : await run();

    if (result.status === "failed") {
      return this.recordFailure(entry.slug, result.error || "Plugin install failed");
    }

    const manifest = this.readManifestForUpdate();
    const state: IntegrationState = {
      slug: entry.slug,
      installed: true,
      // Not connected until the post-install command has set up credentials.
      connected: !entry.setup.postInstallCommand,
      lastSync: new Date().toISOString(),
    };
    manifest[entry.slug] = state;
    this.writeManifest(manifest);

    return { ...state, postInstallCommand: entry.setup.postInstallCommand };
  }

  async uninstall(slug: string): Promise<IntegrationState> {
    // Best-effort plugin removal. If the catalog lookup fails we still clear
    // the manifest so the UI isn't stuck with an "installed" label.
    try {
      const catalog = await this.listCatalog();
      const entry = (catalog.integrations || []).find((e) => e.slug === slug);
      if (entry?.setup.type === "plugin" && entry.setup.pluginId) {
        const outcome = await uninstallPlugin(entry.setup.pluginId);
        // A delete that was tried and left the folder keeps the manifest: it is still installed.
        if (outcome && outcome.ok === false && outcome.reason === "delete-failed") {
          throw new IntegrationUninstallError(`its folder could not be deleted${outcome.detail ? ` (${outcome.detail})` : ''}`);
        }
      }
    } catch (err) {
      if (err instanceof IntegrationUninstallError) throw err;
      /* ignore — clear state below regardless */
    }

    // WHY: re-read here, after the awaits above. A copy read at the start could
    // be stale, and writing it back would erase another integration's install.
    const manifest = this.readManifestForUpdate();
    delete manifest[slug];
    this.writeManifest(manifest);
    return { slug, installed: false, connected: false };
  }

  // Returns the setup command again (expired sign-in, skipped setup) without reinstalling.
  async connect(slug: string): Promise<IntegrationInstallResult> {
    const manifest = this.readManifestForUpdate();
    const current = manifest[slug];
    if (!current?.installed) {
      return { slug, installed: false, connected: false, error: `${slug} is not installed` };
    }

    const catalog = await this.listCatalog();
    const entry = (catalog.integrations || []).find((e) => e.slug === slug);
    if (!entry) {
      return { ...current, error: `Integration not found: ${slug}` };
    }

    const cmd = entry.setup.postInstallCommand;
    if (!cmd) {
      return { ...current, error: `${slug} has no sign-in step` };
    }

    // Clears the old error; whether the setup command succeeds is not visible here.
    const next: IntegrationState = { ...current, error: undefined };
    manifest[slug] = next;
    this.writeManifest(manifest);

    return { ...next, postInstallCommand: cmd };
  }

  async configure(slug: string, _settings: Record<string, unknown>): Promise<IntegrationState> {
    const manifest = this.readManifest();
    const current = manifest[slug] ?? { slug, installed: false, connected: false };
    return { ...current, error: "not-implemented: configure" };
  }

  private recordFailure(slug: string, error: string): IntegrationInstallResult {
    const manifest = this.readManifestForUpdate();
    const state: IntegrationState = {
      slug,
      installed: manifest[slug]?.installed ?? false,
      connected: false,
      error,
    };
    manifest[slug] = state;
    this.writeManifest(manifest);
    return state;
  }

  private readCache(filePath: string, ttl: number): any {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const { fetchedAt, data } = JSON.parse(raw);
      if (Date.now() - fetchedAt > ttl) return null;
      return data;
    } catch { return null; }
  }

  private writeCache(filePath: string, data: unknown): void {
    try {
      fs.writeFileSync(filePath, JSON.stringify({ fetchedAt: Date.now(), data }), "utf8");
    } catch { /* best-effort */ }
  }
}

function empty(): IntegrationIndex {
  return { version: "", integrations: [] };
}

// Augment listCatalog output with manifest state so the UI renders one object.
export async function listWithState(installer: IntegrationInstaller): Promise<Array<IntegrationEntry & { state: IntegrationState }>> {
  const catalog = await installer.listCatalog();
  const manifest = installer.readManifest();
  return (catalog.integrations || []).map((entry) => ({
    ...entry,
    state: manifest[entry.slug] ?? { slug: entry.slug, installed: false, connected: false },
  }));
}
