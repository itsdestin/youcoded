// Reads an export and writes the chats into a folder. Runs inside worker.ts so a large history never freezes a window.
// Never overwrites a file, and remembers what it brought in so a second run skips it.
import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import type { ChatImportCounts, ChatImportProgress, ChatImportResult } from '../../shared/chat-import-types';
import { atomicWrite } from '../atomic-write';
import { conversationEntries, listZip, openEntry, ImportError, MAX_ENTRY_BYTES } from './zip-reader';
import { jsonArrayItems, MAX_ITEM_BYTES } from './json-array';
import { parseChat, type Chat } from './parse-export';
import { chatMarker, chatMarkdown, dateOf, fileName, indexMarkdown, titleOf, INDEX_MARKER, SOURCE_NAME, type IndexRow } from './markdown';

/** Hidden file in the folder: which chats are already here. */
export const RECORD_NAME = '.imported-chats.json';
const MAX_CHATS = 200_000;
const SAVE_EVERY = 100;

export interface RunOptions {
  filePath: string;
  folder: string;
  dryRun: boolean;
  onProgress?: (p: ChatImportProgress) => void;
  cancelled?: () => boolean;
  maxItemBytes?: number;
}

interface Part { size: number; open: () => Promise<Readable> }

/** The conversations files inside a .zip, or the file itself (some computers unzip downloads on their own). */
async function parts(filePath: string): Promise<Part[]> {
  if (/\.json$/i.test(filePath)) {
    const size = (await fs.promises.stat(filePath)).size;
    if (size > MAX_ENTRY_BYTES) throw new ImportError('too-big');
    return [{ size, open: async () => fs.createReadStream(filePath) }];
  }
  const entries = conversationEntries(await listZip(filePath));
  if (!entries.length) throw new ImportError('not-export');
  return entries.map((e) => ({ size: e.size, open: () => openEntry(filePath, e) }));
}

async function readRecord(folder: string): Promise<Record<string, IndexRow>> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(path.join(folder, RECORD_NAME), 'utf8'));
    return parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {};
  } catch {
    return {}; // benign: no earlier import, or a spoiled record; the marker in each file still stops copies
  }
}

/** How many chats were imported into this folder; undefined when it is not an import folder. */
export async function importedChatCount(folder: string): Promise<number | undefined> {
  return Object.keys(await readRecord(folder)).length || undefined;
}

/** Writes the chat under a name nobody else holds. Returns its path inside the folder, and whether it was already there. */
async function writeChat(folder: string, chat: Chat): Promise<{ file: string; existed: boolean }> {
  const sub = SOURCE_NAME[chat.source];
  await fs.promises.mkdir(path.join(folder, sub), { recursive: true });
  const base = fileName(chat);
  const body = chatMarkdown(chat);
  const marker = chatMarker(chat);
  for (let n = 1; n <= 10_000; n++) {
    const file = `${sub}/${base}${n === 1 ? '' : ` (${n})`}.md`;
    const full = path.join(folder, file);
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(full, 'wx');
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw new ImportError('disk', String(e?.message ?? e));
      if (await startsWith(full, marker)) return { file, existed: true };
      continue;
    }
    try {
      await handle.writeFile(body);
    } catch (e: any) {
      // Ours, and only half there: left in place, the next run would count it as imported.
      await handle.close();
      await fs.promises.rm(full, { force: true });
      throw new ImportError('disk', String(e?.message ?? e));
    }
    await handle.close();
    return { file, existed: false };
  }
  throw new ImportError('disk', 'too many files with the same name');
}

async function startsWith(file: string, text: string): Promise<boolean> {
  const want = Buffer.from(text);
  try {
    const handle = await fs.promises.open(file, 'r');
    try {
      const got = Buffer.alloc(want.length);
      await handle.read(got, 0, want.length, 0);
      return got.equals(want);
    } finally { await handle.close(); }
  } catch {
    return false; // benign: unreadable, so it is treated as someone else's and left alone
  }
}

async function writeListings(folder: string, chats: Record<string, IndexRow>): Promise<void> {
  await atomicWrite(path.join(folder, RECORD_NAME), JSON.stringify({ version: 1, chats }));
  // An Index.md the person wrote themselves is left alone.
  let name = 'Index.md';
  try {
    if (!(await fs.promises.readFile(path.join(folder, name), 'utf8')).startsWith(INDEX_MARKER)) name = 'Imported chats index.md';
  } catch { /* benign: no index yet */ }
  await atomicWrite(path.join(folder, name), indexMarkdown(Object.values(chats)));
}

export async function runImport(opts: RunOptions): Promise<ChatImportResult> {
  const { filePath, folder, dryRun } = opts;
  let imported = 0;
  let record: Record<string, IndexRow> = {};
  let unsaved = 0;
  try {
    const files = await parts(filePath);
    const total = files.reduce((n, p) => n + p.size, 0) || 1;
    record = await readRecord(folder);
    const counts: ChatImportCounts = { source: 'chatgpt', found: 0, already: 0, unreadable: 0, empty: 0 };
    let recognised = 0;
    let read = 0;
    let seenChats = 0;
    let lastReport = 0;
    const seen = new Set<string>();
    if (!dryRun) await fs.promises.mkdir(folder, { recursive: true });

    for (const part of files) {
      const stream = await part.open();
      let inPart = 0;
      const counted = async function* () {
        for await (const chunk of stream) { inPart += (chunk as Buffer).length; yield chunk as Buffer; }
      };
      for await (const item of jsonArrayItems(counted(), opts.maxItemBytes ?? MAX_ITEM_BYTES)) {
        if (opts.cancelled?.()) {
          if (unsaved) await writeListings(folder, record);
          return { ok: true, cancelled: true, imported, folder };
        }
        if (++seenChats > MAX_CHATS) throw new ImportError('too-big');
        const now = Date.now();
        if (now - lastReport > 200) {
          lastReport = now;
          opts.onProgress?.({ percent: Math.min(99, ((read + inPart) / total) * 100), chats: seenChats });
        }
        const chat = parseChat(item);
        if (!chat) { counts.unreadable++; continue; }
        if (!recognised++) counts.source = chat.source;
        if (!chat.messages.length) { counts.empty++; continue; }
        const key = `${chat.source}:${chat.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        counts.found++;
        if (Object.hasOwn(record, key)) { counts.already++; continue; }
        if (dryRun) continue;
        const written = await writeChat(folder, chat);
        record[key] = { source: chat.source, file: written.file, title: titleOf(chat), date: dateOf(chat.created) };
        if (written.existed) counts.already++; else imported++;
        if (++unsaved >= SAVE_EVERY) { await writeListings(folder, record); unsaved = 0; }
      }
      read += part.size;
    }
    // Nothing looked like either app's chats: it is some other conversations.json.
    if (!recognised) return { ok: false, error: 'not-export' };
    if (!dryRun) await writeListings(folder, record);
    return { ok: true, cancelled: false, counts, imported, folder };
  } catch (e: any) {
    // Keep what was written, so trying again does not start over.
    if (unsaved) await writeListings(folder, record).catch(() => { /* benign: the markers in the files still stop copies */ });
    const wrote = imported ? { imported } : {};
    if (e instanceof ImportError) return { ok: false, error: e.code, detail: e.message === e.code ? undefined : e.message, ...wrote };
    const disk = ['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(e?.code);
    return { ok: false, error: disk ? 'disk' : 'failed', detail: String(e?.message ?? e), ...wrote };
  }
}
