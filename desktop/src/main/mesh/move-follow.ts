// What a device does when a chat it RUNS has moved to another device, and when it must START a chat that is its own (watching deck 2 follow-ups, Destin 2026-12-07).
//
//  HAND-OVER (this device ran the chat; the control log now names another device):
//   1. a short note is written first (journal) saying "end the session of <chat>, it moved to <device>", so a kill between learning and ending finishes at the next start;
//   2. new messages for the chat are refused from then on (the hold in move-chat.ts), so nothing NEW can be typed into the old session;
//   3. the session ends cleanly (its commands and helpers stop with it);
//   4. the window that showed it switches, in place, to watching the chat on its new device (the same path "open a chat on another device" uses);
//   5. the note is deleted.
//  Anything the person typed and sent that had not reached the other device stays in this device's copy as the other version, exactly as before: nothing here touches the chat's lines.
//  A device that was OFF when the move happened learns it from the control log when it comes back and does the same.
//  A chat the person moved from THIS device's own window (`initiated`) is handled by that window's own steps, not here.
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import type { MoveHostApp } from './move-bridge';

export interface HandOverDeps {
  /** `<mesh dir>/handover` */
  dir: string;
  app: () => MoveHostApp | null;
  /** Stop taking new messages for the chat / take them again. */
  hold(chat: string, to: string): void;
  release(chat: string): void;
  /** Show the chat, in that window, as a chat another device runs. True when it opened. */
  openWatch(chat: string, windowId: number | null): Promise<boolean>;
  /** Chats this device's own window is moving away itself right now. */
  initiated(chat: string): boolean;
  log?: (event: string) => void;
}
interface Note { v: 1; chat: string; to: string }
const file = (d: HandOverDeps, chat: string): string => path.join(d.dir, `${createHash('sha256').update(chat).digest('hex').slice(0, 40)}.json`);

export class HandOver {
  readonly #d: HandOverDeps;
  readonly #running = new Set<string>();
  constructor(d: HandOverDeps) { this.#d = d; }

  /** The control log says `chat` now runs on `to` (hex). Safe to call again for the same chat. */
  async learned(chat: string, to: string): Promise<void> {
    if (this.#d.initiated(chat) || this.#running.has(chat)) return;
    this.#running.add(chat);
    try {
      await ensureDir(this.#d.dir);
      await writeFileDurable(file(this.#d, chat), Buffer.from(JSON.stringify({ v: 1, chat, to } satisfies Note)));
      await this.finish(chat, to);
    } finally { this.#running.delete(chat); }
  }

  /** Steps 2 to 5 for one written note. */
  private async finish(chat: string, to: string): Promise<void> {
    const app = this.#d.app();
    if (app?.hasSession(chat)) {
      this.#d.hold(chat, to);
      const { windowId } = await app.endSession(chat);
      // WHY the hold is let go only once the session is gone: until then a message could still reach it
      this.#d.release(chat);
      // a window that cannot reach the other device now still has the chat (its copy is simply closed); the person opens it from the list. The note is deleted either way: the session HAS ended.
      if (!(await this.#d.openWatch(chat, windowId))) this.#d.log?.('handover-open-failed');
    }
    await fs.promises.rm(file(this.#d, chat), { force: true });
  }

  /** At start: finish every note a kill left behind. */
  async resume(): Promise<void> {
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.#d.dir); } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; }
    for (const n of names) {
      if (!/^[0-9a-f]{40}\.json$/.test(n)) continue;
      const raw = await readFileIfExists(path.join(this.#d.dir, n));
      let note: Note | null = null;
      try { const j = JSON.parse(raw?.toString('utf8') ?? 'null') as Note | null; if (j && j.v === 1 && typeof j.chat === 'string') note = j; } catch { this.#d.log?.('handover-note-damaged'); /* benign: a damaged note is dropped below; the next control-log change names the move again */ }
      if (note) { if (!this.#running.has(note.chat)) { this.#running.add(note.chat); try { await this.finish(note.chat, note.to); } finally { this.#running.delete(note.chat); } } }
      else await fs.promises.rm(path.join(this.#d.dir, n), { force: true });
    }
  }
}

// ---------------------------------------------------------------- starting a chat that is this device's
export interface StartDeps {
  app: () => MoveHostApp | null;
  /** What the chat names: project folder, kind, last model (from the chat's own facts). null = the chat is not known. */
  factsOf(chat: string): Promise<{ cwd: string | null; runtime: string; model: string | null } | null>;
  /** The id the transcript was placed under (a fresh one when it was placed beside an older file). */
  sessionIdOf(chat: string): string;
}
const inflight = new Map<string, Promise<boolean>>();
/** Make sure the chat runs here: nothing to do when a session exists; otherwise start it in the background. One start per chat at a time. */
export function ensureRunning(d: StartDeps, chat: string): Promise<boolean> {
  const app = d.app();
  if (!app) return Promise.resolve(false);
  if (app.hasSession(chat)) return Promise.resolve(true);
  const hit = inflight.get(chat);
  if (hit) return hit;
  const p = (async (): Promise<boolean> => {
    const f = await d.factsOf(chat);
    if (!f) return false;
    return app.startSession({ chat, ...f, sessionId: d.sessionIdOf(chat) });
  })().finally(() => { inflight.delete(chat); });
  inflight.set(chat, p);
  return p;
}

/**
 * Wrap the host side of watching so a chat that is THIS device's by the control log, but has no live session here, starts one when another device opens it or types into it
 * (instead of being answered "no longer has this chat open"). `hosted(chat)` is the control log's claim for this device (null = not this device's); `ensure` starts the session (ensureRunning).
 * WHY a wrapper and not an edit of watch/**: another builder works there; the host port is already a plain object of functions.
 */
export function withOnDemandStart<P extends {
  hostEntryOf(version: string): string | null;
  open(version: string): Promise<{ ok: true; reply: unknown } | { ok: false; gone?: boolean }>;
  call(peer: never, version: string, channel: string, payload: unknown): Promise<unknown>;
}>(base: P, d: { chatOf(version: string): string | null; hosted(chat: string): string | null; ensure(chat: string): Promise<boolean> }): P {
  return {
    ...base,
    hostEntryOf: (v: string) => { const c = d.chatOf(v); return base.hostEntryOf(v) ?? (c ? d.hosted(c) : null); },
    open: async (v: string) => { const c = d.chatOf(v); if (c && d.hosted(c) && !(await d.ensure(c))) return { ok: false as const, gone: true }; return base.open(v); },
    call: async (peer: never, v: string, channel: string, payload: unknown) => { const c = d.chatOf(v); if (c && d.hosted(c)) await d.ensure(c); return base.call(peer, v, channel, payload); },
  };
}
