// A short stamp of what the theme store lists for a theme's files, so a theme edited without a version bump still offers
// Update. Built from `fileHashes`, or `contentHash` on older entries. An install stamped with one kind stays quiet when
// the registry switches kinds: a missed Update, never a false one.
// Pure JS (no node crypto): main records and the renderer compares the same string.

export interface FingerprintSource {
  fileHashes?: Record<string, string>;
  contentHash?: string;
}

// cyrb53-style hash with two seeds: only has to notice change (the installer's SHA-256 protects the download).
function hash53(str: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/**
 * The stamp for a registry entry, or undefined when it lists nothing to compare. The prefix names the kind of evidence so
 * one kind is never compared with the other.
 */
export function themeFingerprint(entry: FingerprintSource | null | undefined): string | undefined {
  if (!entry) return undefined;
  const fh = entry.fileHashes;
  if (fh && typeof fh === 'object' && Object.keys(fh).length > 0) {
    // Sorted so key order in the registry file can never change the stamp.
    const canon = Object.keys(fh).sort().map(k => `${k}=${String(fh[k]).toLowerCase()}`).join('\n');
    return `fh:${hash53(canon, 0)}${hash53(canon, 1)}`;
  }
  if (typeof entry.contentHash === 'string' && entry.contentHash) return `ch:${entry.contentHash.toLowerCase()}`;
  return undefined;
}

/** True only when BOTH sides carry the same kind of stamp and they differ; missing either side is "no news". */
export function themeFilesChanged(recorded: string | undefined, listed: string | undefined): boolean {
  if (!recorded || !listed) return false;
  if (recorded.slice(0, 3) !== listed.slice(0, 3)) return false;
  return recorded !== listed;
}
