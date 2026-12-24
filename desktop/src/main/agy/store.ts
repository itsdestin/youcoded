// YouCoded's add-only copy of every Antigravity chat: header line, then TranscriptEvents (native SessionStore's shape) and the
// change lines of lane-file.ts. It is the source for display and search; agy's private store is never read (Terms). Its own folder,
// a sibling of `sessions/`, so it is never listed as a native chat. These files sync between a person's devices, so nothing in
// them may name anything that belongs to one device: agy's own conversation id is kept beside them, in `antigravity-ids/`.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { AUTO_NAME_MAX, shortenPathTokens, stripLeadingAttachmentPaths } from '../conversations/naming-core';
import { nativeStoreSlug } from '../slug-encoding';
import { AGY_IGNORE, AGY_SET, AGY_SETTINGS, laneEvents, laneSettings, olderLine1, type AgySettings } from './lane-file';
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

/** This device's record of a chat's agy conversation. `made` = the chat was made on this device; `from` = the mark of the older
 *  line 1 it replaced (lane-file.ts), if any; `last` = the newest turn (a message or a Clear) that conversation was part of. */
interface AgyIdRecord { acpSessionId: string | null; made?: true; from?: string; last?: string }
/** In AGY_ID_DIR: the chats an older app made here have been recorded. */
const OLDER_RECORDED = '.older-chats-recorded';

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

const isTurn = (e: { type?: unknown }): boolean => e.type === 'user-message' || e.type === 'context-clear';
/** The newest turn a saved chat shows. */
const lastTurn = (lines: unknown[]): string | undefined => laneEvents<{ type?: unknown; uuid?: string }>(lines.slice(1)).filter(isTurn).at(-1)?.uuid;

function asHeader(value: unknown, sessionId?: string): AgySessionHeader | null {
  const h = value as Partial<AgySessionHeader> | null;
  if (!h || typeof h !== 'object' || h.v !== 1 || h.provider !== 'antigravity') return null;
  if (typeof h.sessionId !== 'string' || typeof h.cwd !== 'string') return null;
  if (sessionId !== undefined && h.sessionId !== sessionId) return null;
  return { ...h, acpSessionId: typeof h.acpSessionId === 'string' ? h.acpSessionId : null } as AgySessionHeader;
}

const openingOf = (events: unknown[]): string => {
  const first = (events as TranscriptEvent[]).find((e) => e.type === 'user-message');
  return shortenPathTokens(stripLeadingAttachmentPaths(String((first?.data as { text?: unknown } | undefined)?.text ?? ''))).trim().slice(0, AUTO_NAME_MAX);
};
/** The chat's title as the file has it now, else the opening words of its first message. `lines` = line 1 first. */
export function agyName(lines: unknown[]): string | undefined {
  const header = lines[0] as { title?: unknown } | undefined;
  return laneSettings(lines).title || (typeof header?.title === 'string' && header.title) || openingOf(laneEvents(lines.slice(1))) || undefined;
}

export class AgyStore {
  /** Per-file write queue. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The streamed part being merged, per chat; flushed at any other event so disk order is screen order. */
  private readonly open = new Map<string, TranscriptEvent>();
  /** Lines of a Clear whose write failed: written ahead of the next line, else a reopen brings back what was cleared. */
  private readonly owed = new Map<string, unknown[]>();
  /** Conversation ids this device has not managed to save yet; tried again with the next line. */
  private readonly unsavedIds = new Map<string, AgyIdRecord>();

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
    const sessionId = path.basename(file, '.jsonl');
    const unsaved = this.unsavedIds.get(sessionId);
    if (unsaved) await this.writeId(sessionId, unsaved).catch(() => undefined /* benign: still held here, and tried again with the next line */);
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
  private async readId(sessionId: string): Promise<AgyIdRecord | undefined> {
    const unsaved = this.unsavedIds.get(sessionId);
    if (unsaved) return unsaved;
    try {
      const saved = JSON.parse(await fs.promises.readFile(this.idFile(sessionId), 'utf8')) as { acpSessionId?: unknown; made?: unknown; from?: unknown; last?: unknown };
      return { acpSessionId: typeof saved.acpSessionId === 'string' ? saved.acpSessionId : null, ...(saved.made === true ? { made: true } : {}), ...(typeof saved.from === 'string' ? { from: saved.from } : {}), ...(typeof saved.last === 'string' ? { last: saved.last } : {}) };
    } catch { return undefined; /* benign: no record (or an unreadable one): a resume then starts a new agy conversation from the saved copy */ }
  }

  private olderRecorded: Promise<void> | null = null;

  /**
   * Once per device: the older app recorded nothing beside its files, so the chats it made HERE are recorded now, while every file
   * in the folder is still one of them. WHY before the Mesh starts (boot-hook.ts): a file that comes from another device later must
   * never be recorded as made here. Writes id records only, never over one.
   */
  recordOlderChats(): Promise<void> {
    return (this.olderRecorded ??= (async () => {
      const done = path.join(this.idDir, OLDER_RECORDED);
      if (await fs.promises.access(done).then(() => true, () => false)) return;
      await fs.promises.mkdir(this.idDir, { recursive: true, mode: 0o700 });
      for (const { file, sessionId } of await this.files()) {
        const lines = await this.parse(file).catch(() => [] as unknown[] /* benign: an unreadable chat resumes from its saved copy */);
        const first = lines[0];
        const last = lastTurn(lines);
        const header = asHeader(first, sessionId);
        const from = olderLine1(first);
        if (!header || !from) continue;
        await fs.promises.writeFile(this.idFile(sessionId), JSON.stringify({ acpSessionId: header.acpSessionId, made: true, from, last }), { flag: 'wx', mode: 0o600 })
          .catch(() => undefined /* benign: already recorded, or unwritable: that chat resumes from its saved copy */);
      }
      await fs.promises.writeFile(done, '', { mode: 0o600 });
    })().catch(() => { this.olderRecorded = null; /* benign: tried again at the next read; until then older ids are not believed */ }));
  }

  private async writeId(sessionId: string, value: AgyIdRecord): Promise<void> {
    this.unsavedIds.set(sessionId, value);
    try {
      await fs.promises.mkdir(this.idDir, { recursive: true, mode: 0o700 });
      await atomicWrite(this.idFile(sessionId), JSON.stringify(value), { mode: 0o600 });
    } catch (error) {
      // WHY removed (a full disk still allows it): a record that cannot be replaced would bring a cleared conversation back after a restart.
      await fs.promises.rm(this.idFile(sessionId), { force: true }).catch(() => undefined /* benign: the write's own failure is what is reported */);
      throw error;
    }
    this.unsavedIds.delete(sessionId);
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

  /** Never overwrites an existing chat. */
  create(header: AgySessionHeader): Promise<void> {
    const file = this.pathFor(header.cwd, header.sessionId);
    return this.enqueue(file, async () => {
      // Async: the main process never blocks.
      if (await fs.promises.access(file).then(() => true, () => false)) return;
      const { acpSessionId, ...line } = header;
      await this.writeId(header.sessionId, { acpSessionId, made: true });
      await this.appendLines(file, [line]);
    });
  }

  /** The chat's agy conversation here has now been part of the turn `last`. A lost write only means a later resume starts afresh. */
  private async stamp(sessionId: string, last: string | undefined): Promise<void> {
    const saved = await this.readId(sessionId);
    if (!saved || saved.last === last) return;
    await this.writeId(sessionId, { ...saved, last }).catch(() => undefined /* benign: held in memory and tried again with the next line */);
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
    const written = this.enqueue(file, async () => {
      await this.appendLines(file, [event]);
      if (isTurn(event)) await this.stamp(event.sessionId, event.uuid);
    });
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
      let idFailure: unknown;
      try {
        const lines = await this.parse(file);
        const header = await this.headerOf(lines, sessionId);
        if (!header) return false;
        const mark = olderLine1(lines[0]);
        // WHY the id first: stopping in between must forget a cleared conversation, never keep agy remembering it.
        if (patch.acpSessionId !== undefined && patch.acpSessionId !== header.acpSessionId) {
          const made = (await this.readId(sessionId))?.made;
          // (a new conversation starts from the whole saved copy, or from nothing at a Clear: either way it is up to date)
          const last = line?.uuid ?? lastTurn(lines);
          await this.writeId(sessionId, { acpSessionId: patch.acpSessionId, ...(made ? { made } : {}), ...(mark ? { from: mark } : {}), ...(last ? { last } : {}) }).catch((error) => { idFailure = error; });
        }
        const set: AgySettings = {};
        for (const key of AGY_SETTINGS) if (patch[key] !== undefined && patch[key] !== header[key]) set[key] = patch[key];
        const change = Object.keys(set).length ? [{ type: AGY_SET, set, ...(mark ? { from: mark } : {}), at: Date.now() }] : [];
        await this.appendLines(file, [...(line ? [line] : []), ...change]);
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
      await this.stamp(sessionId, lastTurn(await this.parse(file)));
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

  /**
   * The header to reopen from. WHY the conversation id is withheld when the chat has turns that conversation never saw (it ran on
   * another device and came back): agy would answer as if they never happened. A new one is then told the whole saved copy.
   */
  async readHeader(cwd: string, sessionId: string): Promise<AgySessionHeader | null> {
    const lines = await this.readLines(this.pathFor(cwd, sessionId));
    const header = await this.headerOf(lines, sessionId);
    if (!header?.acpSessionId) return header;
    const saved = await this.readId(sessionId);
    const turn = lastTurn(lines);
    // (an id an older app wrote on line 1 is that app's own, newer than this record)
    return saved?.acpSessionId === header.acpSessionId && turn && saved.last !== turn ? { ...header, acpSessionId: null } : header;
  }

  /**
   * Line 1, with the later changes and this device's agy conversation id applied. The one place that id is decided: an id written
   * on line 1 counts only on the device that made the chat (its record says `made`). Anywhere else, and wherever there is no
   * record, a new conversation starts from the saved copy.
   */
  private async headerOf(lines: unknown[], sessionId: string): Promise<AgySessionHeader | null> {
    const header = asHeader(lines[0], sessionId);
    if (!header) return null;
    await this.recordOlderChats();
    const saved = await this.readId(sessionId);
    const mark = olderLine1(lines[0]);
    // An older app's line 1 is newer than the record unless the record was made from that very line.
    const acpSessionId = mark && saved?.made && saved.from !== mark ? header.acpSessionId : saved?.acpSessionId ?? null;
    return { ...header, ...laneSettings(lines), acpSessionId };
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
