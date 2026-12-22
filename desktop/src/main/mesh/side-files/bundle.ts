// The one file that carries a chat's side files between two devices: either the LIST of what there is, or the wanted files. The same list and wants always make the same bytes,
// which is what lets a cut download continue: the holder makes the file again and the asker's pieces still fit (the transfer checks the whole file's SHA-256).
//   YCSIDE1\n  then  {"list":[[key,size,mtimeMs]…],"partial":bool}\n            (a list)
//   YCSIDE1\n  then for each file  {"k":key,"from":n,"len":n}\n <len bytes> {"sha":"<hex of the file's first from+len bytes>"}\n
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isRewritable, type SideList } from './list';
import type { SideWant } from '../files/fetch-wire';

const MAGIC = 'YCSIDE1\n';
const PIECE = 1024 * 1024;
export interface Listed { key: string; size: number; mtimeMs: number }

/** Hand bytes [from, to) of an open file to `each`, a piece at a time (the app has one thread). */
export async function readRange(fh: fsp.FileHandle, from: number, to: number, each: (b: Buffer) => unknown): Promise<void> {
  const buf = Buffer.allocUnsafe(Math.min(PIECE, Math.max(1, to - from)));
  for (let at = from; at < to;) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, to - at), at);
    if (bytesRead === 0) throw new Error('the file became shorter while it was read');
    await each(buf.subarray(0, bytesRead)); at += bytesRead;
  }
}

/** A rewritten file is small; past this it is not one we know, and it is left out (the asker then reports it missing). */
const REWRITTEN_MAX = 64 * 1024 * 1024;
/** `partial`: this device knows it does not have all of the chat's side files itself. `pastOf`: the versions a rewritten file grew from (lineage.ts). */
export async function packBundle(list: SideList, want: SideWant[] | undefined, file: string, signal: AbortSignal, partial = false, pastOf?: (key: string, bytes: Buffer) => Promise<string[]>): Promise<void> {
  const out = await fsp.open(file, 'w', 0o600);
  try {
    let at = 0;
    const write = async (b: Buffer | string): Promise<void> => { const x = Buffer.from(b); await out.write(x, 0, x.length, at); at += x.length; };
    await write(MAGIC);
    if (!want) { await write(`${JSON.stringify({ list: [...list].map(([k, v]) => [k, v.size, Math.floor(v.mtimeMs)]), partial })}\n`); return; }
    for (const w of want) {
      if (signal.aborted) throw new Error('stopped');
      const have = list.get(w.key);       // only names this device listed itself are ever opened
      if (!have) continue;
      const src = await fsp.open(have.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(() => null /* benign: gone or replaced by a link since it was listed */);
      if (!src) continue;
      try {
        const { size } = await src.stat();
        let h = createHash('sha256'); let from = 0;
        if (isRewritable(w.key)) {
          if (size > REWRITTEN_MAX) continue;
          // WHY read once, whole: the version told must be the version of exactly the bytes sent, whatever is being written meanwhile
          const bytes = await src.readFile();
          const past = pastOf ? await pastOf(w.key, bytes) : [];
          await write(`${JSON.stringify({ k: w.key, from: 0, len: bytes.length })}\n`);
          await write(bytes);
          await write(`${JSON.stringify({ sha: createHash('sha256').update(bytes).digest('hex'), past })}\n`);
          continue;
        }
        if (w.have > 0 && w.have <= size) {
          await readRange(src, 0, w.have, (b) => h.update(b));
          if (h.copy().digest('hex') === w.sha) from = w.have; else h = createHash('sha256');
        }
        await write(`${JSON.stringify({ k: w.key, from, len: size - from })}\n`);
        await readRange(src, from, size, async (b) => { h.update(b); await write(b); });
        await write(`${JSON.stringify({ sha: h.digest('hex') })}\n`);
      } finally { await src.close(); }
    }
  } finally { await out.close(); }
}

async function lineAt(fh: fsp.FileHandle, at: number, max: number): Promise<{ text: string; next: number }> {
  const parts: Buffer[] = [];
  for (let pos = at; pos - at < max;) {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (bytesRead === 0) break;
    const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
    if (nl >= 0) { parts.push(buf.subarray(0, nl)); return { text: Buffer.concat(parts).toString('utf8'), next: pos + nl + 1 }; }
    parts.push(buf.subarray(0, bytesRead)); pos += bytesRead;
  }
  throw new Error('a side-files bundle is cut short');
}
async function opened<T>(file: string, run: (fh: fsp.FileHandle, start: number, size: number) => Promise<T>): Promise<T> {
  const fh = await fsp.open(file, 'r');
  try {
    const m = await lineAt(fh, 0, 64);
    if (`${m.text}\n` !== MAGIC) throw new Error('not a side-files bundle');
    return await run(fh, m.next, (await fh.stat()).size);
  } finally { await fh.close(); }
}

export async function readListing(file: string): Promise<{ items: Listed[]; partial: boolean }> {
  return opened(file, async (fh, start) => {
    const j = JSON.parse((await lineAt(fh, start, 64 * PIECE)).text) as { list?: unknown; partial?: unknown };
    if (!Array.isArray(j.list)) throw new Error('not a list');
    const items = j.list.filter((e): e is [string, number, number] => Array.isArray(e) && typeof e[0] === 'string' && Number.isSafeInteger(e[1]) && Number.isSafeInteger(e[2])).map(([key, size, mtimeMs]) => ({ key, size, mtimeMs }));
    return { items, partial: j.partial === true };
  });
}

export interface Entry {
  key: string; from: number; len: number;
  /** The new bytes, a piece at a time. */
  data(each: (b: Buffer) => unknown): Promise<void>;
  /** SHA-256 (hex) of the holder's whole file, as it was sent. */
  sha(): Promise<string>;
  /** For a rewritten file: the versions it grew from. */
  past: string[];
}
export async function unpackEach(file: string, each: (e: Entry) => Promise<void>): Promise<void> {
  await opened(file, async (fh, start, size) => {
    for (let at = start; at < size;) {
      const head = await lineAt(fh, at, 8192);
      const h = JSON.parse(head.text) as { k?: unknown; from?: unknown; len?: unknown };
      if (typeof h.k !== 'string' || !Number.isSafeInteger(h.from) || !Number.isSafeInteger(h.len) || (h.len as number) < 0 || (h.from as number) < 0 || head.next + (h.len as number) > size) throw new Error('a side-files bundle is damaged');
      const end = head.next + (h.len as number);
      const trailer = await lineAt(fh, end, 4096);
      const { sha, past } = JSON.parse(trailer.text) as { sha?: unknown; past?: unknown };
      await each({ key: h.k, from: h.from as number, len: h.len as number, data: (cb) => readRange(fh, head.next, end, cb), sha: async () => String(sha), past: Array.isArray(past) ? past.filter((v): v is string => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v)).slice(-64) : [] });
      at = trailer.next;
    }
  });
}
