// transcript-permission-mode.ts — the permission mode a Claude Code chat last had, read from its own transcript.
// WHY: it works with the Mesh off and for chats older than the control log. Claude Code writes `permissionMode` both in `permission-mode` records and on user lines.
import * as fs from 'fs';
import { BADGE_FOR_CC_MODE } from './claude-start-mode';

const BLOCK = 256 * 1024;
/** WHY a limit: the record is written every turn, so it sits near the end; a transcript without one must not be read for ever. */
const MAX_READ = 32 * 1024 * 1024;

function modeOfLine(line: Buffer): string | null {
  if (!line.includes('"permissionMode":')) return null;   // cheap test before parsing what may be a very long line
  try {
    const o = JSON.parse(line.toString('utf8'));
    // WHY top level and not a sidechain: a helper's mode, or the same words quoted inside a message, is not the chat's mode.
    return o.isSidechain !== true && typeof o.permissionMode === 'string' && o.permissionMode ? o.permissionMode : null;
  } catch { return null; /* benign: a half-written line says nothing */ }
}

/** The last recorded mode in the badge's names, a name we do not know as it is (the caller treats it as unknown), or null for none or no readable file. */
export async function lastTranscriptMode(jsonlPath: string): Promise<string | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(jsonlPath, 'r');
    let at = (await handle.stat()).size;
    const stop = Math.max(0, at - MAX_READ);
    let pieces: Buffer[] = [];   // the end of a line whose beginning is in an earlier block, in file order
    while (at > stop) {
      const size = Math.min(BLOCK, at - stop);
      at -= size;
      const block = Buffer.alloc(size);
      await handle.read(block, 0, size, at);
      let end = size;
      for (let i = block.lastIndexOf(10); i >= 0; i = i === 0 ? -1 : block.lastIndexOf(10, i - 1)) {
        const head = block.subarray(i + 1, end);
        const mode = modeOfLine(pieces.length ? Buffer.concat([head, ...pieces]) : head);
        if (mode) return BADGE_FOR_CC_MODE[mode] ?? mode;
        pieces = []; end = i;
      }
      pieces.unshift(block.subarray(0, end));
    }
    const first = at === 0 ? modeOfLine(Buffer.concat(pieces)) : null;
    return first ? BADGE_FOR_CC_MODE[first] ?? first : null;
  } catch { return null; /* benign: no transcript here or unreadable: the chat starts the device's way */ }
  finally { await handle?.close().catch(() => {}); }
}
