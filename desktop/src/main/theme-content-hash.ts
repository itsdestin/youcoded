import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

/**
 * Hash of a theme's manifest (minus `contentHash`, `source`, `basePath`) and assets/, to detect
 * drift from the published copy. preview.png is excluded: CI regenerates it.
 */
// Two versions: themes already published carry the old hash (no nested manifest values). Compare each
// registry hash with the version its prefix names, or untouched themes would look edited.
const CURRENT_PREFIX = 'sha256v2:';

export interface ThemeContentHashes {
  /** Written into a theme on publish. */
  current: string;
  /** Older app versions' hash: ignores nested manifest values. */
  legacy: string;
}

export async function computeThemeContentHash(themeDir: string): Promise<string> {
  return (await computeThemeContentHashes(themeDir)).current;
}

export async function computeThemeContentHashes(themeDir: string): Promise<ThemeContentHashes> {
  const current = crypto.createHash('sha256');
  const legacy = crypto.createHash('sha256');

  const manifestRaw = await fs.promises.readFile(path.join(themeDir, 'manifest.json'), 'utf-8');
  const manifest = JSON.parse(manifestRaw);
  delete manifest.contentHash;
  delete manifest.source;
  delete manifest.basePath;
  current.update('manifest:');
  legacy.update('manifest:');
  current.update(canonicalJson(manifest));
  // Legacy: a key list passed to JSON.stringify also filters every NESTED object.
  legacy.update(JSON.stringify(manifest, Object.keys(manifest).sort()));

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

/** The local hash of the same version as the registry entry's. */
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
