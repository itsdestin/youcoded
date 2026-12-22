// YouCoded's append-only copy of every Antigravity chat: header line, then TranscriptEvents (native SessionStore's shape). It is
// the source for display and search; agy's private store is never read (Terms). Its own folder, a sibling of `sessions/`, so it
// is never listed as a native chat.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { nativeStoreSlug } from '../slug-encoding';
import type { TranscriptEvent } from '../../shared/types';

export const AGY_LANE_DIR = 'antigravity-sessions';

export interface AgySessionHeader {
  v: 1;
  provider: 'antigravity';
  /** YouCoded's own chat id (also the file name). */
  sessionId: string;
  /** What `session/resume` takes; null until the first handshake. */
  acpSessionId: string | null;
  cwd: string;
  /** Absent = agy's default. */
  model?: string;
  effort?: string;
  /** Absent = Default. */
  mode?: string;
  createdAt: number;
  title?: string;
}

type HeaderPatch = Partial<Pick<AgySessionHeader, 'acpSessionId' | 'model' | 'effort' | 'mode' | 'title'>>;

export interface AgyStoreEntry extends AgySessionHeader { mtimeMs: number; sizeBytes: number; path: string }

/** Replace a lane file, carrying over lines appended since `read` (a second app copy shares ~/.youcoded). */
async function rewriteKeepingAppends(file: string, read: string, next: string): Promise<void> {
  let seen = read;
  let content = next;
  for (let i = 0; i < 3; i++) {
    let now: string;
    try { now = await fs.promises.readFile(file, 'utf8'); } catch { break; /* benign: gone meanwhile; the write below recreates it */ }
    if (now === seen || !now.startsWith(seen)) break;
    const added = now.slice(seen.length);
    // `next` may lack a final newline.
    content += (content === '' || content.endsWith('\n') ? '' : '\n') + added;
    seen = now;
  }
  await atomicWrite(file, content, { mode: 0o600 });
}

/** Display-only events are never written. */
function isDisplayOnly(event: TranscriptEvent): boolean {
  if (event.type === 'session-error') return true;
  return event.type === 'assistant-thinking' && !event.data?.text && !event.data?.partId;
}

/** A torn line is skipped. */
function parseLaneLines(raw: string): unknown[] {
  const out: unknown[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* benign: a torn line stays torn on disk and is skipped; the next append starts on a fresh line */ }
  }
  return out;
}

function asHeader(value: unknown, sessionId?: string): AgySessionHeader | null {
  const h = value as Partial<AgySessionHeader> | null;
  if (!h || typeof h !== 'object' || h.v !== 1 || h.provider !== 'antigravity') return null;
  if (typeof h.sessionId !== 'string' || typeof h.cwd !== 'string') return null;
  if (sessionId !== undefined && h.sessionId !== sessionId) return null;
  return { ...h, acpSessionId: typeof h.acpSessionId === 'string' ? h.acpSessionId : null } as AgySessionHeader;
}

export class AgyStore {
  /** Per-file write queue: appends and the header rewrite never interleave. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The streamed part being merged, per chat; flushed at any other event so disk order is screen order. */
  private readonly open = new Map<string, TranscriptEvent>();

  /** A Clear whose write failed: retried later, else a reopen brings back what was cleared. `above` keeps the line's place. */
  private readonly owed = new Map<string, { patch: HeaderPatch; line: TranscriptEvent; above: number | null }>();

  /** `homeRoot` is the user's home. */
  constructor(homeRoot: string) { this.dir = path.join(homeRoot, '.youcoded', AGY_LANE_DIR); }
  private readonly dir: string;

  get root(): string { return this.dir; }
  pathFor(cwd: string, sessionId: string): string { return path.join(this.dir, nativeStoreSlug(cwd), `${sessionId}.jsonl`); }

  private enqueue<T>(file: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(file) ?? Promise.resolve();
    const next = prev.then(task, task);
    // One failed write must not poison later ones.
    this.chains.set(file, next.catch(() => undefined /* benign: the caller already holds this write's rejection; the map copy only orders later writes */));
    return next;
  }

  /** A torn file without a final newline gets one first. */
  private async appendLine(file: string, value: unknown): Promise<void> {
    // Owner-only: whole conversations.
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    let prefix = '';
    try {
      const fh = await fs.promises.open(file, 'r');
      try {
        const { size } = await fh.stat();
        if (size > 0) {
          const buf = Buffer.alloc(1);
          await fh.read(buf, 0, 1, size - 1);
          if (buf[0] !== 0x0a) prefix = '\n';
        }
      } finally { await fh.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await fs.promises.appendFile(file, prefix + JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  /** Never overwrites an existing chat. */
  create(header: AgySessionHeader): Promise<void> {
    const file = this.pathFor(header.cwd, header.sessionId);
    return this.enqueue(file, async () => {
      // Async: the main process never blocks.
      if (await fs.promises.access(file).then(() => true, () => false)) return;
      await this.appendLine(file, header);
    });
  }

  /** Streaming deltas of one part merge into one line. */
  append(cwd: string, event: TranscriptEvent): Promise<void> {
    const file = this.pathFor(cwd, event.sessionId);
    if (isDisplayOnly(event)) return Promise.resolve();
    const partId = (event.data as { partId?: unknown } | undefined)?.partId;
    if ((event.type === 'assistant-text' || event.type === 'assistant-thinking') && partId) {
      const open = this.open.get(event.sessionId);
      if (open && open.type === event.type && (open.data as { partId?: unknown }).partId === partId) {
        const data = open.data as { text?: string };
        data.text = `${data.text ?? ''}${(event.data as { text?: string }).text ?? ''}`;
        return Promise.resolve();
      }
      const flushed = this.flush(cwd, event.sessionId);
      // Later merges must not mutate the caller's event.
      this.open.set(event.sessionId, { ...event, data: { ...event.data } } as TranscriptEvent);
      return flushed;
    }
    // Both enqueued synchronously, or a later flush slips in first.
    const flushed = this.flush(cwd, event.sessionId);
    const written = this.enqueue(file, async () => { await this.payOwed(file, event.sessionId); await this.appendLine(file, event); });
    // `written` cannot go unhandled: enqueue already observes it (pinned in agy-store.test.ts).
    return flushed.then(() => written);
  }

  /** Call at turn end and before closing. */
  flush(cwd: string, sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    const file = this.pathFor(cwd, sessionId);
    // "flush returned" must mean every accepted write landed.
    if (!open && this.owed.has(file)) return this.enqueue(file, () => this.payOwed(file, sessionId));
    if (!open) return (this.chains.get(file) ?? Promise.resolve()).then(() => undefined);
    this.open.delete(sessionId);
    return this.enqueue(file, async () => { await this.payOwed(file, sessionId); await this.appendLine(file, open); });
  }

  /** Atomic rewrite of header fields; `line` is appended in the same replace (a Clear). */
  updateHeader(cwd: string, sessionId: string, patch: HeaderPatch, line?: TranscriptEvent): Promise<boolean> {
    const file = this.pathFor(cwd, sessionId);
    // A part still merging belongs above the line.
    if (line) void this.flush(cwd, sessionId).catch(() => { /* benign: the part's own append already holds this rejection */ });
    return this.enqueue(file, () => this.replaceFile(file, sessionId, patch, line));
  }

  /** Runs in the file's queue; also carries an owed Clear. */
  private async replaceFile(file: string, sessionId: string, patch: HeaderPatch, line?: TranscriptEvent): Promise<boolean> {
    let above: number | null = null;
    try {
      let raw: string;
      try { raw = await fs.promises.readFile(file, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      const [first, ...lines] = raw.split('\n');
      if (lines.at(-1) === '') lines.pop();
      above = lines.length;
      const header = asHeader((() => { try { return JSON.parse(first); } catch { return null; } })(), sessionId);
      if (!header) return false;
      const owed = this.owed.get(file);
      if (owed) lines.splice(owed.above ?? lines.length, 0, JSON.stringify(owed.line));
      if (line) lines.push(JSON.stringify(line));
      await rewriteKeepingAppends(file, raw, [JSON.stringify({ ...header, ...owed?.patch, ...patch }), ...lines].map((l) => `${l}\n`).join(''));
      this.owed.delete(file);
      return true;
    } catch (error) {
      if (line) this.owed.set(file, { patch, line, above }); // a second Clear replaces an owed one: it is the one that counts
      throw error;
    }
  }

  // A failure stays owed.
  private async payOwed(file: string, sessionId: string): Promise<void> {
    if (this.owed.has(file)) await this.replaceFile(file, sessionId, {}).catch(() => undefined /* benign: still owed; the Clear's own failure was logged by its caller */);
  }

  /** Remove the user's line agy refused, by uuid. */
  async retract(cwd: string, sessionId: string, uuid: string): Promise<boolean> {
    await this.flush(cwd, sessionId);
    const file = this.pathFor(cwd, sessionId);
    return this.enqueue(file, async () => {
      let raw: string;
      try { raw = await fs.promises.readFile(file, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      const lines = raw.split('\n');
      const kept = lines.filter((l) => { try { return (JSON.parse(l) as { uuid?: unknown }).uuid !== uuid; } catch { return true; } });
      if (kept.length === lines.length) return false;
      await rewriteKeepingAppends(file, raw, kept.join('\n'));
      return true;
    });
  }
  // Readers: a torn line is skipped, a missing file is "no chat".

  /** Every event line after the header, in order. WHY it flushes first: a history page asked mid-reply must include the part still being merged. */
  async readEvents(cwd: string, sessionId: string): Promise<TranscriptEvent[]> {
    await this.flush(cwd, sessionId);
    const lines = await this.readLines(this.pathFor(cwd, sessionId));
    return lines.slice(1).filter((l): l is TranscriptEvent => !!l && typeof (l as { type?: unknown }).type === 'string');
  }

  async readHeader(cwd: string, sessionId: string): Promise<AgySessionHeader | null> {
    return asHeader((await this.readLines(this.pathFor(cwd, sessionId)))[0], sessionId);
  }

  private async readLines(file: string): Promise<unknown[]> {
    // A read must see every write already accepted.
    await (this.chains.get(file) ?? Promise.resolve());
    try { return parseLaneLines(await fs.promises.readFile(file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }

  /** Find a chat by id alone (callers such as the Resume click know the id, not always the folder). Null when no such chat. */
  async locate(sessionId: string): Promise<AgyStoreEntry | null> {
    // By file name, not list(): every Claude Code history page asks here first. The id becomes a file name, hence the check.
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.startsWith('.')) return null;
    let slugs: string[];
    try { slugs = await fs.promises.readdir(this.dir); } catch { return null; }
    let best: AgyStoreEntry | null = null;
    for (const slug of slugs) {
      const entry = await this.entryFor(path.join(this.dir, slug, `${sessionId}.jsonl`), sessionId);
      // Newest wins.
      if (entry && (!best || entry.mtimeMs > best.mtimeMs)) best = entry;
    }
    return best;
  }

  /** Newest first; reads only line 1 of each file. */
  async list(): Promise<AgyStoreEntry[]> {
    const out: AgyStoreEntry[] = [];
    let slugs: string[];
    try { slugs = await fs.promises.readdir(this.dir); } catch { return out; }
    for (const slug of slugs) {
      let files: string[];
      try { files = await fs.promises.readdir(path.join(this.dir, slug)); } catch { continue; }
      for (const name of files) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(this.dir, slug, name);
        const entry = await this.entryFor(file, name.slice(0, -'.jsonl'.length));
        if (entry) out.push(entry);
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  private async entryFor(file: string, sessionId: string): Promise<AgyStoreEntry | null> {
    try {
      const fh = await fs.promises.open(file, 'r');
      try {
        const st = await fh.stat();
        const buf = Buffer.alloc(Math.min(st.size, 65536));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const head = buf.toString('utf8', 0, bytesRead);
        const nl = head.indexOf('\n');
        // A header longer than the window is treated as not ours.
        if (nl < 0 && bytesRead < st.size) return null;
        const header = asHeader(JSON.parse(nl < 0 ? head : head.slice(0, nl)), sessionId);
        return header ? { ...header, mtimeMs: st.mtimeMs, sizeBytes: st.size, path: file } : null;
      } finally { await fh.close(); }
    } catch { return null; /* benign: a torn or foreign file is simply not a listed chat */ }
  }
}
