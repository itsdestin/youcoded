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
export async function computeThemeContentHash(themeDir: string): Promise<string> {
  const hash = crypto.createHash('sha256');

  // Manifest, with non-publishable fields stripped
  const manifestRaw = await fs.promises.readFile(path.join(themeDir, 'manifest.json'), 'utf-8');
  const manifest = JSON.parse(manifestRaw);
  delete manifest.contentHash;
  delete manifest.source;
  delete manifest.basePath;
  hash.update('manifest:');
  // WHY: the old code passed a key list to JSON.stringify, and that list also
  // filters every NESTED object, so edits to colours, fonts and other nested
  // values never changed the hash (a published theme never showed "Publish
  // update"). Canonical JSON with recursively sorted keys counts every value.
  hash.update(canonicalJson(manifest));

  // Assets — recursive walk, sorted paths
  const assetsDir = path.join(themeDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    const files = await walk(assetsDir);
    files.sort();
    for (const abs of files) {
      const rel = path.relative(themeDir, abs).replace(/\\/g, '/');
      const data = await fs.promises.readFile(abs);
      hash.update(`asset:${rel}:${data.length}:`);
      hash.update(data);
    }
  }

  return `sha256:${hash.digest('hex')}`;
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
