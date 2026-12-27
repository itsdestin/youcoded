// Every chat this device holds, as a file in the Personal folder's Conversations/, so the Drive / iCloud and GitHub backups
// include chats that only ran on another device. Reads the Mesh's store; only ever writes a longer copy than what is there.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mirrorIn } from '../conversations/transcript-mirror';
import type { MeshService } from '../mesh/service';

type Held = Pick<MeshService, 'chats' | 'chatLines'>;
// Kinds that are copied between computers; the others stay where they ran (guards.ts PERSONAL_KEPT_HERE).
const FOLDER: Record<string, string> = { 'claude-code': 'claude', native: 'native' };
// Chat ids and project names arrive from other devices: a plain file name or nothing.
const plain = (s: string): boolean => /^[^/\\\0]+$/.test(s) && !s.startsWith('.');
const BATCH = 2000;

async function sizeOfAnyCopy(transcripts: string, name: string): Promise<number> {
  let dirs: string[] = [];
  try { dirs = await fs.promises.readdir(transcripts); } catch { return -1; } // benign: nothing there yet
  const sizes = await Promise.all(dirs.map((d) => fs.promises.stat(path.join(transcripts, d, name)).then((s) => s.size, () => -1)));
  return Math.max(-1, ...sizes);
}

export async function copyHeldChats(held: Held, conversationsDir: string): Promise<void> {
  // Built outside the synced folder, so a half-written file is never uploaded.
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'youcoded-held-'));
  let failed: unknown;
  try {
    for (const chat of await held.chats()) {
      const kind = FOLDER[chat.runtime];
      const id = chat.chatId.slice(chat.chatId.indexOf(':') + 1);
      const copy = chat.versions.find((v) => v.version === chat.mainVersion) ?? chat.versions[0];
      if (!kind || chat.deleted || !copy?.lines || !plain(id)) continue;
      const transcripts = path.join(conversationsDir, kind, 'transcripts');
      const tmp = path.join(scratch, 'chat.jsonl');
      try {
        if ((await sizeOfAnyCopy(transcripts, `${id}.jsonl`)) >= copy.bytes) continue;
        const out = await fs.promises.open(tmp, 'w', 0o600);
        try {
          for (let from = 0; from < copy.lines; from += BATCH) await out.writeFile(Buffer.concat(await held.chatLines(copy.version, from, Math.min(copy.lines, from + BATCH))));
        } finally { await out.close(); }
        const project = path.basename(chat.project ?? '');
        // The same guarded copy a local chat takes: never shrinks what is there, and keeps a copy that differs.
        await mirrorIn({ localJsonlPath: tmp, spaceTranscriptPath: path.join(transcripts, plain(project) ? project : 'chats', `${id}.jsonl`) });
      } catch (e) { failed ??= e; } // one unreadable chat must not keep the rest out of the backup
    }
  } finally { await fs.promises.rm(scratch, { recursive: true, force: true }); }
  if (failed) throw failed;
}
