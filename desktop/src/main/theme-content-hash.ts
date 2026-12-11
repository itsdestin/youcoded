import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

/**
 * Stable hash of a local theme's content (manifest + assets), used to detect
 * drift between a published theme and its local source. Hashes:
 *   - manifest.json with the `contentHash`, `source`, and `basePath` fields stripped
 *     (those fields are ephemeral / not part of the published payload)
 *   - all files under assets/, in sorted-path order
 *
 * preview.png is intentionally excluded — CI regenerates it, so including it
 * would make every published theme appear "drifted".
 */
// WHY two versions (2026-12-11 fresh review): the old hash ignored nested manifest values (colours, fonts),
// so editing them never showed "Publish update". The fixed hash counts every value, but every theme published
// before the fix has the OLD hash in the registry; comparing it with the new one would make each untouched
// published theme look edited after the update. New hashes therefore carry a `sha256v2:` prefix, and a
// registry hash without it is compared with the old way of hashing. Themes published from now on get the
// full check; older ones keep exactly the check they had until they are next published.
const CURRENT_PREFIX = 'sha256v2:';

export interface ThemeContentHashes {
  /** The hash written into a theme when it is published now. */
  current: string;
  /** The hash older app versions wrote: nested manifest values are not counted. */
  legacy: string;
}

export async function computeThemeContentHash(themeDir: string): Promise<string> {
  return (await computeThemeContentHashes(themeDir)).current;
}

export async function computeThemeContentHashes(themeDir: string): Promise<ThemeContentHashes> {
  const current = crypto.createHash('sha256');
  const legacy = crypto.createHash('sha256');

  // Manifest, with non-publishable fields stripped
  const manifestRaw = await fs.promises.readFile(path.join(themeDir, 'manifest.json'), 'utf-8');
  const manifest = JSON.parse(manifestRaw);
  delete manifest.contentHash;
  delete manifest.source;
  delete manifest.basePath;
  current.update('manifest:');
  legacy.update('manifest:');
  // Canonical JSON with recursively sorted keys counts every value.
  current.update(canonicalJson(manifest));
  // The old way: a key list passed to JSON.stringify also filters every NESTED object.
  legacy.update(JSON.stringify(manifest, Object.keys(manifest).sort()));

  // Assets — recursive walk, sorted paths
  const assetsDir = path.join(themeDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    const files = await walk(assetsDir);
    files.sort();
    for (const abs of files) {
      const rel = path.relative(themeDir, abs).replace(/\\/g, '/');
      const data = await fs.promises.readFile(abs);
      for (const h of [current, legacy]) {
        h.update(`asset:${rel}:${data.length}:`);
        h.update(data);
      }
    }
  }

  return { current: `${CURRENT_PREFIX}${current.digest('hex')}`, legacy: `sha256:${legacy.digest('hex')}` };
}

/** The local hash to compare with a registry entry's hash: the same version the entry was published with. */
export function localHashFor(registryHash: string | null | undefined, hashes: ThemeContentHashes): string {
  return typeof registryHash === 'string' && registryHash.startsWith(CURRENT_PREFIX) ? hashes.current : hashes.legacy;
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else out.push(full);
  }
  return out;
}

/** JSON text with object keys sorted at every depth, so equal content hashes equally. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}
