// AgyStore: YouCoded's own, append-only copy of every Antigravity (`agy`) chat. Line 1 = header, lines 2+ = TranscriptEvents,
// the same shape native's SessionStore writes, so the existing readers (history pager, search, Resume list) can read it.
// WHY our own copy is the source of truth for display and search: agy's private store (SQLite / brain dir) has no
// documented format and we never read it (Terms, design decision 2026-12-14). agy keeps the LIVE conversation; we keep
// what the user sees. The header carries agy's session id so `session/resume` can re-attach it later.
//
// WHY a lane of its own: `~/.youcoded/antigravity-sessions/<slug>/<id>.jsonl`, a SIBLING of native's `~/.youcoded/sessions/`.
// NativeHome.listSessionFiles() walks only `sessions/`, so an Antigravity file placed there would be listed as a native
// session (isNativeSessionId true, Resume row opens the native runtime). A sibling directory cannot be mistaken for it, and
// a future Mesh adapter finds the lane by `provider: 'antigravity'` in the header. Slug = nativeStoreSlug (the FROZEN
// app-private rule), the same project grouping native uses.
// Pure fs, root injected: tests hand it a temp dir.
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
  /** agy's id for the conversation: what `session/resume` takes. Null until the first handshake answers. */
  acpSessionId: string | null;
  cwd: string;
  /** The family id the person chose. Absent = never chose: agy's own default. */
  model?: string;
  /** The thinking level the person chose. Absent = never chose. */
  effort?: string;
  /** The Antigravity mode the chat was last in. Absent = never left Default. */
  mode?: string;
  createdAt: number;
  title?: string;
}

type HeaderPatch = Partial<Pick<AgySessionHeader, 'acpSessionId' | 'model' | 'effort' | 'mode' | 'title'>>;

export interface AgyStoreEntry extends AgySessionHeader { mtimeMs: number; sizeBytes: number; path: string }

/**
 * Replace a lane file with `next`, built from `read`. WHY the re-read (final review M2): the per-file queue only orders writes inside
 * this app, and a second copy of the app (the installed one and a dev copy share ~/.youcoded) may append to the same chat between the
 * read and the rename; those lines would be lost. Lines added since are carried over onto the new content. A change that is not a
 * plain append (the other copy rewrote the file too) is left to the last writer, as before. The window left is the one between the
 * last read and the rename.
 */
async function rewriteKeepingAppends(file: string, read: string, next: string): Promise<void> {
  let seen = read;
  let content = next;
  for (let i = 0; i < 3; i++) {
    let now: string;
    try { now = await fs.promises.readFile(file, 'utf8'); } catch { break; /* benign: gone meanwhile; the write below recreates it */ }
    if (now === seen || !now.startsWith(seen)) break;
    const added = now.slice(seen.length);
    // WHY a newline first when needed: `next` may end without one (a retract keeps the file's own ending).
    content += (content === '' || content.endsWith('\n') ? '' : '\n') + added;
    seen = now;
  }
  await atomicWrite(file, content, { mode: 0o600 });
}

/** Display-only events are never written (a stale error banner on resume would describe a failure that is over). */
function isDisplayOnly(event: TranscriptEvent): boolean {
  if (event.type === 'session-error') return true;
  return event.type === 'assistant-thinking' && !event.data?.text && !event.data?.partId;
}

/** One JSON value per non-blank line; a torn or foreign line is skipped (a crash can leave half a line at the end). */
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
  /** The streaming part still being merged, per chat (flushed at any other event, so disk order matches screen order). */
  private readonly open = new Map<string, TranscriptEvent>();

  /**
   * A Clear whose one write failed (a full disk), per file: what to change, and how many event lines stood above it.
   * WHY kept: without it the file goes on with the OLD conversation's id and no line, and a reopen brings back what the person cleared.
   * WHY the line's place and not "at the end": messages said since are saved meanwhile, and they belong below it.
   */
  private readonly owed = new Map<string, { patch: HeaderPatch; line: TranscriptEvent; above: number | null }>();

  /** `homeRoot` is the user's home (like NativeHome); the lane sits in `<home>/.youcoded/`. */
  constructor(homeRoot: string) { this.dir = path.join(homeRoot, '.youcoded', AGY_LANE_DIR); }
  private readonly dir: string;

  get root(): string { return this.dir; }
  pathFor(cwd: string, sessionId: string): string { return path.join(this.dir, nativeStoreSlug(cwd), `${sessionId}.jsonl`); }

  private enqueue<T>(file: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(file) ?? Promise.resolve();
    const next = prev.then(task, task);
    // WHY a swallowed copy in the map: one failed write must not poison every later append; the caller still sees its own rejection.
    this.chains.set(file, next.catch(() => undefined /* benign: the caller already holds this write's rejection; the map copy only orders later writes */));
    return next;
  }

  /** Append one raw line. Crash-torn-tail guard (same as NativeHome): a file that ends without a newline gets one first, so this line cannot fuse onto the fragment. */
  private async appendLine(file: string, value: unknown): Promise<void> {
    // WHY owner-only modes (as harness/accepted-history-store.ts): the lane holds whole conversations.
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

  /** Write line 1. Refuses to overwrite an existing chat file (resume keeps its header; use updateHeader to change it). */
  create(header: AgySessionHeader): Promise<void> {
    const file = this.pathFor(header.cwd, header.sessionId);
    return this.enqueue(file, async () => {
      // WHY async access, not existsSync: the main process never blocks (performance rule 1).
      if (await fs.promises.access(file).then(() => true, () => false)) return;
      await this.appendLine(file, header);
    });
  }

  /**
   * Persist one event. Streaming deltas of the same part merge into one line (a replay produces the same reducer state,
   * about 50x smaller files); any other event first writes the open part, so disk order is screen order.
   */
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
      // WHY a clone: the caller keeps its event; later merges must not reach into it.
      this.open.set(event.sessionId, { ...event, data: { ...event.data } } as TranscriptEvent);
      return flushed;
    }
    // WHY both enqueues happen synchronously: chaining the event behind flush()'s promise lets a later call's flush slip its part in first.
    const flushed = this.flush(cwd, event.sessionId);
    const written = this.enqueue(file, async () => { await this.payOwed(file, event.sessionId); await this.appendLine(file, event); });
    // WHY `written` may be left unawaited when `flushed` fails (a full disk): enqueue's map copy already observes every write's
    // rejection, so none goes unhandled; the caller gets the first failure and logs it (pinned in agy-store.test.ts).
    return flushed.then(() => written);
  }

  /** Write the open streaming part, if any. Call at turn end and before the chat closes. */
  flush(cwd: string, sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    const file = this.pathFor(cwd, sessionId);
    // WHY the queue tail is awaited even with no open part: callers (destroy, a read) rely on "flush returned" meaning every accepted write has landed.
    if (!open && this.owed.has(file)) return this.enqueue(file, () => this.payOwed(file, sessionId));
    if (!open) return (this.chains.get(file) ?? Promise.resolve()).then(() => undefined);
    this.open.delete(sessionId);
    return this.enqueue(file, async () => { await this.payOwed(file, sessionId); await this.appendLine(file, open); });
  }

  /**
   * Change header fields (the agy session id after a fresh handshake, a title). ATOMIC: the whole file is rewritten to a
   * temp file and renamed over the original, so a crash leaves the old file or the new one, never half of line 1.
   * `line` is one event added at the end in the same replace, for a change that must never be seen without it (a Clear).
   */
  updateHeader(cwd: string, sessionId: string, patch: HeaderPatch, line?: TranscriptEvent): Promise<boolean> {
    const file = this.pathFor(cwd, sessionId);
    // WHY flushed first (queued ahead, in this same tick): a streamed part still being merged belongs above the line.
    if (line) void this.flush(cwd, sessionId).catch(() => { /* benign: the part's own append already holds this rejection */ });
    return this.enqueue(file, () => this.replaceFile(file, sessionId, patch, line));
  }

  /** Runs inside the file's queue. Any replace also carries a Clear still owed, so the two can never overwrite each other. */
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

  /** Try an owed Clear again. WHY a failure is kept quiet: it stays owed for the next event, and the event itself must still be saved. */
  private async payOwed(file: string, sessionId: string): Promise<void> {
    if (this.owed.has(file)) await this.replaceFile(file, sessionId, {}).catch(() => undefined /* benign: still owed; the Clear's own failure was logged by its caller */);
  }

  /**
   * Take one event line back out (the user's own line, when agy then refused the message it carried). Matched by uuid; atomic like
   * updateHeader. WHY here: the line is written when the message is sent, so a refusal must be able to remove it again.
   */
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
  // ---- readers (tolerant: a torn line is skipped, a missing file is "no chat") ----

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
    // WHY wait on this file's queue: a read must see every write already accepted for it (restart-free round trips in tests, a history page right after a send).
    await (this.chains.get(file) ?? Promise.resolve());
    try { return parseLaneLines(await fs.promises.readFile(file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }

  /** Find a chat by id alone (callers such as the Resume click know the id, not always the folder). Null when no such chat. */
  async locate(sessionId: string): Promise<AgyStoreEntry | null> {
    // WHY by file name, not list(): every Claude Code history page asks here first (ipc-handlers transcriptPage), and list() opens
    // every saved Antigravity chat. A chat's file is named after its id, so only one file per project folder is tried, and only
    // a file that exists is opened. WHY the id check: the id becomes a file name.
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.startsWith('.')) return null;
    let slugs: string[];
    try { slugs = await fs.promises.readdir(this.dir); } catch { return null; }
    let best: AgyStoreEntry | null = null;
    for (const slug of slugs) {
      const entry = await this.entryFor(path.join(this.dir, slug, `${sessionId}.jsonl`), sessionId);
      // The newest wins, as list() orders them.
      if (entry && (!best || entry.mtimeMs > best.mtimeMs)) best = entry;
    }
    return best;
  }

  /** Every chat with a valid header, newest first. Reads only line 1 of each file (a bounded head read). */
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
        // WHY: a header line longer than the window (never in practice) is treated as "not ours" rather than parsed half.
        if (nl < 0 && bytesRead < st.size) return null;
        const header = asHeader(JSON.parse(nl < 0 ? head : head.slice(0, nl)), sessionId);
        return header ? { ...header, mtimeMs: st.mtimeMs, sizeBytes: st.size, path: file } : null;
      } finally { await fh.close(); }
    } catch { return null; /* benign: a torn or foreign file is simply not a listed chat */ }
  }
}
