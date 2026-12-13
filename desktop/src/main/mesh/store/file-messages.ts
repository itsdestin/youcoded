import * as fs from 'node:fs';
import { analyseLine } from './classify';

/**
 * Whole lines of a transcript file that are real conversation (a person's message or Claude's reply), read only.
 * WHY (run 14): the audit and the move's "is this copy behind the file" check counted EVERY line, so a single trailing bookkeeping line
 * (cost-state, last-prompt, a duration note) that one device had and the other lacked read as a difference, and flipped sides after a restart.
 * No message was ever missing. 0 when the file is gone or unreadable (then nothing is judged behind).
 */
export async function messageLinesOf(file: string, runtime: 'claude-code' = 'claude-code'): Promise<number> {
  let n = 0; let rest: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of fs.createReadStream(file)) {
      const b = Buffer.concat([rest, chunk as Buffer]); let from = 0;
      for (let i = b.indexOf(10, from); i >= 0; i = b.indexOf(10, from)) { if (analyseLine(runtime, b.subarray(from, i + 1)).conversation) n++; from = i + 1; }
      rest = b.subarray(from);
    }
  } catch { return 0; /* benign: an unreadable or missing file shows nothing missing; the older rule applies */ }
  return n;
}
