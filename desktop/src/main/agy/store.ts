// YouCoded's add-only copy of every Antigravity chat: header line, then TranscriptEvents (native SessionStore's shape) and the
// change lines of lane-file.ts. It is the source for display and search; agy's private store is never read (Terms). Its own folder,
// a sibling of `sessions/`, so it is never listed as a native chat. These files sync between a person's devices, so nothing in
// them may name anything that belongs to one device: agy's own conversation id is kept beside them, in `antigravity-ids/`.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { nativeStoreSlug } from '../slug-encoding';
import { AGY_IGNORE, AGY_SET, AGY_SETTINGS, laneEvents, laneSettings, type AgySettings } from './lane-file';
import type { TranscriptEvent } from '../../shared/types';

export const AGY_LANE_DIR = 'antigravity-sessions';
/** One small file per chat holding this device's agy conversation id. Never synced. */
const AGY_ID_DIR = 'antigravity-ids';

export interface AgySessionHeader {
  v: 1;
  provider: 'antigravity';
  /** YouCoded's own chat id (also the file name). */
  sessionId: string;
  /** What `session/resume` takes on THIS device; null until the first handshake here. Read from `antigravity-ids/`, not the file. */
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
  /** Per-file write queue. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The streamed part being merged, per chat; flushed at any other event so disk order is screen order. */
  private readonly open = new Map<string, TranscriptEvent>();
  /** Lines of a Clear whose write failed: written ahead of the next line, else a reopen brings back what was cleared. */
  private readonly owed = new Map<string, unknown[]>();
  /** Conversation ids this device has not managed to save yet; tried again with the next line. */
  private readonly unsavedIds = new Map<string, string | null>();
  /** Files already known to be in today's format. */
  private readonly converted = new Set<string>();

  /** `homeRoot` is the user's home. */
  constructor(homeRoot: string) {
    this.dir = path.join(homeRoot, '.youcoded', AGY_LANE_DIR);
    this.idDir = path.join(homeRoot, '.youcoded', AGY_ID_DIR);
  }
  private readonly dir: string;
  private readonly idDir: string;

  get root(): string { return this.dir; }
  pathFor(cwd: string, sessionId: string): string { return path.join(this.dir, nativeStoreSlug(cwd), `${sessionId}.jsonl`); }

  private enqueue<T>(file: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(file) ?? Promise.resolve();
    const next = prev.then(task, task);
    // One failed write must not poison later ones.
    this.chains.set(file, next.catch(() => undefined /* benign: the caller already holds this write's rejection; the map copy only orders later writes */));
    return next;
  }

  /** One write, owed lines first. A torn file without a final newline gets one. */
  private async appendLines(file: string, values: unknown[]): Promise<void> {
    await this.convert(file);
    const sessionId = path.basename(file, '.jsonl');
    if (this.unsavedIds.has(sessionId)) await this.writeAcpId(sessionId, this.unsavedIds.get(sessionId)!).catch(() => undefined /* benign: still held here, and tried again with the next line */);
    const owed = this.owed.get(file);
    const all = [...(owed ?? []), ...values];
    if (all.length === 0) return;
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
    try { await fs.promises.appendFile(file, prefix + all.map((v) => `${JSON.stringify(v)}\n`).join(''), { encoding: 'utf8', mode: 0o600 }); }
    catch (error) {
      // Lines said after an owed Clear wait behind it, so they are not lost and land below it.
      if (owed) this.owed.set(file, all);
      throw error;
    }
    this.owed.delete(file);
  }

  private idFile(sessionId: string): string { return path.join(this.idDir, `${sessionId}.json`); }

  /** undefined = nothing recorded on this device. */
  private async readAcpId(sessionId: string): Promise<string | null | undefined> {
    if (this.unsavedIds.has(sessionId)) return this.unsavedIds.get(sessionId);
    try {
      const id = (JSON.parse(await fs.promises.readFile(this.idFile(sessionId), 'utf8')) as { acpSessionId?: unknown }).acpSessionId;
      return typeof id === 'string' ? id : null;
    } catch { return undefined; /* benign: no record (or an unreadable one): a resume then starts a new agy conversation from the saved copy */ }
  }

  private async writeAcpId(sessionId: string, acpSessionId: string | null): Promise<void> {
    this.unsavedIds.set(sessionId, acpSessionId);
    await fs.promises.mkdir(this.idDir, { recursive: true, mode: 0o700 });
    await atomicWrite(this.idFile(sessionId), JSON.stringify({ acpSessionId }), { mode: 0o600 });
    this.unsavedIds.delete(sessionId);
  }

  /**
   * A file from before line 1 stopped holding agy's conversation id: record the id here, then write the file without it beside
   * the old one and rename over it (atomicWrite). Stopping between the two leaves the old file whole, and the next try finishes.
   */
  private async convert(file: string): Promise<void> {
    if (this.converted.has(file)) return;
    let raw: string;
    try { raw = await fs.promises.readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const nl = raw.indexOf('\n');
    let first: Record<string, unknown> | null = null;
    try { first = JSON.parse(nl < 0 ? raw : raw.slice(0, nl)) as Record<string, unknown>; } catch { /* benign: a torn line 1 is not ours to repair */ }
    const header = asHeader(first);
    if (first && header && 'acpSessionId' in first) {
      // A record already here is newer than line 1.
      if (header.acpSessionId && await this.readAcpId(header.sessionId) === undefined) await this.writeAcpId(header.sessionId, header.acpSessionId);
      const { acpSessionId: _moved, ...kept } = first;
      await rewriteKeepingAppends(file, raw, JSON.stringify(kept) + (nl < 0 ? '\n' : raw.slice(nl)));
    }
    this.converted.add(file);
  }

  private async files(): Promise<Array<{ file: string; sessionId: string }>> {
    const out: Array<{ file: string; sessionId: string }> = [];
    let slugs: string[];
    try { slugs = await fs.promises.readdir(this.dir); } catch { return out; }
    for (const slug of slugs) {
      let names: string[];
      try { names = await fs.promises.readdir(path.join(this.dir, slug)); } catch { continue; }
      for (const name of names) if (name.endsWith('.jsonl')) out.push({ file: path.join(this.dir, slug, name), sessionId: name.slice(0, -'.jsonl'.length) });
    }
    return out;
  }

  /** Every saved chat, before the files are offered to other devices. One that cannot be converted is left as it was. */
  async convertAll(): Promise<{ failed: number }> {
    let failed = 0;
    for (const { file } of await this.files()) await this.enqueue(file, () => this.convert(file)).catch(() => { failed++; });
    return { failed };
  }

  /** Never overwrites an existing chat. */
  create(header: AgySessionHeader): Promise<void> {
    const file = this.pathFor(header.cwd, header.sessionId);
    return this.enqueue(file, async () => {
      // Async: the main process never blocks.
      if (await fs.promises.access(file).then(() => true, () => false)) return;
      const { acpSessionId, ...line } = header;
      if (acpSessionId) await this.writeAcpId(header.sessionId, acpSessionId);
      await this.appendLines(file, [line]);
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
    const written = this.enqueue(file, () => this.appendLines(file, [event]));
    // `written` cannot go unhandled: enqueue already observes it (pinned in agy-store.test.ts).
    return flushed.then(() => written);
  }

  /** Call at turn end and before closing. */
  flush(cwd: string, sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    const file = this.pathFor(cwd, sessionId);
    // "flush returned" must mean every accepted write landed. A still-owed Clear's failure was logged by its caller.
    if (!open && this.owed.has(file)) return this.enqueue(file, () => this.appendLines(file, []).catch(() => undefined /* benign: still owed */));
    if (!open) return (this.chains.get(file) ?? Promise.resolve()).then(() => undefined);
    this.open.delete(sessionId);
    return this.enqueue(file, () => this.appendLines(file, [open]));
  }

  /**
   * Change the chat's settings, by adding lines; `line` (a Clear) goes in the same write. agy's conversation id is recorded on
   * this device only. False = no such chat.
   */
  updateHeader(cwd: string, sessionId: string, patch: HeaderPatch, line?: TranscriptEvent): Promise<boolean> {
    const file = this.pathFor(cwd, sessionId);
    // A part still merging belongs above the line.
    if (line) void this.flush(cwd, sessionId).catch(() => { /* benign: the part's own append already holds this rejection */ });
    return this.enqueue(file, async () => {
      let lines: unknown[] = [];
      let idFailure: unknown;
      try {
        await this.convert(file);
        lines = await this.parse(file);
        const header = asHeader(lines[0], sessionId);
        if (!header) return false;
        // WHY the id first: stopping in between must forget a cleared conversation, never keep agy remembering it.
        if (patch.acpSessionId !== undefined && patch.acpSessionId !== await this.readAcpId(sessionId)) await this.writeAcpId(sessionId, patch.acpSessionId).catch((error) => { idFailure = error; });
        const now: AgySettings = { ...header, ...laneSettings(lines) };
        const set: AgySettings = {};
        for (const key of AGY_SETTINGS) if (patch[key] !== undefined && patch[key] !== now[key]) set[key] = patch[key];
        await this.appendLines(file, [...(line ? [line] : []), ...(Object.keys(set).length ? [{ type: AGY_SET, set, at: Date.now() }] : [])]);
        if (idFailure) throw idFailure;
        return true;
      } catch (error) {
        // Not when the line itself is already on disk (only the id failed, and that is held separately).
        if (line && error !== idFailure && !this.owed.get(file)?.includes(line)) this.owed.set(file, [...(this.owed.get(file) ?? []), line]);
        throw error;
      }
    });
  }

  /** Leave out the user's line agy refused, by uuid. */
  async retract(cwd: string, sessionId: string, uuid: string): Promise<boolean> {
    await this.flush(cwd, sessionId);
    const file = this.pathFor(cwd, sessionId);
    return this.enqueue(file, async () => {
      const there = laneEvents<{ uuid?: unknown }>((await this.parse(file)).slice(1)).some((l) => l.uuid === uuid);
      if (!there) return false;
      await this.appendLines(file, [{ type: AGY_IGNORE, uuid, at: Date.now() }]);
      return true;
    });
  }
  // Readers: a torn line is skipped, a missing file is "no chat".

  /** The events of one saved file (locate()'s `path`): its folder is not always the one its line 1 names. */
  async eventsIn(file: string): Promise<TranscriptEvent[]> {
    return laneEvents<TranscriptEvent>((await this.readLines(file)).slice(1));
  }

  /** The chat's events in order. WHY it flushes first: a history page asked mid-reply must include the part still being merged. */
  async readEvents(cwd: string, sessionId: string): Promise<TranscriptEvent[]> {
    await this.flush(cwd, sessionId);
    return laneEvents<TranscriptEvent>((await this.readLines(this.pathFor(cwd, sessionId))).slice(1));
  }

  async readHeader(cwd: string, sessionId: string): Promise<AgySessionHeader | null> {
    return this.headerOf(await this.readLines(this.pathFor(cwd, sessionId)), sessionId);
  }

  /** Line 1, with the later changes and this device's agy conversation id applied. */
  private async headerOf(lines: unknown[], sessionId: string): Promise<AgySessionHeader | null> {
    const header = asHeader(lines[0], sessionId);
    if (!header) return null;
    const id = await this.readAcpId(sessionId);
    // No record: only a file not yet converted still says it on line 1.
    return { ...header, ...laneSettings(lines), acpSessionId: id === undefined ? header.acpSessionId : id };
  }

  private async parse(file: string): Promise<unknown[]> {
    try { return parseLaneLines(await fs.promises.readFile(file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }

  private async readLines(file: string): Promise<unknown[]> {
    // A read must see every write already accepted.
    await (this.chains.get(file) ?? Promise.resolve());
    return this.parse(file);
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

  /** Newest first. */
  async list(): Promise<AgyStoreEntry[]> {
    const out: AgyStoreEntry[] = [];
    for (const { file, sessionId } of await this.files()) {
      const entry = await this.entryFor(file, sessionId);
      if (entry) out.push(entry);
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  private async entryFor(file: string, sessionId: string): Promise<AgyStoreEntry | null> {
    try {
      const fh = await fs.promises.open(file, 'r');
      let st: fs.Stats; let text: string;
      try { st = await fh.stat(); text = await fh.readFile('utf8'); } finally { await fh.close(); }
      // Only line 1 and the change lines are parsed: the list reads every chat.
      const rows = text.split('\n');
      const lines = parseLaneLines([rows[0], ...rows.slice(1).filter((l) => l.startsWith(`{"type":"${AGY_SET}"`))].join('\n'));
      const header = await this.headerOf(lines, sessionId);
      return header ? { ...header, mtimeMs: st.mtimeMs, sizeBytes: st.size, path: file } : null;
    } catch { return null; /* benign: a torn or foreign file is simply not a listed chat */ }
  }
}
