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
//  The session is ended for EVERY move, including one this device's own window made: `initiated` only decides who OPENS the watch view (the window does it itself then). A window that closes, or fails to open the other
//  device's copy, still leaves no session behind (a chat must never run on two devices). A start that is still in flight when the move is learned is waited for and ended (H2).
import { splitChatId } from './transcript-place';
import { needsProgram } from './watch/needs-program';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import type { MoveHostApp, NewChatStart } from './move-bridge';
import type { MeshNewChatWish } from '../../shared/mesh-devices-types';
import { type MeshChatKind } from '../../shared/mesh-chat-kind';

export interface HandOverDeps {
  /** `<mesh dir>/handover` */
  dir: string;
  app: () => MoveHostApp | null;
  /** Stop taking new messages for the chat / take them again. */
  hold(chat: string, to: string): void;
  release(chat: string): void;
  /** Show the chat, in that window, as a chat another device runs. True when it opened. */
  /** `endedSessionId`: the old tab this device just ended (so the window can carry its typed text to the new tab). */
  openWatch(chat: string, windowId: number | null, endedSessionId?: string): Promise<boolean>;
  /** After a `false` from openWatch: is it still trying (the other device cannot be reached just now)? */
  openPending?(chat: string): boolean;
  /** This device is moving the chat itself and has no answer yet. */
  moving?(chat: string): boolean;
  /** Is this device's own window moving the chat to `to` right now? It then opens the other copy itself. */
  initiated(chat: string, to: string): boolean;
  /** The move is done: the chat no longer runs here (its per-chat facts on this device go). */
  /** The session of a chat that left was just ended by the app. */
  ended?(chat: string): void;
  moved?(chat: string): Promise<void>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Timer for the retry of an end that failed (the service's clock; tests pass a fake). */
  setTimeout?(fn: () => void, ms: number): { cancel(): void };
  /** Does the control log, read fresh, name THIS device as the chat's host now? Throws when it cannot be read. */
  hostIsHere?(chat: string): Promise<boolean>;
}
interface Note { v: 1; chat: string; to: string }
/** How long to wait before trying again to end a session that would not end: 1 s, doubling, never more than 10 s (the hold on messages is renewed at every try, and it lasts 30 s). */
const RETRY_FIRST_MS = 1000; const RETRY_MAX_MS = 10_000;
const file = (d: HandOverDeps, chat: string): string => path.join(d.dir, `${createHash('sha256').update(chat).digest('hex').slice(0, 40)}.json`);

/** The first 8 characters of the conversation id: enough to match the other device's log, nothing of the chat itself. */
const shortChat = (chat: string): string => chat.slice(chat.indexOf(':') + 1, chat.indexOf(':') + 9);

export class HandOver {
  readonly #d: HandOverDeps;
  readonly #running = new Set<string>();
  readonly #retries = new Map<string, { cancel(): void }>();
  /** Chats whose old session was asked to end here and would not. */
  readonly #stuck = new Set<string>();
  /** Is this chat's session here one that would not end? Nothing is taken over while it is (service.ts takeOver). */
  stuck(chat: string): boolean { return this.#stuck.has(chat) && !!this.#d.app()?.hasSession(chat); }
  #closed = false;
  constructor(d: HandOverDeps) { this.#d = d; }

  /** The mesh stops: no more retries. (A note still on disk is finished at the next start.) */
  close(): void { this.#closed = true; for (const t of this.#retries.values()) t.cancel(); this.#retries.clear(); }

  /** The control log says `chat` now runs on `to` (hex). Safe to call again for the same chat. */
  async learned(chat: string, to: string): Promise<void> {
    if (this.#running.has(chat)) return;
    this.#running.add(chat);
    let done = false;
    try {
      await ensureDir(this.#d.dir);
      await writeFileDurable(file(this.#d, chat), Buffer.from(JSON.stringify({ v: 1, chat, to } satisfies Note)));
      done = await this.finish(chat, to);
    } finally { this.#running.delete(chat); }
    if (!done) this.retryLater(chat, to, 0);
  }

  /** Steps 2 to 5 for one written note. True when the session is gone (or never was) and the hold was let go; false when it could not be ended: the hold is KEPT and the caller tries again. */
  private async finish(chat: string, to: string): Promise<boolean> {
    // WHY nothing is ended while this device's own move of the chat is unanswered: if it does not start over there, this device takes it back with its session intact (move-chat.ts)
    if (this.#d.moving?.(chat)) return false;
    const app = this.#d.app();
    // WHY the hold comes first, even before looking for a session: a session may be about to appear (a start in flight), and nothing new may reach it once the move is known
    this.#d.hold(chat, to);
    let ended = false;
    try {
      // WHY the log is read again at every try (and at start-up): the chat may have come BACK to this device while the end kept failing; its session is then the right one and must not be ended.
      let here = false;
      try { here = (await this.#d.hostIsHere?.(chat)) ?? false; } catch { this.#d.log?.('handover-host-read-failed'); return false; /* benign: not knowing is not a reason to end a session; the hold stays and the next try looks again */ }
      if (here) {
        await fs.promises.rm(file(this.#d, chat), { force: true });
        ended = true;
        return true;
      }
      // a start that is still running is waited for: it ends itself if the log no longer names this device, and if not, it is ended here
      await startInFlight(chat)?.then(() => undefined, () => undefined /* benign: a failed start leaves no session; the check below sees that */);
      // WHY these INFO lines (live bug: the losing device logged nothing, so a stale tab could not be traced): ids cut short, never chat words
      this.#d.log?.('handover-asked', { chat: shortChat(chat), to: to.slice(0, 8), hasSession: app?.hasSession(chat) ? 'yes' : 'no' });
      if (app?.hasSession(chat)) {
        let windowId: number | null; let endedId: string | undefined;
        try { ({ windowId, sessionId: endedId } = await app.endSession(chat)); this.#d.log?.('handover-session-ended', { chat: shortChat(chat), window: windowId ?? -1 }); this.#d.ended?.(chat); }
        catch { this.#stuck.add(chat); this.#d.log?.('handover-end-failed'); return false; /* WHY the hold stays: the old session still runs, and a chat must never keep taking messages on the device it left. The note stays too; a retry (and the next start) ends it. */ }
        // a window that cannot reach the other device now still has the chat (its copy is simply closed); the person opens it from the list. The note is deleted either way: the session HAS ended.
        // The window that made the move opens the other device's copy itself.
        this.showWhere(chat, to, windowId, endedId);
      }
      await fs.promises.rm(file(this.#d, chat), { force: true });
      await this.#d.moved?.(chat);
      ended = true;
      return true;
    } finally {
      // WHY the hold is let go only once the session is gone (or there never was one): until then a message could still reach it
      if (ended) this.#d.release(chat);
    }
  }

  /** A session of a chat that now runs on `to` was ended here: its window shows it there.
   *  WHY not awaited (random moves test): opening can be retried for minutes, and while a hand-over was still "running" the news that the chat had since
   *  come back here and left again was ignored (`learned`), leaving a session running a chat another device owns. */
  showWhere(chat: string, to: string, windowId: number | null, endedId: string | undefined): void {
    if (this.#d.initiated(chat, to)) this.#d.log?.('handover-watch-left-to-window', { chat: shortChat(chat) });
    else void this.#openCopy(chat, to, windowId, endedId);
  }

  async #openCopy(chat: string, to: string, windowId: number | null, endedId: string | undefined): Promise<void> {
    try {
      if (await this.#d.openWatch(chat, windowId, endedId)) this.#d.log?.('handover-watch-opened', { chat: shortChat(chat), to: to.slice(0, 8) });
      else this.#d.log?.(this.#d.openPending?.(chat) ? 'handover-open-waiting' : 'handover-open-failed');
    } catch { this.#d.log?.('handover-open-failed'); /* benign: the session has ended and the person opens the chat from the list */ }
  }

  /** Try to end a session that would not end, again and again (slower each time, never slower than 10 s) while the app runs. WHY not only at the next start: the chat would keep running on two devices until then. */
  private retryLater(chat: string, to: string, n: number): void {
    if (this.#closed || this.#retries.has(chat)) return;
    const wait = Math.min(RETRY_FIRST_MS * 2 ** n, RETRY_MAX_MS);
    const set = this.#d.setTimeout ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return { cancel: () => clearTimeout(t) }; });
    this.#retries.set(chat, set(() => {
      this.#retries.delete(chat);
      if (this.#closed) return;
      if (this.#running.has(chat)) { this.retryLater(chat, to, n); return; }
      this.#running.add(chat);
      void this.finish(chat, to).then((ok) => { if (!ok) this.retryLater(chat, to, n + 1); }, () => { this.#d.log?.('handover-retry-failed'); this.retryLater(chat, to, n + 1); }).finally(() => { this.#running.delete(chat); });
    }, wait));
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
      if (note) {
        if (!this.#running.has(note.chat)) {
          this.#running.add(note.chat);
          let ok = false;
          try { ok = await this.finish(note.chat, note.to); } finally { this.#running.delete(note.chat); }
          if (!ok) this.retryLater(note.chat, note.to, 0);
        }
      }
      else await fs.promises.rm(path.join(this.#d.dir, n), { force: true });
    }
  }
}

// ---------------------------------------------------------------- starting a chat that is this device's
export interface StartDeps {
  /** Why this start answered no, when the app's own start was not what failed. */
  why?(chat: string, reason: string): void;
  app: () => MoveHostApp | null;
  /** What the chat names: project folder, kind, last model (from the chat's own facts). null = the chat is not known. */
  factsOf(chat: string): Promise<{ cwd: string | null; runtime: MeshChatKind; model: string | null; provider: string | null } | null>;
  /** The id the transcript was placed under (a fresh one when it was placed beside an older file). */
  sessionIdOf(chat: string): string;
  /** Does the control log STILL name this device as running the chat? Read fresh. False when it cannot be read. */
  stillMine(chat: string): Promise<boolean>;
  /** A session just started here was ended because the chat moved meanwhile. */
  endedMoved?(chat: string, ended: { windowId: number | null; sessionId?: string }): void;
  /** How long one start may take before it is given up (default 60 s). A test shortens it. */
  limitMs?: number;
  setTimeout?(fn: () => void, ms: number): { cancel(): void };
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** A session of the chat came up here. */
  afterStart?(chat: string): void;
  /**
   * Talk-only (design 5.4), decided per start: how the chat starts on THIS device given where its project stands. `refuse`: the project is not here and nobody asked for talk-only (the chat is NOT started: never the
   * home folder, never a fresh empty chat). `talkOnly`: start without the project. `note`: text for the assistant's instructions for this start. `after`: the control entry to write once the session is up.
   * Absent = every start is ordinary (the old behaviour).
   */
  talk?(chat: string, f: { cwd: string | null; runtime: MeshChatKind }): Promise<{ refuse: true } | { talkOnly: boolean; note?: string; after?: () => Promise<void> }>;
}
const START_LIMIT_MS = 60_000;
/** WHY the entry is the REAL start (not a time-limited copy): a start that outlives its limit is still running, and a second open must join it, never begin another (two sessions writing one chat). Each caller applies its own limit. */
const inflight = new Map<string, Promise<boolean>>();
/** Starts that ended by refusing for a missing project (see the re-run in ensureRunning). A weak set: nothing to clean up. */
const refusedMissing = new WeakSet<Promise<boolean>>();
const limited = (p: Promise<boolean>, ms: number, setT: StartDeps['setTimeout'], late?: () => void): Promise<boolean> => {
  const set = setT ?? ((fn: () => void, n: number) => { const t = setTimeout(fn, n); t.unref?.(); return { cancel: () => clearTimeout(t) }; });
  return new Promise<boolean>((resolve, reject) => {
    const timer = set(() => { late?.(); resolve(false); }, ms);
    p.then((v) => { timer.cancel(); resolve(v); }, (e) => { timer.cancel(); reject(e); });
  });
};
/** A start of this chat that is running right now (undefined: none). The hand-over waits for it, but never longer than the limit. */
const startInFlight = (chat: string): Promise<boolean> | undefined => { const p = inflight.get(chat); return p ? limited(p, START_LIMIT_MS, undefined) : undefined; };
/** Make sure the chat runs here: nothing to do when a session exists; otherwise start it in the background. One start per chat at a time. */
export function ensureRunning(d: StartDeps, chat: string, retried = false): Promise<boolean> {
  const app = d.app();
  if (!app) return Promise.resolve(false);
  if (app.hasSession(chat)) return Promise.resolve(true);
  const hit = inflight.get(chat);
  // WHY a time limit per caller: a start that never settles (facts that never arrive) would otherwise wedge every later open and send of the chat. A caller past its limit is told "failed"; the start itself goes on, and
  // if it finishes LATER the check below ends the session it made when the chat is no longer this device's.
  if (hit) {
    // WHY one re-run after a project-missing refusal (reviewer item 5): a plain start (an on-demand open) that began first is refused because nobody had asked for talk-only yet; a talk-only start that JOINED it would take that refusal as its own answer and
    // then needlessly hand the chat back. The `talk` hook is asked again, once: it now sees the ask and starts the chat talk-only (or refuses again, and the answer stands).
    const joined = limited(hit, d.limitMs ?? START_LIMIT_MS, d.setTimeout);
    return retried ? joined : joined.then((ok) => (!ok && refusedMissing.has(hit) ? ensureRunning(d, chat, true) : ok));
  }
  let refused = false;
  const p = (async (): Promise<boolean> => {
    const no = (why: string): false => { d.why?.(chat, why); return false; };
    // WHY timed step by step: a slow start can only be read on the person's own computers
    let at = Date.now(); const took: Record<string, number> = {};
    const step = (name: string): void => { took[name] = Date.now() - at; at = Date.now(); };
    const f = await d.factsOf(chat);
    step('factsMs');
    if (!f) return no('This device does not have the chat\'s details yet.');
    // WHY the log is looked at again after the facts and after the start (H2): a move can be learned, or a second move can win, while this start is under way; a session that comes up for a chat that now runs elsewhere is ended at once
    if (!(await d.stillMine(chat))) return no('The chat is not this device\'s to run, or news of a move has not arrived.');
    const plan = d.talk ? await d.talk(chat, f) : { talkOnly: false };
    if ('refuse' in plan) { refused = true; d.log?.('session-start-refused-project-missing', { chat: shortChat(chat) }); return no('The chat\'s project folder is not on this device.'); }
    const how = { ...(plan.talkOnly ? { talkOnly: true } : {}), ...(plan.note ? { note: plan.note } : {}) };
    // WHY the SAME checks a move makes (project, sign-in, provider and model): a chat opened by another device must never start on something the target would have refused it for
    step('checksMs');
    const cannot = await app.canStart({ chat, ...f, ...how });
    step('canStartMs');
    if (cannot) return no(`This device cannot start it: ${cannot}.`);
    const sessionId = d.sessionIdOf(chat);
    // WHY here too: the last step before a program is given it as an argument
    if (!splitChatId(`${f.runtime}:${sessionId}`)) return no('This chat cannot be started: its id is not a chat id.');
    const ok = await app.startSession({ chat, ...f, ...how, sessionId });
    step('programMs');
    d.log?.('start-steps', { chat: shortChat(chat), ...took });
    d.log?.('session-started-here', { chat: shortChat(chat), ok: ok ? 'yes' : 'no', ...(ok ? {} : { why: (app.startFailure?.(chat) ?? 'not said').slice(0, 160) }), ...(plan.talkOnly ? { talkOnly: 'yes' } : {}) });   // WHY: the other device's watch can start a chat here on demand; the log must say so
    // WHY what ended is passed on: a hand-over waiting for this start finds no session, so this is the only place that knows which window showed it
    if (ok && !(await d.stillMine(chat))) { const ended = await app.endSession(chat); d.endedMoved?.(chat, ended); return no('The chat moved to another device while it was starting.'); }
    // WHY the control entry comes only after the session is up, and a failed write ends the session again: the log must never say "talk-only" (or "files are back") about a chat that is not running that way
    if (ok && plan.after) { try { await plan.after(); } catch (e) { d.log?.('talk-only-entry-failed'); await app.endSession(chat); throw e; } }
    if (ok) d.afterStart?.(chat);
    return ok;
  })().finally(() => { if (refused) refusedMissing.add(p); if (inflight.get(chat) === p) inflight.delete(chat); });
  inflight.set(chat, p);
  const limit = d.limitMs ?? START_LIMIT_MS;
  return limited(p, limit, d.setTimeout, () => d.why?.(chat, `The program had not started after ${Math.round(limit / 1000)} seconds.`));
}

/** Who is asking, and why (watch/wire.ts AskBody). `old`: a build from before that rule, which never starts a program. */
/**
 * WHY (live, a paired device's send): a Claude Code program counts as started before the helper inside it takes messages; the queue then answers "unavailable", or "still starting", for a moment.
 * A local window types into the terminal instead; a watching one cannot, and put the words back. So while the program is that young the ask is held here, the watcher told it is still starting.
 */
async function takesMessages(ask: () => Promise<unknown>, startedAt: () => number | null, starting?: () => void): Promise<void> {
  for (let said = false; ; said = true) {
    const at = startedAt();
    if (at === null || Date.now() - at >= START_LIMIT_MS) return;
    const a = (await ask()) as { status?: string; retryable?: boolean; heldFor?: string; notSent?: unknown } | null;
    // (a hold for a move or an update is its own answer, not a program coming up)
    if (!(a?.status === 'unavailable' || (a?.retryable && !a.heldFor && !a.notSent))) return;
    if (!said) starting?.();
    await new Promise((r) => setTimeout(r, 500));
  }
}
const TERMINAL_LINES: readonly string[] = ['session:queue-action', 'session:claude-control'];

export interface Asker { act: 'look' | 'open' | 'message'; old?: boolean }
/** `run`: the program is up (or nothing here needs deciding). `down`: not running and this asker may not start it. `closed`: what it shows was closed by a person. */
export type StartAnswer = 'run' | 'down' | 'closed' | 'too-old';

/**
 * Wrap the host side of watching so a chat that is THIS device's by the control log, but has no live session here, is started when the PERSON asks for it from another device
 * (they open it from the list, or send it a message). `hosted(chat)` is the control log's claim for this device (null = not this device's); `ensure` decides and starts (service.startForView).
 * WHY a wrapper and not an edit of watch/**: another builder works there; the host port is already a plain object of functions.
 */
export function withOnDemandStart<P extends {
  hostEntryOf(version: string): string | null;
  open(version: string, wake?: boolean, old?: boolean): Promise<{ ok: true; reply: unknown } | { ok: false; gone?: boolean; refused?: 'closed' | 'too-old' }>;
  call(peer: never, version: string, channel: string, payload: unknown, old?: boolean): Promise<unknown>;
  openKeyOf?(version: string): string | null;
}>(base: P, d: { chatOf(version: string): string | null; hosted(chat: string): string | null; ensure(chat: string, by: Asker): Promise<StartAnswer>; /** did the last start of it here fail? */ failed?(chat: string): boolean; /** when the Claude Code program running it here was started; null: none */ startedAt?(chat: string): number | null }): P {
  return {
    ...base,
    hostEntryOf: (v: string) => { const c = d.chatOf(v); return base.hostEntryOf(v) ?? (c ? d.hosted(c) : null); },
    open: async (v: string, wake?: boolean, old?: boolean, send?: boolean, starting?: () => void) => {
      const c = d.chatOf(v);
      // WHY not after a failed start: looking at a chat must not start it behind the back of the box that says it would not start (Try again, a person's open, does)
      if (c && d.hosted(c) && (send || wake || !d.failed?.(c))) {
        // (said only when a program really has to be started for something a person did)
        if ((wake || send) && !old && base.openKeyOf?.(v) === null) starting?.();
        const a = await d.ensure(c, { act: wake ? 'open' : send ? 'message' : 'look', old });
        if (a !== 'run') return { ok: false as const, gone: true, ...(a === 'down' ? {} : { refused: a }) };
      }
      return base.open(v);
    },
    call: async (peer: never, v: string, channel: string, payload: unknown, old?: boolean, starting?: () => void) => {
      const c = d.chatOf(v);
      if (c && d.hosted(c) && needsProgram(channel, payload)) {
        if (!old && base.openKeyOf?.(v) === null) starting?.();
        const a = await d.ensure(c, { act: 'message', old });
        if (a === 'closed' || a === 'too-old') throw Object.assign(new Error(a), { refusal: a });
        if (!old && TERMINAL_LINES.includes(channel)) await takesMessages(() => base.call(peer, v, 'session:queue-action', { action: { kind: 'identity' } }), () => d.startedAt?.(c) ?? null, starting);
      }
      return base.call(peer, v, channel, payload);
    },
  };
}

/** A NEW chat on this device, asked by a paired device: the same gate as a resumed one (sign-in, project folder, model), then the app's own start. */
export async function startNewHere(app: MoveHostApp, wish: MeshNewChatWish): Promise<NewChatStart> {
  if (!app.startNewChat) return { ok: false, reason: 'not-available' };
  // WHY before the gate: the gate looks the folder up on disk, and a path from another device that was never offered must not be touched (a network path would sign in to it)
  if (wish.project !== null && !app.offersProject?.(wish.project)) return { ok: false, reason: 'project-missing' };
  const refusal = await app.canStart({ chat: `${wish.kind}:new`, cwd: wish.project, runtime: wish.kind, model: wish.model, provider: wish.provider });
  return refusal ? { ok: false, reason: refusal } : app.startNewChat(wish);
}
