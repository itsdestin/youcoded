import * as fs from 'fs';
import { createHash } from 'crypto';

/**
 * The read-before-edit gate's "unchanged since you read it".
 *
 * A content hash, not an mtime: `touch` or `git checkout` bumps mtime without
 * changing bytes, and an edit inside one coarse clock tick keeps it. Prefixed with
 * the byte length.
 */
export function fingerprintOf(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return `${b.length}:${createHash('sha256').update(b).digest('hex')}`;
}

/** Fingerprint of a file's bytes on disk. Rejects like fs.promises.readFile. */
export async function fingerprintFile(absPath: string): Promise<string> {
  return fingerprintOf(await fs.promises.readFile(absPath));
}

/** Same fingerprint, hashed as the file streams: hashing 50 MB in one go stalls
 *  the main process (~36 ms). */
export function fingerprintFileInPieces(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let length = 0;
    fs.createReadStream(absPath, { highWaterMark: 256 * 1024 })
      .on('data', (chunk: Buffer | string) => {
        const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        length += b.length;
        hash.update(b);
      })
      .on('error', reject)
      .on('end', () => resolve(`${length}:${hash.digest('hex')}`));
  });
}
