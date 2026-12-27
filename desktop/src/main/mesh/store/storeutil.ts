// Small pure helpers of the chat store (split out of store.ts to keep it inside its line budget): line validation,
// the disk-full test.
import { StoreError } from './errors';

/** A line must be exactly one line: ends in 0x0a and has no other 0x0a. */
export function asLine(l: Uint8Array): Buffer {
  const b = Buffer.from(l.buffer, l.byteOffset, l.byteLength);
  if (b.length === 0 || b[b.length - 1] !== 0x0a || b.indexOf(0x0a) !== b.length - 1) throw new StoreError('bad-line');
  return b;
}

/** ENOSPC (disk full) or EDQUOT (quota): the one failure the store turns into the typed `disk-full` refusal (N5). */
export function isDiskFull(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}
