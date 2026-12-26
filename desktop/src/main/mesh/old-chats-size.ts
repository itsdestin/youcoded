// The figure beside "Keep specialists’ work from old chats": what this computer stores now for chats that only that switch keeps.
// A chat used in the last 30 days is kept on every computer anyway, so its files are not counted.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

const RECENT_MS = 30 * 86_400_000;

/** The folder one chat's side files are kept in, under `<mesh>/side/files` (the side-files engine uses this too). */
export const sideChatDir = (chat: string): string => createHash('sha256').update(chat).digest('hex').slice(0, 40);

async function bytesIn(dir: string): Promise<number> {
  const found = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] /* benign: nothing stored, or removed meanwhile */);
  let total = 0;
  for (const e of found) {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) total += await bytesIn(at);
    // WHY not a file with a second name: it is one file with the chat's own (a hard link), so it takes no extra space. A shared-block copy (Linux btrfs) cannot be told apart
    // cheaply and is counted.
    else total += await fsp.lstat(at).then((st) => (st.nlink > 1 ? 0 : st.size), () => 0 /* benign: removed meanwhile */);
  }
  return total;
}

/** `lastMs`: the time of the chat's last message; a chat with none known is left out. */
export async function oldChatsBytes(sideDir: string, chats: Array<{ chat: string; lastMs: number | null }>, now: number): Promise<number> {
  let total = 0;
  for (const c of chats) {
    if (c.lastMs === null || now - c.lastMs < RECENT_MS) continue;
    total += await bytesIn(path.join(sideDir, 'files', sideChatDir(c.chat)));
  }
  return total;
}
