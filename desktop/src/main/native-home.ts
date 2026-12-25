// NativeHome is the ONE writer for ~/.youcoded/. JSON goes through mutateFileUnderLock (the dev and
// built apps share the home); session JSONL has one writer, so appends need no lock.
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { mapLimit } from './map-limit';
import { mutateFileUnderLock } from './artifacts/cas-write';
import { isRecord, parseStoreText, readStoreFile, StoreShapeError } from './store-file';
import { transcriptSkipReason } from './conversations/lane-guards';

export interface SessionFileInfo {
  slug: string;
  sessionId: string;
  mtimeMs: number;
  sizeBytes: number;
  path: string;
}

// Each attempt waits up to 3s for the lock, so this rides out ~15s of contention.
const LOCK_MAX_RETRIES = 5;

const absentOr = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || v === null || ok(v);
// What makes a file usable. Anything else is damaged: copied aside, then rebuilt.
const SHAPES: Record<string, (v: unknown) => boolean> = {
  'providers.json': (v) => isRecord(v) && absentOr(v.providers, Array.isArray),
  'mcp.json': (v) => isRecord(v) && absentOr(v.servers, Array.isArray),
  'permissions.json': (v) => isRecord(v) && absentOr(v.projects, isRecord),
  'config.json': isRecord,
};
const shapeOf = (rel: string) => SHAPES[rel] ?? ((v: unknown) => typeof v === 'object' && v !== null);

/** Parses a head read. If truncated, the last line may be half a record, so drop it. An unparseable
 *  line is skipped. */
function parseHead(buf: Buffer, bytesRead: number, fileSize: number): unknown[] {
  const lines = buf.toString('utf8', 0, bytesRead).split('\n');
  if (bytesRead < fileSize) lines.pop();
  return parseSessionLines(lines.join('\n'));
}

function parseSessionLines(raw: string): unknown[] {
  const out: unknown[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skipped, see above */ }
  }
  return out;
}

/** Read errors that usually clear on their own. */
const TRANSIENT_READ_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN']);
const SESSION_READ_RETRIES = 2;
const SESSION_READ_RETRY_MS = 150;
/** How much of a session file one backwards step reads. */
const SESSION_BACK_BLOCK = 256 * 1024;

/** Undefined for a missing file. Transient errors (antivirus or backup lock) get two quick retries; others throw
 *  at once. */
async function retryingRead<T>(read: () => Promise<T>): Promise<T | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (e: any) {
      if (e?.code === 'ENOENT') return undefined;
      if (attempt >= SESSION_READ_RETRIES || !TRANSIENT_READ_ERRORS.has(e?.code)) throw e;
      await new Promise((r) => setTimeout(r, SESSION_READ_RETRY_MS));
    }
  }
}

export class NativeHome {
  private readonly dir: string;

  /** homeRoot overridable for tests; production callers pass nothing. */
  constructor(homeRoot: string = os.homedir()) {
    this.dir = path.join(homeRoot, '.youcoded');
  }

  get root(): string {
    return this.dir;
  }

  /**
   * Read a JSON file relative to ~/.youcoded/. Null for a missing, damaged or unknown-shape file
   * (only a write of the last refuses); any other I/O error throws, so initialize-on-null callers never write over it.
   * Reads never create the directory.
   */
  readJson(rel: string): unknown | null {
    try { return readStoreFile(path.join(this.dir, rel), shapeOf(rel)) ?? null; }
    catch (e) { if (e instanceof StoreShapeError) return null; throw e; }
  }

  async writeJson(rel: string, value: unknown): Promise<void> {
    // Same locking path as mutate.
    await this.mutateJson(rel, () => value);
  }

  /**
   * Read-modify-write inside the file lock (null if absent). Retries, then THROWS: a silently dropped
   * write would show as saved (e.g. a just-entered API key). opts.maxRetries is for the contention test.
   */
  async mutateJson(
    rel: string,
    mutate: (current: unknown | null) => unknown,
    opts?: { maxRetries?: number }
  ): Promise<void> {
    const p = path.join(this.dir, rel);
    // At least 1, so a 0 override still probes the lock.
    const maxRetries = Math.max(1, opts?.maxRetries ?? LOCK_MAX_RETRIES);
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // The directory is created on first write, never on read.
      const ok = await mutateFileUnderLock(p, (onDisk) =>
        JSON.stringify(mutate(parseStoreText(p, onDisk, shapeOf(rel)) ?? null), null, 2));
      if (ok) return;
    }
    throw new Error(
      `Could not update ${rel} — another YouCoded process is holding its lock. Try again in a moment.`
    );
  }

  /** Absolute path of one session's JSONL; the path convention lives only here. */
  sessionFilePath(slug: string, sessionId: string): string {
    return path.join(this.dir, 'sessions', slug, `${sessionId}.jsonl`);
  }

  /** Append one JSONL line. No lock: only the process owning the live session appends. */
  async appendSessionLine(slug: string, sessionId: string, obj: unknown): Promise<void> {
    const p = this.sessionFilePath(slug, sessionId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // A crash can leave no trailing newline; add one so this record does not fuse onto the torn one.
    try {
      const st = await fs.promises.stat(p);
      if (st.size > 0) {
        const fh = await fs.promises.open(p, 'r');
        try {
          const buf = Buffer.alloc(1);
          await fh.read(buf, 0, 1, st.size - 1);
          if (buf[0] !== 0x0a /* \n */) await fs.promises.appendFile(p, '\n', 'utf8');
        } finally {
          await fh.close();
        }
      }
    } catch (e: any) {
      // ENOENT = first line of a new session file, nothing to guard.
      if (e?.code !== 'ENOENT') throw e;
    }
    await fs.promises.appendFile(p, JSON.stringify(obj) + '\n', 'utf8');
  }

  /** Whole-file read. Only a MISSING file is empty; other errors THROW, or a locked or oversized file
   *  would resume as a blank chat and be saved that way. */
  readSessionLines(slug: string, sessionId: string): unknown[] {
    const p = this.sessionFilePath(slug, sessionId);
    let raw: string;
    try {
      raw = fs.readFileSync(p, 'utf8');
    } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw e;
    }
    return parseSessionLines(raw);
  }

  /** readSessionLines off the main thread (a sync read freezes every window). Same skip rules. */
  async readSessionLinesAsync(slug: string, sessionId: string): Promise<unknown[]> {
    const p = this.sessionFilePath(slug, sessionId);
    const raw = await retryingRead(() => fs.promises.readFile(p, 'utf8'));
    return raw === undefined ? [] : parseSessionLines(raw);
  }

  /** readSessionLinesAsync(...)[0] (a session's header) without reading the rest of the chat; same retries and
   *  errors. The window grows because a header can hold an assistant's whole instructions. */
  async readSessionFirstLineAsync(slug: string, sessionId: string): Promise<unknown> {
    const p = this.sessionFilePath(slug, sessionId);
    return retryingRead(async () => {
      const fh = await fs.promises.open(p, 'r');
      try {
        const fileSize = (await fh.stat()).size;
        for (let window = 64 * 1024; ; window *= 4) {
          const buf = Buffer.alloc(Math.min(window, fileSize));
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          const [first] = parseHead(buf, bytesRead, fileSize);
          if (first !== undefined || window >= fileSize) return first;
        }
      } finally {
        await fh.close();
      }
    });
  }

  /**
   * A session file's lines from byte `end` (null = the end of the file) backwards, newest first, a block at a
   * time, so one page of a long chat costs the page and not the chat. `offset` is where the line starts. Same
   * skip rules as readSessionLines; a missing file, or an `end` past the file, yields nothing.
   */
  async *readSessionLinesBackwards(slug: string, sessionId: string, end: number | null): AsyncGenerator<{ offset: number; value: unknown }> {
    const p = this.sessionFilePath(slug, sessionId);
    let fh: fs.promises.FileHandle | undefined;
    for (let attempt = 0; fh === undefined; attempt++) {
      try {
        fh = await fs.promises.open(p, 'r');
      } catch (e: any) {
        if (e?.code === 'ENOENT') return;
        if (attempt >= SESSION_READ_RETRIES || !TRANSIENT_READ_ERRORS.has(e?.code)) throw e;
        await new Promise((r) => setTimeout(r, SESSION_READ_RETRY_MS));
      }
    }
    try {
      const size = (await fh.stat()).size;
      if (end != null && end > size) return;
      let pos = end ?? size;
      // The pieces, in file order, of the line a block edge cut.
      let cut: Buffer[] = [];
      const parse = (offset: number, head: Buffer): { offset: number; value: unknown } | null => {
        const line = (cut.length ? Buffer.concat([head, ...cut]) : head).toString('utf8');
        cut = [];
        if (!line.trim()) return null;
        try { return { offset, value: JSON.parse(line) }; } catch { return null; /* skipped, as above */ }
      };
      while (pos > 0) {
        const from = Math.max(0, pos - SESSION_BACK_BLOCK);
        const buf = Buffer.alloc(pos - from);
        // Reads can return short.
        for (let filled = 0; filled < buf.length;) {
          const { bytesRead } = await fh.read(buf, filled, buf.length - filled, from + filled);
          if (bytesRead === 0) throw new Error('session file shrank while being read');
          filled += bytesRead;
        }
        pos = from;
        let stop = buf.length;
        for (let nl = buf.lastIndexOf(0x0a); nl !== -1; nl = stop > 0 ? buf.lastIndexOf(0x0a, stop - 1) : -1) {
          const hit = parse(from + nl + 1, buf.subarray(nl + 1, stop));
          if (hit) yield hit;
          stop = nl;
        }
        if (stop > 0) cut.unshift(buf.subarray(0, stop));
      }
      const first = cut.length ? parse(0, Buffer.alloc(0)) : null;
      if (first) yield first;
    } finally {
      await fh.close();
    }
  }

  /**
   * Parse at most maxBytes from the START of a session file, off the main thread; [] when there is none.
   * Bounded because a file over Node's string cap cannot be read whole and would vanish from the Resume list.
   * A line cut off by the window is dropped.
   */
  async readSessionHeadAsync(slug: string, sessionId: string, maxBytes = 262144): Promise<unknown[]> {
    const p = this.sessionFilePath(slug, sessionId);
    let buf: Buffer;
    let bytesRead: number;
    let fileSize: number;
    try {
      const fh = await fs.promises.open(p, 'r');
      try {
        fileSize = (await fh.stat()).size;
        buf = Buffer.alloc(Math.min(maxBytes, fileSize));
        bytesRead = (await fh.read(buf, 0, buf.length, 0)).bytesRead;
      } finally {
        await fh.close();
      }
    } catch {
      return []; // no such session yet — empty transcript, not an error
    }
    return parseHead(buf, bytesRead, fileSize);
  }

  /**
   * Writes a plain-text artifact beside the session and returns its path: the full specialist report,
   * spilled before the ledger's cap discards it. No lock: one writer, once.
   */
  writeSessionArtifact(slug: string, name: string, text: string): string {
    const p = path.join(this.dir, 'sessions', slug, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
    return p;
  }

  /** Reads a writeSessionArtifact() path back; null on any failure, so the caller can fall back to the
   *  ledger's capped copy. */
  readSessionArtifact(absolutePath: string): string | null {
    try {
      return fs.readFileSync(absolutePath, 'utf8');
    } catch {
      return null;
    }
  }

  /** Writes `rel` only if absent (never clobbers the user's edits); true when it wrote. */
  async ensureTextFile(rel: string, contents: string): Promise<boolean> {
    const p = path.join(this.dir, rel);
    if (fs.existsSync(p)) return false;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    await fs.promises.writeFile(p, contents, 'utf8');
    return true;
  }

  /** Enumerate every sessions/<slug>/<id>.jsonl with stat info (for browse/resume UIs). */
  listSessionFiles(): SessionFileInfo[] {
    const base = path.join(this.dir, 'sessions');
    const out: SessionFileInfo[] = [];
    let slugs: string[] = [];
    try {
      slugs = fs.readdirSync(base);
    } catch {
      return out; // no sessions dir yet — nothing to list
    }
    for (const slug of slugs) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(base, slug));
      } catch {
        continue; // stray file (not a dir) or deleted mid-scan — skip
      }
      for (const f of files) {
        // The suffix also keeps DelegationLedger sidecars out of the Resume Browser.
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(base, slug, f);
        try {
          // lstat, not stat: a symlinked session file is skipped. No size floor: small sessions count.
          const entry = sessionFileEntry(slug, f, full, fs.lstatSync(full));
          if (entry) out.push(entry);
        } catch {
          // deleted between readdir and stat — skip
        }
      }
    }
    return out;
  }

  /** listSessionFiles off the main thread, same skip rules. */
  async listSessionFilesAsync(): Promise<SessionFileInfo[]> {
    const base = path.join(this.dir, 'sessions');
    let slugs: string[] = [];
    try {
      slugs = await fs.promises.readdir(base);
    } catch {
      return []; // no sessions dir yet — nothing to list
    }
    const files: Array<{ slug: string; f: string }> = [];
    for (const slug of slugs) {
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(path.join(base, slug));
      } catch {
        continue; // stray file (not a dir) or deleted mid-scan — skip
      }
      for (const f of names) if (f.endsWith('.jsonl')) files.push({ slug, f });
    }
    // WHY several at once: one lstat at a time was most of this list on a large history. Order is kept.
    const rows = await mapLimit(files, 32, async ({ slug, f }) => {
      const full = path.join(base, slug, f);
      try {
        return sessionFileEntry(slug, f, full, await fs.promises.lstat(full));
      } catch {
        return null; // deleted between readdir and stat — skip
      }
    });
    return rows.filter((r): r is SessionFileInfo => r !== null);
  }
}

/** One listing row from a session file's lstat, or null when it must be
 *  skipped (a symlink, or whatever transcriptSkipReason names). */
function sessionFileEntry(slug: string, f: string, full: string, st: fs.Stats): SessionFileInfo | null {
  if (transcriptSkipReason(st)) return null;
  return {
    slug,
    sessionId: f.slice(0, -'.jsonl'.length),
    mtimeMs: st.mtimeMs,
    sizeBytes: st.size,
    path: full,
  };
}
