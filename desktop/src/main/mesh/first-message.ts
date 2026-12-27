// The name a chat goes by before anyone or anything has named it: its first message, read from its file BY THE SAME RULE the list on the device that holds the file uses, per kind of chat.
// WHY one place: the other devices have only what is published, and a rule that knows one file format shows "Untitled" for every other kind.
import fs from 'fs';
import { openingName } from '../harness/session-store';
import { agyName } from '../agy/store';
import { readSessionTranscriptMeta } from '../session-browser';
import type { MeshChatKind } from '../../shared/mesh-chat-kind';

/** Bounded like the list's own reading of a head. */
const HEAD_BYTES = 262_144;
async function headLines(file: string): Promise<unknown[]> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    const lines = buf.toString('utf8', 0, bytesRead).split('\n');
    return lines.flatMap((l) => { try { return l.trim() ? [JSON.parse(l) as unknown] : []; } catch { return []; /* benign: a cut or torn line */ } });
  } finally { await fh.close(); }
}

const READERS: Record<MeshChatKind, (file: string) => Promise<string | null | undefined>> = {
  'claude-code': async (file) => (await readSessionTranscriptMeta(file, true)).fallbackTitle,
  native: async (file) => openingName(await headLines(file)),
  antigravity: async (file) => agyName(await headLines(file)),
};

export async function firstMessageName(kind: MeshChatKind, file: string): Promise<string | null> {
  return (await READERS[kind](file)) || null;
}
