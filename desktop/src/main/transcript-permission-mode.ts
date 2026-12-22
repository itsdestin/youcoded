// transcript-permission-mode.ts — the permission mode a Claude Code chat last had, read from its own transcript.
// WHY: it works with the Mesh off and for chats older than the control log. Claude Code writes `permissionMode` both in `permission-mode` records and on user lines.
import * as fs from 'fs';
import { BADGE_FOR_CC_MODE } from './claude-start-mode';
import type { TranscriptMode } from './carried-start';

const BLOCK = 256 * 1024;
/** WHY a limit: the record is written every turn, so it sits near the end; a transcript without one must not be read for ever. */
const MAX_READ = 32 * 1024 * 1024;

interface Line { mode: string | null; at: number | null }

function readLine(line: Buffer): Line {
  const nothing: Line = { mode: null, at: null };
  if (!line.includes('"permissionMode":') && !line.includes('"timestamp":')) return nothing;   // cheap test before parsing what may be a very long line
  try {
    const o = JSON.parse(line.toString('utf8'));
    const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    // WHY top level and not a sidechain: a helper's mode, or the same words quoted inside a message, is not the chat's mode.
    const mode = o.isSidechain !== true && typeof o.permissionMode === 'string' && o.permissionMode ? o.permissionMode : null;
    return { mode, at: Number.isNaN(at) ? null : at };
  } catch { return nothing; /* benign: a half-written line says nothing */ }
}

/**
 * The last recorded mode in the badge's names (a name we do not know stays as it is; the caller treats it as unknown), with the times it was written between, or null for none or no readable file.
 * WHY two times: a `permission-mode` record carries none of its own, so it lies between the timed line before it and the timed line after it (or, with none after, the file's last change).
 */
export async function lastTranscriptMode(jsonlPath: string): Promise<TranscriptMode | null> {
  // WHY remembered by size and change time (review F7): the Resume screen asks on every selection, and a transcript with no mode record is read back a long way each time.
  let key: string;
  try { const s = await fs.promises.stat(jsonlPath); key = `${s.size}:${s.mtimeMs}`; } catch { return null; /* benign: no transcript here */ }
  const known = answered.get(jsonlPath);
  if (known?.key === key) return known.answer;
  const answer = await readTranscriptMode(jsonlPath);
  answered.delete(jsonlPath); answered.set(jsonlPath, { key, answer });
  if (answered.size > 200) answered.delete(answered.keys().next().value!);
  return answer;
}
const answered = new Map<string, { key: string; answer: TranscriptMode | null }>();

async function readTranscriptMode(jsonlPath: string): Promise<TranscriptMode | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(jsonlPath, 'r');
    const stat = await handle.stat();
    let at = stat.size;
    const stop = Math.max(0, at - MAX_READ);
    let mode: string | null = null;
    let later: number | null = null;   // the nearest timed line AFTER where the reading is
    let laterRaw: Buffer | null = null;   // the same, not parsed yet (only needed once a mode is found)
    let before = stat.mtimeMs;
    // Lines arrive newest first; true = enough is known.
    const take = (raw: Buffer): boolean => {
      // WHY not parsed (review F7): until a mode is found, lines that carry none are only kept in case their time is wanted
      if (mode === null && !raw.includes('"permissionMode":')) { if (raw.includes('"timestamp":')) laterRaw = raw; return false; }
      const l = readLine(raw);
      if (mode === null && l.mode !== null) {
        mode = BADGE_FOR_CC_MODE[l.mode] ?? l.mode;
        later = l.at === null && laterRaw ? readLine(laterRaw).at : later;
        if (later !== null) before = later;
      }
      if (l.at !== null) { later = l.at; if (mode !== null) return true; }
      return false;
    };
    const answer = (after: number | null): TranscriptMode | null => (mode === null ? null : { mode, ...(after === null ? {} : { after }), before });
    let pieces: Buffer[] = [];   // the end of a line whose beginning is in an earlier block, in file order
    while (at > stop) {
      const size = Math.min(BLOCK, at - stop);
      at -= size;
      const block = Buffer.alloc(size);
      await handle.read(block, 0, size, at);
      let end = size;
      for (let i = block.lastIndexOf(10); i >= 0; i = i === 0 ? -1 : block.lastIndexOf(10, i - 1)) {
        const head = block.subarray(i + 1, end);
        if (take(pieces.length ? Buffer.concat([head, ...pieces]) : head)) return answer(later);
        pieces = []; end = i;
      }
      pieces.unshift(block.subarray(0, end));
    }
    if (at === 0 && take(Buffer.concat(pieces))) return answer(later);
    return answer(null);
  } catch { return null; /* benign: no transcript here or unreadable: the chat starts the device's way */ }
  finally { await handle?.close().catch(() => {}); }
}
