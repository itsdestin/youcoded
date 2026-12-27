// How version-erase.ts reads what it compares: one line at a time, handing the app's thread back every few milliseconds. A chat can be hundreds of MB.
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { ChatStore } from './store';

/** Hands the thread back when a slice has run long. */
export function slicer(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 8) return;
    await new Promise<void>((r) => setImmediate(r));
    since = performance.now();
  };
}

/** A file's lines, each with its newline; a last line without one comes as it is. Holds one read block and one line. */
export async function* fileLines(file: string): AsyncGenerator<Buffer> {
  const fh = await fsp.open(file, 'r');
  try {
    let held: Buffer[] = [];
    for (;;) {
      const block = Buffer.allocUnsafe(1024 * 1024);
      const { bytesRead } = await fh.read(block, 0, block.length, null);
      if (!bytesRead) break;
      let at = 0;
      for (let nl = block.indexOf(10); nl >= 0 && nl < bytesRead; nl = block.indexOf(10, at)) {
        const piece = block.subarray(at, nl + 1);
        yield held.length ? Buffer.concat([...held, piece]) : piece;
        held = []; at = nl + 1;
      }
      if (at < bytesRead) held.push(block.subarray(at, bytesRead));
    }
    if (held.length) yield Buffer.concat(held);
  } finally { await fh.close(); }
}

/** A stored copy's lines, read in batches sized to stay around a few MB whatever the lines weigh. */
export async function* copyLines(store: ChatStore, local: Buffer): AsyncGenerator<Buffer> {
  const { lines } = await store.head(local);
  for (let from = 0, batch = 16; from < lines;) {
    const got = await store.read(local, 0, from, Math.min(lines, from + batch));
    if (got === 'evicted' || !got.length) return;
    let bytes = 0;
    for (const l of got) { bytes += l.length; yield l; }
    from += got.length;
    batch = bytes > 4 * 1024 * 1024 ? Math.max(1, batch >> 1) : Math.min(256, batch << 1);
  }
}

/** The ids a line records in its own fields (never words in a message): a tool call, a helper, a saved result. */
function idsOf(o: any): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => { if (typeof v === 'string' && v.length >= 6) out.push(v); };
  for (const b of Array.isArray(o?.message?.content) ? o.message.content : []) {
    if (b?.type === 'tool_use') add(b.id);
    if (b?.type === 'tool_result') add(b.tool_use_id);
  }
  add(o?.toolUseResult?.agentId);
  const saved = o?.toolUseResult?.persistedOutputPath;
  if (typeof saved === 'string') add(saved.split(/[\\/]/).pop()!.split('.')[0]);
  add(o?.data?.toolUseId); add(o?.data?.toolCallId);
  return out;
}

/** What the lines that go, and the lines that stay, refer to. */
export class Refs {
  readonly gone = new Set<string>();
  readonly kept = new Set<string>();
  /** `ids`: helper and result ids of the files there are. `attached`: hashes of paths a message may name (side-files/list.ts attachmentFolder). */
  constructor(private readonly ids: Set<string>, private readonly attached: Set<string>) {}
  feed(line: Buffer, isGone: boolean): void {
    const into = isGone ? this.gone : this.kept;
    let o: unknown = null;
    const text = line.toString('utf8');
    try { o = JSON.parse(text); } catch { /* benign: not a whole line: only its text is looked at */ }
    for (const id of idsOf(o)) into.add(id);
    // only towards KEEPING: an id a staying line so much as mentions is not removed
    if (!isGone) for (const t of this.ids) if (!into.has(t) && line.includes(t)) into.add(t);
    if (this.attached.size) this.#paths(o ?? text, into);
  }
  // an attached file is named by its whole path; a path may hold spaces, so every start and end is tried
  #paths(line: unknown, into: Set<string>): void {
    const look = (s: string): void => {
      for (const piece of s.split(/[\n\r"'<>|]/)) {
        const starts = [...piece.matchAll(/(?:^|[\s=(\[:])((?:[A-Za-z]:)?[\\/])/g)].map((m) => m.index + m[0].length - m[1].length).slice(0, 16);
        for (const from of starts) {
          const rest = piece.slice(from, from + 1024);
          const ends = [...rest.matchAll(/[\s)\]},;]|\.(?=\s|$)/g)].map((m) => m.index).slice(0, 32);
          for (const to of [...ends, rest.length]) { const h = createHash('sha256').update(rest.slice(0, to)).digest('hex').slice(0, 16); if (this.attached.has(h)) into.add(h); }
        }
      }
    };
    const strings = (v: unknown): void => {
      // (a very long string without a space in it, a picture say, cannot name a path)
      if (typeof v === 'string') { if (v.length < 4096 || v.slice(0, 4096).includes(' ')) look(v); } else if (v && typeof v === 'object') Object.values(v).forEach(strings);
    };
    strings(line);
  }
}
