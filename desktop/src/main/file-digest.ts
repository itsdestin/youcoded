// The ONE "stream a file into a hash" helper. Six near-identical copies lived in the
// downloaders, the updater, the model backfill and the Git installer; they differed
// only in algorithm and output encoding. Kept in its own tiny file so the updater and
// the backfill do not have to import the whole downloader.
import * as fs from 'fs';
import * as crypto from 'crypto';

export interface DigestShape {
  algo: 'sha256' | 'sha512';
  encoding: 'hex' | 'base64';
}

/** Streaming digest of a file — these files run to tens of GB; never buffered whole.
 *  WHY it resolves on 'end' (not 'close'): every copy did, and callers delete or rename
 *  the file right after. Rejects when the file cannot be read. */
export function fileDigest(file: string, shape: DigestShape): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(shape.algo);
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest(shape.encoding)));
  });
}

/** SHA-256 as lowercase hex: what every Hugging Face / GitHub / installer pin is. */
export function sha256Hex(file: string): Promise<string> {
  return fileDigest(file, { algo: 'sha256', encoding: 'hex' });
}
