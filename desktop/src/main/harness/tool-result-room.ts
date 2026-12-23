// Sizes a tool result to the room left in the window (one large Read can make a small window
// unsendable). Cut BEFORE history and transcript, so user, model and reopened chat see the same text.
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { spillDirFor, sweepOldSpillFilesOnce } from './tools/spill-paths';

// Deliberately pessimistic (history estimator uses 4; code measured ~3): an over-cut is recoverable.
const CAP_CHARS_PER_TOKEN = 3;
// Floor however little room is left; compaction is the way out of a full window.
const MIN_RESULT_CHARS = 2_000;

export interface RoomCapOpts {
  // The tool's "how to get the rest" sentence.
  hint?: string;
  // Keep only the beginning (Read: the rest is the next offset).
  headOnly?: boolean;
  savedPath?: string;
}

/** Cap `text` to `roomTokens`, keeping both ends (80/20, as tools/truncate.ts): the exit code and
 * saved-output path are at the end. */
export function capResultToRoom(text: string, roomTokens: number, opts: RoomCapOpts = {}): string {
  const allowed = Math.max(MIN_RESULT_CHARS, Math.floor(roomTokens * CAP_CHARS_PER_TOKEN));
  if (text.length <= allowed) return text;
  const dropped = text.length - allowed;
  const saved = opts.savedPath ? ` The whole result is saved at ${opts.savedPath} — Read it with offset/limit.` : '';
  const why = `because only ${allowed.toLocaleString()} fit in the room left in this model's context window.${saved}${opts.hint ? ` ${opts.hint}.` : ''}`;
  if (opts.headOnly) {
    return `${text.slice(0, allowed)}\n\n[truncated — ${dropped.toLocaleString()} more characters were dropped ${why}]`;
  }
  const head = Math.ceil(allowed * 0.8);
  return `${text.slice(0, head)}\n\n[truncated — ${dropped.toLocaleString()} characters from the middle were dropped ${why}]\n\n${text.slice(text.length - (allowed - head))}`;
}

// Read's file is already on disk and Bash saves its own full output.
const NO_SAVE = new Set(['Read', 'Bash', 'BashOutput']);

/** capResultToRoom, but first writes the whole text to the chat's spill folder (Read is allowed there
 * without asking; swept after 7 days), so no tool has to run twice. A failed write only loses the copy. */
export async function capResultAndSave(sessionId: string, toolName: string, text: string, roomTokens: number, hint?: string): Promise<string> {
  const headOnly = toolName === 'Read';
  const cut = capResultToRoom(text, roomTokens, { hint, headOnly });
  if (cut === text || NO_SAVE.has(toolName)) return cut;
  let savedPath: string | undefined;
  try {
    const dir = spillDirFor(sessionId);
    // Async: the main process serves every window.
    await fs.promises.mkdir(dir, { recursive: true });
    sweepOldSpillFilesOnce();
    savedPath = path.join(dir, `result-${toolName.replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}-${randomUUID()}.txt`);
    await fs.promises.writeFile(savedPath, text);
  } catch {
    savedPath = undefined;
  }
  return capResultToRoom(text, roomTokens, { hint, headOnly, savedPath });
}
