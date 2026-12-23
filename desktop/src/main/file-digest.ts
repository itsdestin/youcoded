// Stream a file into a hash. Its own file so callers need not import the downloader.
import * as fs from 'fs';
import * as crypto from 'crypto';

export interface DigestShape {
  algo: 'sha256' | 'sha512';
  encoding: 'hex' | 'base64';
}

/** Streamed: files run to tens of GB. Rejects when the file cannot be read. */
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
