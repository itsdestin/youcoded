// last-message-time.ts — when the last message in a saved conversation was sent, read from the end of its file.
//
// WHY (card #232, the "10m Idle" pill): a conversation reopened today was last used days ago, and no live event says so. A resume
// reads this once, off the main thread, and hands it to the session record. Only the last 64 KB is read, never the whole file.
import * as fs from 'fs';

const TAIL_BYTES = 64 * 1024;

const timeOf = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN);

/** A message somebody wrote: the person's own words or the assistant's text, not a tool call, a tool's answer or an app notice.
 *  Claude Code's lines and this app's own are told apart by shape. CC-coupled: docs/cc-dependencies.md → "Last message time". */
function isMessage(line: any): boolean {
  if (line?.type === 'user-message') return !line.data?.injected;
  if (line?.type === 'assistant-text') return true;
  if (line?.isMeta || line?.isSidechain) return false;
  const content = line?.message?.content;
  if (line?.type === 'user') return !!line.promptId && (typeof content === 'string' || (Array.isArray(content) && content.some((b: any) => b?.type === 'text')));
  if (line?.type === 'assistant') return Array.isArray(content) && content.some((b: any) => b?.type === 'text');
  return false;
}

/** The time in ms, or null when the file is missing or says nothing. No message in the tail (a long run of tool calls) = the last
 *  line's own time, which is close enough and never later than the truth by more than that run. */
export async function readLastMessageAt(file: string): Promise<number | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    const length = Math.min(TAIL_BYTES, size);
    if (!length) return null;
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    let fallback: number | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let parsed: any;
      try { parsed = JSON.parse(lines[i]); } catch { continue; } // the first line of the piece is usually cut in half
      const at = timeOf(parsed?.timestamp);
      if (!Number.isFinite(at)) continue;
      if (isMessage(parsed)) return at;
      fallback ??= at;
    }
    return fallback;
  } catch { return null; } // benign: an unreadable file only means the idle time counts from the reopening
  finally { await fh?.close().catch(() => {}); }
}
