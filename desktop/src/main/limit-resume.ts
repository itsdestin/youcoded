// "Continue when my limit resets": the computer's one timer for a chat stopped by a PLAN limit.
//
// WHY main: the send must happen once, whether a window, a phone or nobody is looking. Nothing is sent
// unless the person pressed the button for this stop; anything they do in the chat cancels it; and a
// reset the computer missed (app closed, asleep) becomes a button, never a late send.
// Electron-free and injected, so tests drive it.
import type { LimitResumeAction, LimitResumeView } from '../shared/session-live-types';
import { isChatGptLimitMessage } from '../shared/chatgpt-types';
import { isPlaceholderModelId } from '../shared/model-ids';
import { atomicWrite } from './atomic-write';
import { reportFailure } from './report-failure';
import fs from 'fs';

/** Sent a little after the reset, so the service has really reset (and Claude Code, if it waits too, goes first). */
export const FIRE_GRACE_MS = 30_000;
/** Later than this past the reset means the computer was asleep or the app shut: show a button instead. */
export const LATE_MS = 5 * 60_000;
const TICK_MS = 5_000;
/** How long to wait for the numbers that carry the reset time to catch up with the refusal. */
const FIND_RESET_MS = 60_000;
/** A saved wait this far past its reset is forgotten. */
const SAVED_KEPT_MS = 8 * 86_400_000;

/** Events that mean the chat moved on without us: someone typed, or a turn is running. */
const MOVED_ON = new Set(['user-message', 'assistant-text', 'tool-use', 'assistant-thinking', 'context-clear', 'user-interrupt']);
/** Claude Code 2.1.3xx can wait for the reset by itself and says so on screen; then this app stays out of it. */
const CC_WAITS_ITSELF = /set to continue automatically|continuing automatically/i;
/** Its footer while the wait is live. The older line above stays on screen after a cancel. */
const CC_WAIT_LIVE = /(Continuing automatically at [^\n]*?|Continuing shortly)\s*·\s*esc to cancel/i;

interface Window { utilization: number | null; resets_at: string }
export interface UsageWindows { five_hour?: Window | null; seven_day?: Window | null; other?: Array<Window & { minutes?: number }> | null }

/** When the limit that stopped a chat resets, or null when it cannot be known (then nothing is offered). */
export function resetTimeFrom(usage: UsageWindows | null | undefined, words: string, now: number): number | null {
  const future = (w: Window | null | undefined): number | null => {
    const t = Date.parse(w?.resets_at ?? '');
    return Number.isFinite(t) && t > now ? t : null;
  };
  const full = [usage?.five_hour, usage?.seven_day, ...(usage?.other ?? [])]
    .filter((w) => (w?.utilization ?? 0) >= 100)
    .map(future)
    .filter((t): t is number => t !== null);
  if (full.length) return Math.max(...full);
  // Claude Code's numbers can trail its refusal by a request; its own words still say which window.
  if (/your (session|5-hour) limit/i.test(words)) return future(usage?.five_hour);
  if (/your weekly limit/i.test(words)) return future(usage?.seven_day);
  // ChatGPT's sentence names its window too (chatGptLimitMessage), and its numbers can stop short of 100%.
  const named = /ChatGPT's (5-hour|weekly|(\d+)-day) session limit/.exec(words);
  if (named?.[1] === '5-hour') return future(usage?.five_hour);
  if (named?.[1] === 'weekly') return future(usage?.seven_day);
  if (named?.[2]) return future(usage?.other?.find((w) => Math.round((w.minutes ?? 0) / 1440) === Number(named[2])));
  return null;
}

/** The two kinds of chat covered. Antigravity is not. */
export type LimitEngine = 'claude' | 'native';

/** Is this transcript event a plan-limit stop? `engine` says which wording to look for. */
export function isLimitStop(event: LimitEvent, engine: LimitEngine): boolean {
  const d = (event.data ?? {}) as { text?: string; model?: string; apiError?: string; parentAgentToolUseId?: string; agentId?: string };
  if (d.parentAgentToolUseId || d.agentId) return false; // a helper's own file, not the conversation
  switch (engine) {
    case 'native':
      return event.type === 'session-error' && isChatGptLimitMessage(d.text);
    case 'claude':
      // Claude Code labels the refusal; the usage numbers then decide whether it is the plan's limit at all.
      return event.type === 'assistant-text'
        && (d.apiError === 'rate_limit' || (isPlaceholderModelId(d.model ?? '') && /^you.ve hit your\b/i.test(d.text ?? '')));
  }
}

export interface LimitEvent {
  type: string;
  sessionId: string;
  uuid: string;
  timestamp: number;
  /** Each event type carries its own shape; only the fields a limit stop uses are read. */
  data?: unknown;
}

export interface LimitResumeDeps {
  publish(sessionId: string, view: LimitResumeView | null): void;
  /** Which kind of live chat this is; null = not live, or a kind this does not cover. */
  engine(sessionId: string): LimitEngine | null;
  /** The live chats and the id each keeps across restarts (for a wait saved before the app closed). */
  liveChats(): Array<{ sessionId: string; key: string }>;
  usage(engine: LimitEngine): Promise<UsageWindows | null>;
  /** Claude Code's visible screen. */
  screen(sessionId: string): string | null;
  /** A question card is up in the chat (Claude Code's own limit menu included). */
  cardOpen(sessionId: string): boolean;
  working(sessionId: string): boolean;
  /** Send "continue" through the guarded path. False = it was not sent. */
  send(sessionId: string): Promise<boolean>;
  store: { load(): Promise<Record<string, number>>; save(chats: Record<string, number>): Promise<void> };
  now?(): number;
  /** The Inbox's view of this chat's limit stop (main/inbox/). null: the wait was let go. */
  noted?(sessionId: string, note: { phase: 'offer' | 'waiting' | 'missed' | 'past' | 'theirs'; resetsAt?: number } | null): void;
  /** The person typed or sent something here. */
  typed?(sessionId: string): void;
  /** Arm without being asked. Never for Claude Code, which waits by itself or asks the person in its own menu. */
  mayArm?(sessionId: string): boolean;
  /** Take the chat's stop before sending; false = it must not be sent. `auto`: nobody pressed for this wait. */
  claim?(sessionId: string, auto: boolean): boolean;
}

interface Stop {
  key: string | null;
  engine: LimitEngine;
  /** Undefined while the reset time is still being looked up (nothing is shown). */
  phase?: LimitResumeView['phase'];
  resetsAt: number;
  /** The limit line's own time: anything newer means the chat moved on. */
  since: number;
  uuid: string;
  words: string;
  giveUpAt: number;
  /** The wait was armed by the app, not the person. */
  auto?: boolean;
  /** The person cancelled this stop's wait: it is never armed by itself again. */
  cancelled?: boolean;
}

export class LimitResume {
  private readonly stops = new Map<string, Stop>();
  private readonly shown = new Map<string, string>();
  private saved = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private quitting = false;
  private readonly now: () => number;
  readonly ready: Promise<void>;

  constructor(private readonly deps: LimitResumeDeps) {
    this.now = deps.now ?? Date.now;
    this.ready = deps.store.load().then((chats) => {
      for (const [key, at] of Object.entries(chats)) {
        if (typeof at === 'number' && at + SAVED_KEPT_MS > this.now()) this.saved.set(key, at);
      }
      this.schedule();
    }).catch((e) => { reportFailure({ where: 'LimitResume', what: 'read the saved waits', cause: e }); });
  }

  /** Every live transcript event of every chat. */
  noteTranscript(event: LimitEvent): void {
    const engine = this.deps.engine(event.sessionId);
    if (!engine) return;
    const stop = this.stops.get(event.sessionId);
    if (isLimitStop(event, engine)) {
      // Still armed and refused again with nobody having typed (a notice, a retry of Claude Code's own): stay armed.
      if (stop?.phase === 'waiting') { stop.since = event.timestamp; stop.uuid = event.uuid; return; }
      this.stops.delete(event.sessionId);
      if (stop) { this.remember(stop.key, null); this.publish(event.sessionId); }
      const key = this.deps.liveChats().find((c) => c.sessionId === event.sessionId)?.key ?? null;
      this.stops.set(event.sessionId, {
        key, engine, resetsAt: 0, since: event.timestamp, uuid: event.uuid,
        words: (event.data as { text?: string } | undefined)?.text ?? '', giveUpAt: this.now() + FIND_RESET_MS,
        ...(stop?.cancelled ? { cancelled: true } : {}),
      });
      void this.findReset(event.sessionId);
      this.schedule();
      return;
    }
    // A recorded command (Claude Code's own /rate-limit-options menu) or a notice is not the person taking the chat
    // back; what they really type is caught where it is typed.
    const d = event.data as { slashCommand?: boolean; injected?: unknown } | undefined;
    if (event.type === 'user-message' && (d?.slashCommand || d?.injected)) return;
    if (stop && MOVED_ON.has(event.type) && event.uuid !== stop.uuid && event.timestamp >= stop.since) this.drop(event.sessionId);
  }

  /** The person typed or sent something in this chat (terminal keys, a chat send). */
  noteTyped(sessionId: string): void {
    this.deps.typed?.(sessionId);
    if (this.stops.has(sessionId)) this.drop(sessionId);
  }

  /** Raw terminal input. Escape sequences alone (focus, cursor reports, arrows) are not typing, and neither are the
   *  keys that answer a card (choosing "Stop and wait" on Claude Code's limit menu must not take the offer away). */
  noteInput(sessionId: string, text: unknown): void {
    if (typeof text !== 'string' || this.deps.cardOpen(sessionId)) return;
    // eslint-disable-next-line no-control-regex
    const typed = text.replace(/\x1b(\[[0-9;?<>]*[a-zA-Z~]|O[a-zA-Z]|[\]P][^\x07\x1b]*(\x07|\x1b\\))/g, '');
    if (!typed) return;
    this.deps.typed?.(sessionId);
    this.drop(sessionId);
  }

  /** The chat was closed: the wait is off. A saved one stays, because closing the window ends chats that come back
   *  next time, and those are then shown the offer or the button (restore()), never sent anything. */
  forget(sessionId: string): void {
    if (this.quitting) return; // the app is closing: nothing to tell anyone
    if (this.stops.delete(sessionId)) { this.publish(sessionId); this.schedule(); }
    this.shown.delete(sessionId);
  }

  /** A card opened or closed: the offer hides behind Claude Code's own limit menu. */
  refresh(sessionId: string): void {
    if (this.stops.has(sessionId)) this.publish(sessionId);
  }

  async action(sessionId: string, action: LimitResumeAction): Promise<{ ok: boolean }> {
    const stop = this.stops.get(sessionId);
    if (!stop?.phase) return { ok: false };
    if (action === 'arm' && stop.phase === 'offer') {
      stop.auto = false;
      stop.cancelled = false;
      this.set(sessionId, stop, this.now() < stop.resetsAt ? 'waiting' : 'missed');
      return { ok: true };
    }
    if (action === 'cancel' && stop.phase === 'waiting') {
      stop.cancelled = true;
      this.set(sessionId, stop, 'offer');
      return { ok: true };
    }
    if (action === 'continue' && stop.phase === 'missed') return { ok: await this.fire(sessionId, stop) };
    return { ok: false };
  }

  /** Quit: timers stop and what is saved stays as it is. */
  stop(): void {
    this.quitting = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Public for tests; the timer calls it. */
  async tick(): Promise<void> {
    if (this.quitting) return;
    this.restore();
    const now = this.now();
    for (const [sessionId, stop] of [...this.stops]) {
      // A send or a lookup above outlasts a tick: the next one may have handled this chat already.
      if (this.stops.get(sessionId) !== stop) continue;
      if (this.deps.engine(sessionId) === null) { this.forget(sessionId); continue; }
      if (this.leftToClaude(sessionId, stop)) continue;
      if (!stop.phase) {
        if (now > stop.giveUpAt) this.stops.delete(sessionId);
        else await this.findReset(sessionId);
      } else if (stop.phase === 'offer') {
        // Past the reset there is nothing left to wait for.
        if (now >= stop.resetsAt) { this.deps.noted?.(sessionId, { phase: 'past', resetsAt: stop.resetsAt }); this.forget(sessionId); }
        else this.publish(sessionId);
      } else if (stop.phase === 'waiting' && now >= stop.resetsAt + FIRE_GRACE_MS) {
        if (now > stop.resetsAt + LATE_MS) this.set(sessionId, stop, 'missed');
        else if (this.deps.working(sessionId)) this.drop(sessionId); // it is already going again
        else await this.fire(sessionId, stop);
      }
    }
    this.schedule();
  }

  /** One send. Removed first, so no second tick or second screen can send it again; still limited = a new stop, a new offer. */
  private async fire(sessionId: string, stop: Stop): Promise<boolean> {
    // A press on 'missed' is the person's own; a wait that ran out is `auto` unless they armed it.
    const auto = stop.phase === 'waiting' && !!stop.auto;
    if (stop.phase === 'waiting' && this.deps.claim && !this.deps.claim(sessionId, auto)) { this.set(sessionId, stop, 'missed'); return false; }
    this.drop(sessionId);
    let sent = false;
    try { sent = await this.deps.send(sessionId); } catch (e) { reportFailure({ where: 'LimitResume', what: 'send continue', cause: e }); }
    // Not sent (a question or half-typed message in the way): leave the person the button.
    if (!sent && !this.stops.has(sessionId) && this.deps.engine(sessionId)) {
      this.stops.set(sessionId, stop);
      this.set(sessionId, stop, 'missed');
    }
    return sent;
  }

  /** Claude Code is waiting for the reset by itself (its screen says so): then the app stays out of it. */
  private leftToClaude(sessionId: string, stop: Stop): boolean {
    if (stop.engine !== 'claude') return false;
    const screen = this.deps.screen(sessionId) ?? '';
    if (!CC_WAITS_ITSELF.test(screen)) return false;
    if (CC_WAIT_LIVE.test(screen)) this.deps.noted?.(sessionId, { phase: 'theirs', ...(stop.resetsAt ? { resetsAt: stop.resetsAt } : {}) });
    this.stops.delete(sessionId);
    this.remember(stop.key, null);
    this.publish(sessionId);
    this.schedule();
    return true;
  }

  private async findReset(sessionId: string): Promise<void> {
    const stop = this.stops.get(sessionId);
    if (!stop || stop.phase) return;
    let usage: UsageWindows | null = null;
    try { usage = await this.deps.usage(stop.engine); } catch (e) { reportFailure({ where: 'LimitResume', what: 'read the plan usage', cause: e }); }
    if (this.stops.get(sessionId) !== stop || stop.phase) return; // the chat moved on while reading
    const resetsAt = resetTimeFrom(usage, stop.words, this.now());
    stop.resetsAt = resetsAt ?? 0;
    if (this.leftToClaude(sessionId, stop) || resetsAt === null) return;
    const auto = stop.engine !== 'claude' && !stop.cancelled && !!this.deps.mayArm?.(sessionId);
    stop.auto = auto;
    this.set(sessionId, stop, auto ? 'waiting' : 'offer');
  }

  /** A wait saved by an earlier run, once its chat is open again. */
  private restore(): void {
    if (!this.saved.size) return;
    for (const { sessionId, key } of this.deps.liveChats()) {
      const resetsAt = this.saved.get(key);
      const engine = this.deps.engine(sessionId);
      if (resetsAt === undefined || !engine || this.stops.has(sessionId)) continue;
      const stop: Stop = { key, engine, resetsAt, since: this.now(), uuid: '', words: '', giveUpAt: 0 };
      this.stops.set(sessionId, stop);
      // Closing the app cancelled the wait: before the reset it is offered again, after it only a button.
      this.set(sessionId, stop, this.now() < resetsAt ? 'offer' : 'missed');
    }
  }

  private set(sessionId: string, stop: Stop, phase: LimitResumeView['phase']): void {
    stop.phase = phase;
    this.remember(stop.key, phase === 'offer' ? null : stop.resetsAt);
    this.publish(sessionId);
    this.deps.noted?.(sessionId, { phase, resetsAt: stop.resetsAt });
    this.schedule();
  }

  private drop(sessionId: string): void {
    const stop = this.stops.get(sessionId);
    if (!stop) return;
    this.stops.delete(sessionId);
    this.remember(stop.key, null);
    this.publish(sessionId);
    this.deps.noted?.(sessionId, null);
    this.schedule();
  }

  private remember(key: string | null, resetsAt: number | null): void {
    if (!key || this.saved.get(key) === (resetsAt ?? undefined)) return;
    if (resetsAt === null) this.saved.delete(key); else this.saved.set(key, resetsAt);
    void this.deps.store.save(Object.fromEntries(this.saved))
      .catch((e) => { reportFailure({ where: 'LimitResume', what: 'save the wait', cause: e }); });
  }

  private publish(sessionId: string): void {
    const stop = this.stops.get(sessionId);
    // While Claude Code's own menu is up it is the offer; two would compete.
    const hidden = stop?.phase === 'offer' && stop.engine === 'claude' && this.deps.cardOpen(sessionId);
    const view = stop?.phase && !hidden ? { phase: stop.phase, resetsAt: stop.resetsAt } : null;
    const key = view ? `${view.phase}:${view.resetsAt}` : '';
    if (key === (this.shown.get(sessionId) ?? '')) return;
    this.shown.set(sessionId, key);
    this.deps.publish(sessionId, view);
  }

  private schedule(): void {
    const needed = !this.quitting && (this.stops.size > 0 || this.saved.size > 0);
    if (needed && !this.timer) {
      // WHY a short repeating tick against the wall clock, not one long timeout: a timeout does not count the time a
      // computer is asleep, so it would fire hours late.
      this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
      this.timer.unref?.();
    } else if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** The one small file of waits that outlive a restart: `{ "<engine>:<conversation id>": resetsAt }`. */
export function limitResumeFile(filePath: string): LimitResumeDeps['store'] {
  let writing: Promise<void> = Promise.resolve();
  return {
    async load() {
      try {
        const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {};
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') reportFailure({ where: 'LimitResume', what: 'read the saved waits', cause: e });
        return {};
      }
    },
    save(chats) {
      // In order, so an older list can never land on top of a newer one.
      writing = writing.catch(() => { /* benign: that save's own caller reported it */ }).then(() => atomicWrite(filePath, JSON.stringify({ v: 1, chats })));
      return writing;
    },
  };
}
