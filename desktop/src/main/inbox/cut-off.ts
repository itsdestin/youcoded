// Did a Claude Code conversation's last reply reach an ending? Asked only for a chat the app itself saw working when
// it closed (inbox-store.ts `working`), so a stale mark alone never claims a cut-off.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ccProjectSlug } from '../slug-encoding';
import { reportFailure } from '../report-failure';

const TAIL_BYTES = 512 * 1024;

export const ccTranscriptPath = (conversationId: string, cwd: string): string =>
  path.join(os.homedir(), '.claude', 'projects', ccProjectSlug(cwd), `${conversationId}.jsonl`);

/** true: it ended. false: it did not. null: the file cannot say, so nothing is shown. */
export async function replyFinished(file: string): Promise<boolean | null> {
  let text: string;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      text = buffer.toString('utf8');
    } finally { await handle.close(); }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') reportFailure({ where: 'Inbox', what: 'read a conversation', cause: e });
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let line: { type?: string; isSidechain?: boolean; isMeta?: boolean; message?: { model?: string; stop_reason?: string | null } };
    try { line = JSON.parse(lines[i]); } catch { continue; } // benign: a blank or half-read line
    if (line.isSidechain || line.isMeta || (line.type !== 'user' && line.type !== 'assistant')) continue;
    // Claude Code's own placeholder, written on reopening, is not the reply.
    if (line.type === 'assistant' && line.message?.model === '<synthetic>') continue;
    return line.type === 'assistant' && !!line.message?.stop_reason && line.message.stop_reason !== 'tool_use';
  }
  return null;
}
