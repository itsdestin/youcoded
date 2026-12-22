// Two transcript-ownership rules that answer DIFFERENT questions; do not merge them.
//   firstCwd(file): which project this SESSION belongs to (first non-foreign cwd; a 200-line cap is safe).
//   r1CwdForDir(dir): which path a slug DIRECTORY encodes (only a cwd that re-slugs to the dirname;
//   scans WHOLE files, since a fork's matching cwd can appear late).
import fs from 'fs';
import path from 'path';
import { ccProjectSlug } from './slug-encoding';

export const R2_SCAN_CAP = 200;
const HEAD_BYTES = 512 * 1024;

/** A cwd recorded by a PEER platform's device (materialized transcript): never resolve it on this one. */
export function isForeignCwd(cwd: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return cwd.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(cwd);
}

function extractCwd(lineText: string): string | null {
  if (!lineText.includes('"cwd"')) return null;
  try {
    const cwd = (JSON.parse(lineText) as { cwd?: unknown }).cwd;
    return typeof cwd === 'string' && cwd ? cwd : null;
  } catch { return null; }
}

// Chunked: launch-time slug repair calls this for every transcript, and decoding the whole head is slow.
const HEAD_CHUNK_BYTES = 16 * 1024;

/** Session origin. `platform` is a test seam: the foreign-cwd filter is platform-relative. */
export async function firstCwd(filePath: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  return scanFirstCwd(filePath, platform).catch(() => null);
}

/** firstCwd, except an unreadable file THROWS instead of reading as "no cwd" —
 *  for callers that remember the answer and must never remember a failed read. */
export async function scanFirstCwd(filePath: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const accept = (line: string): string | null => {
    const cwd = extractCwd(line);
    return cwd && !isForeignCwd(cwd, platform) ? cwd : null;
  };
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    let pending = Buffer.alloc(0);
    let pos = 0;
    let lines = 0;
    while (pos < HEAD_BYTES && lines < R2_SCAN_CAP) {
      const want = Math.min(HEAD_CHUNK_BYTES, HEAD_BYTES - pos);
      const chunk = Buffer.alloc(want);
      const { bytesRead } = await fh.read(chunk, 0, want, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      pending = pending.length ? Buffer.concat([pending, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      // Split on the newline BYTE: 0x0A never occurs inside a multi-byte UTF-8
      // character, so a line is only decoded once it is complete.
      let start = 0;
      let nl: number;
      while (lines < R2_SCAN_CAP && (nl = pending.indexOf(0x0a, start)) !== -1) {
        lines++;
        const cwd = accept(pending.toString('utf8', start, nl));
        if (cwd) return cwd;
        start = nl + 1;
      }
      pending = pending.subarray(start);
    }
    // Text after the last newline (end of file, or cut at HEAD_BYTES) is still a line.
    if (lines < R2_SCAN_CAP && pending.length) return accept(pending.toString('utf8'));
    return null;
  }
  // A rejection inside `finally` REPLACES the return value, and session-browser.ts awaits this outside any try:
  // a failed close would blank the whole Resume Browser listing.
  finally { await fh?.close().catch(() => {}); }
}

/** Every cwd in the file (full read). */
export async function allCwds(filePath: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  let raw: string;
  try { raw = await fs.promises.readFile(filePath, 'utf8'); } catch { return []; }
  const out: string[] = [];
  for (const l of raw.split('\n')) {
    const cwd = extractCwd(l);
    if (cwd) out.push(cwd);
  }
  return out;
}

/** Directory identity: each file's first cwd, then every cwd. Lowercased compare for Windows case drift. */
export async function r1CwdForDir(dirPath: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const dirName = path.basename(dirPath).toLowerCase();
  let files: string[] = [];
  try { files = (await fs.promises.readdir(dirPath)).filter(f => f.endsWith('.jsonl')); } catch { return null; }
  for (const f of files) {
    const cwd = await firstCwd(path.join(dirPath, f), platform);
    if (cwd && ccProjectSlug(cwd).toLowerCase() === dirName) return cwd;
  }
  for (const f of files) {
    for (const cwd of await allCwds(path.join(dirPath, f), platform)) {
      if (!isForeignCwd(cwd, platform) && ccProjectSlug(cwd).toLowerCase() === dirName) return cwd;
    }
  }
  return null;
}
