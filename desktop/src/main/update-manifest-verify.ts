// Verifies a downloaded update before it is run: ed25519 signature over `youcoded-release.json`, the file's
// SHA-256 and size, and a version that matches the tag and is newer than the running one. The caller supplies
// the public key, so tests use their own.

import fs from 'fs';
import crypto from 'crypto';
import { UpdateInstallError } from './update-installer';
import { sha256Hex } from './file-digest';

export interface ReleaseAsset {
  name: string;
  sha256: string; // lowercase hex
  size: number;
}

export interface ReleaseManifest {
  version: string;
  assets: ReleaseAsset[];
}

/** Parse + shape-check the manifest JSON. Throws verify-failed on anything off. */
export function parseReleaseManifest(bytes: Buffer | string): ReleaseManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString());
  } catch {
    throw new UpdateInstallError('verify-failed', 'manifest is not valid JSON');
  }
  if (!raw || typeof raw !== 'object') throw new UpdateInstallError('verify-failed', 'manifest is not an object');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== 'string' || !obj.version.trim()) {
    throw new UpdateInstallError('verify-failed', 'manifest has no version');
  }
  if (!Array.isArray(obj.assets) || obj.assets.length === 0) {
    throw new UpdateInstallError('verify-failed', 'manifest has no assets');
  }
  const assets: ReleaseAsset[] = obj.assets.map((a, i) => {
    const e = a as Record<string, unknown>;
    if (typeof e?.name !== 'string' || typeof e?.sha256 !== 'string' || typeof e?.size !== 'number') {
      throw new UpdateInstallError('verify-failed', `manifest asset ${i} is malformed`);
    }
    if (!/^[0-9a-f]{64}$/i.test(e.sha256)) {
      throw new UpdateInstallError('verify-failed', `manifest asset ${i} has a bad sha256`);
    }
    return { name: e.name, sha256: e.sha256.toLowerCase(), size: e.size };
  });
  return { version: obj.version.trim(), assets };
}

/**
 * Verify the detached ed25519 signature over the manifest's RAW bytes. Returns
 * true/false; never throws on a bad signature (a malformed key still throws,
 * which is a build error, not an attack). ed25519 uses the `null` algorithm.
 */
export function verifyManifestSignature(manifestBytes: Buffer, signature: Buffer, publicKeyPem: string): boolean {
  const key = crypto.createPublicKey(publicKeyPem);
  try {
    return crypto.verify(null, manifestBytes, key, signature);
  } catch {
    // A signature of the wrong length/format for the algorithm makes verify()
    // throw rather than return false — treat that as "not valid".
    return false;
  }
}

/** SHA-256 of a file, streamed so a 150 MB installer isn't held in memory. */
export function hashFileSha256(filePath: string): Promise<string> {
  // update-service and the updater tests import this name.
  return sha256Hex(filePath);
}

/** Normalize a version/tag: drop a leading `v` and surrounding whitespace. */
export function normalizeVersion(v: string): string {
  return v.trim().replace(/^v/i, '');
}

/** Semver-style compare (1, -1, 0). A full release outranks its pre-releases (`1.3.0` > `1.3.0-beta.77`):
 *  dropping the suffix would strand beta testers. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const s = normalizeVersion(v).split('+')[0]; // build metadata never orders
    const dash = s.indexOf('-');
    const core = (dash === -1 ? s : s.slice(0, dash)).split('.').map((n) => parseInt(n, 10) || 0);
    const pre = dash === -1 ? [] : s.slice(dash + 1).split('.');
    return { core, pre };
  };
  const A = split(a), B = split(b);
  for (let i = 0; i < Math.max(A.core.length, B.core.length); i++) {
    const d = (A.core[i] ?? 0) - (B.core[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (A.pre.length === 0 || B.pre.length === 0) {
    return A.pre.length === B.pre.length ? 0 : A.pre.length === 0 ? 1 : -1;
  }
  const isNum = (p: string) => /^\d+$/.test(p);
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    const pa = A.pre[i], pb = B.pre[i];
    if (pa === undefined) return -1; // `beta` < `beta.71`
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    if (isNum(pa) && isNum(pb)) return Number(pa) > Number(pb) ? 1 : -1;
    if (isNum(pa) !== isNum(pb)) return isNum(pa) ? -1 : 1; // semver: numbers sort below words
    return pa > pb ? 1 : -1;
  }
  return 0;
}

export interface VerifyUpdateInput {
  /** Path to the downloaded installer on disk. */
  filePath: string;
  /** The installer's filename, matched against a manifest asset `name`. */
  fileName: string;
  /** Raw bytes of youcoded-release.json. */
  manifestBytes: Buffer;
  /** Raw bytes of youcoded-release.json.sig. */
  signatureBytes: Buffer;
  /** The release tag we downloaded from (e.g. `v1.3.0`). */
  tag: string;
  /** The version currently running (app.getVersion()). */
  currentVersion: string;
  /** The public key to trust (embedded key in production). */
  publicKeyPem: string;
  /** The highest version this machine has ever run (persisted by update-service). A signed but
   *  OLDER release than this is refused even if it is newer than the running version. */
  highestInstalledVersion?: string | null;
}

/** Full gate. Rejects 'signature-invalid' (no retry: forged or wrong key) or 'verify-failed'
 *  (hash, size, version or shape; retry once, a download can be corrupted). */
export async function verifyDownloadedUpdate(input: VerifyUpdateInput): Promise<ReleaseManifest> {
  const { filePath, fileName, manifestBytes, signatureBytes, tag, currentVersion, publicKeyPem, highestInstalledVersion } = input;

  // 1. Signature first — a manifest we can't trust tells us nothing.
  if (!verifyManifestSignature(manifestBytes, signatureBytes, publicKeyPem)) {
    throw new UpdateInstallError('signature-invalid', 'manifest signature did not verify');
  }

  // 2. Shape.
  const manifest = parseReleaseManifest(manifestBytes);

  // 3. Version must match the tag we fetched, and be newer than what we run.
  if (normalizeVersion(manifest.version) !== normalizeVersion(tag)) {
    throw new UpdateInstallError('verify-failed', `manifest version ${manifest.version} != tag ${tag}`);
  }
  if (compareVersions(manifest.version, currentVersion) <= 0) {
    throw new UpdateInstallError('verify-failed', `refusing downgrade: ${manifest.version} <= running ${currentVersion}`);
  }

  // "Newer than running" alone allows offering an old signed build to a downgraded or reinstalled machine.
  if (highestInstalledVersion && compareVersions(manifest.version, highestInstalledVersion) < 0) {
    throw new UpdateInstallError('older-than-installed', `refusing rollback: ${manifest.version} < highest installed ${highestInstalledVersion}`);
  }

  // 4. This file's integrity.
  const entry = manifest.assets.find((a) => a.name === fileName);
  if (!entry) {
    throw new UpdateInstallError('verify-failed', `no manifest entry for ${fileName}`);
  }
  // Async: runs on the download path.
  const actualSize = (await fs.promises.stat(filePath)).size;
  if (actualSize !== entry.size) {
    throw new UpdateInstallError('verify-failed', `size ${actualSize} != manifest ${entry.size}`);
  }
  const actualHash = await hashFileSha256(filePath);
  if (actualHash.toLowerCase() !== entry.sha256.toLowerCase()) {
    throw new UpdateInstallError('verify-failed', 'sha256 mismatch');
  }
  return manifest;
}
