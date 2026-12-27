// The ONE place that decides whether a finished reply waits for the person ("Response ready") and chimes.
// Screens only report where they are; the answer goes out in the session summary. Seen on one screen is seen
// on all. Electron-free, with injected clock and timers.
import { SOUND_BURST_WINDOW_MS } from '../shared/sound-burst-window';
import { NEEDS_ANSWER_LABEL } from '../shared/notify-user';

/** No input for this long and nobody counts as reading. */
export const IDLE_AFTER_MS = 180_000;
/** After background work ends: how long the assistant gets to pick up again before the conversation turns blue. */
export const READY_GRACE_MS = 2_000;
/** Unseen replies remembered at most; the oldest go first. Only UNSEEN ones are stored, so the file stays tiny. */
const UNSEEN_MAX = 500;
/** A desktop window (its webContents id) or a phone (its negative audience id). Both only as long as the screen exists. */
export type ScreenDoor = 'desktop' | 'remote';

/** A finished reply (blue), the assistant's own notification (blue) or a failure (amber); only the newest. */
export interface Unseen { at: number; kind: 'reply' | 'note' | 'failure'; label?: string }
/** On disk a plain reply is just its time, the form older versions read; they skip the other two. */
export type SavedUnseen = Record<string, number | Unseen>;

function readUnseen(v: unknown): Unseen | null {
  if (typeof v === 'number') return Number.isFinite(v) ? { at: v, kind: 'reply' } : null;
  const o = v as Partial<Unseen> | null;
  if (!o || typeof o !== 'object' || typeof o.at !== 'number' || !Number.isFinite(o.at)) return null;
  if (o.kind === 'failure') return { at: o.at, kind: 'failure' };
  return o.kind === 'note' && typeof o.label === 'string' ? { at: o.at, kind: 'note', label: o.label } : null;
}

/** What the session record says about one conversation, worked out by session-record.ts (`replyFacts`). */
export interface ReplyFacts {
  /** A turn is running. */
  working: boolean;
  /** Helpers, or commands started in this reply, still run. */
  held: boolean;
  /** Not finished for another reason: Claude Code's list of running work is still coming, or it was just woken by a finished task. */
  settling: boolean;
  /** When `held` / `settling` would end by the clock alone (no event will say so). */
  recheckAt?: number;
  /** The reply ended normally: there is something to read, nothing is wrong and nobody is being asked. */
  readable: boolean;
  /** The assistant asked for an answer it cannot go on without, and that is not red yet. */
  asking?: boolean;
  /** The reply ended in an error the person may not have seen. */
  failed?: boolean;
  /** The assistant notified after its last piece of work, so its words already announce this ending. */
  announced?: boolean;
}

export interface ReplyAttentionDeps {
  /** The saved record is keyed by CONVERSATION, so a chat reopened tomorrow under a new session id is still unseen. */
  conversationOf(sessionId: string): string;
  /** Work the session's summary out again and announce it if it changed. */
  reevaluate(sessionId: string): void;
  sessionIds(): string[];
  /** Is this screen still there and actually showing (window not closed, hidden or minimised; phone connected)? */
  screenShowing(door: ScreenDoor, id: number): boolean;
  /** The conversation open in the floating buddy, or null while it is shut or tucked away. */
  buddySession(): string | null;
  /** Play the "response ready" chime: one computer window, and every phone. */
  chime(): void;
  /** A reply or the assistant's own notification landed, looked at or not: computer alerts decide for themselves. */
  ended?(sessionId: string, kind: 'reply' | 'note' | 'question'): void;
  /** A computer window, or the buddy, now shows another chat. */
  moved?(): void;
  /** This chat now waits unread (again): told to the person's other devices. */
  marked?(sessionId: string, unseen: Unseen): void;
  /** The person looks at this chat or has answered it. */
  seen?(sessionId: string): void;
  /** Reads the saved record, by conversation id. */
  load(): Promise<SavedUnseen>;
  /** Something changed: save soon. */
  save(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface SessionState {
  /** Not finished yet (working, held, settling, or inside the grace). */
  busy: boolean;
  /** What it was last waiting on was background work, so finishing gets the grace. */
  held: boolean;
  graceUntil?: number;
  timer?: unknown;
  timerAt?: number;
}

interface Screen { door: ScreenDoor; id: number; sessionId: string | null; front: boolean; inputAt: number }

export class ReplyAttention {
  private readonly now: () => number;
  private readonly unseen = new Map<string, Unseen>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly screens = new Map<string, Screen>();
  /** One clock for all windows: typing in one means a conversation on your second screen is watched too. */
  private computerInputAt = -Infinity;
  private lastChimeAt = -Infinity;
  /** The phone app's own word on whether it is on screen (its web page can say "visible" in the background). undefined = never said. */
  private appForeground: boolean | undefined;
  private loaded = false;
  /** Conversations marked seen before the saved record arrived: the file must not bring them back. */
  private seenBeforeLoad = new Set<string>();

  constructor(private readonly deps: ReplyAttentionDeps) { this.now = deps.now ?? Date.now; }

  /** Read the saved record. Until it lands nothing extra shows blue; replies that finish meanwhile are kept and merged. */
  async start(): Promise<void> {
    let saved: SavedUnseen = {};
    try { saved = await this.deps.load(); } catch { /* benign: a missing or damaged file means everything was seen */ }
    if (this.loaded) return;
    this.loaded = true;
    const mine = [...this.unseen];
    this.unseen.clear();
    for (const [id, v] of Object.entries(saved ?? {})) {
      const u = this.seenBeforeLoad.has(id) ? null : readUnseen(v);
      if (u) this.unseen.set(id, u);
    }
    for (const [id, u] of mine) this.unseen.set(id, u);
    this.trim();
    const changed = mine.length > 0 || this.seenBeforeLoad.size > 0;
    this.seenBeforeLoad.clear();
    if (changed) this.deps.save();
    this.markWatched();
    for (const id of this.deps.sessionIds()) this.deps.reevaluate(id);
  }

  /** What to write to disk. null = the saved file has not been read yet, so writing now would lose what is in it. */
  snapshot(): { v: 1; unseen: SavedUnseen } | null {
    return this.loaded ? { v: 1, unseen: Object.fromEntries([...this.unseen].map(([id, u]) => [id, u.kind === 'reply' ? u.at : u])) } : null;
  }

  unseenOf(sessionId: string): Unseen | null { return this.unseen.size > 0 ? this.unseen.get(this.deps.conversationOf(sessionId)) ?? null : null; }

  /** The assistant notified. Nothing for somebody already looking; a newer one replaces an older one, and says so with its own chime. */
  notified(sessionId: string, label: string, silent = false): void { this.mark(sessionId, { at: this.now(), kind: 'note', label }, silent); }
  /** The person answered: the saved "Needs your answer" is over, seen or not. */
  answered(sessionId: string): void {
    this.deps.seen?.(sessionId);
    if (this.unseenOf(sessionId)?.label !== NEEDS_ANSWER_LABEL) return;
    this.unseen.delete(this.deps.conversationOf(sessionId));
    this.deps.save();
  }
  /** The turn is over but the conversation is not finished: the light stays green. */
  isHolding(sessionId: string): boolean { return this.sessions.get(sessionId)?.busy === true; }

  /**
   * The record calls this on every event BEFORE it works out the summary, so a light goes green → blue in one step with no grey
   * between. It must stay cheap: a streamed reply is thousands of calls with `working` true and nothing to do.
   */
  settle(sessionId: string, facts: ReplyFacts): void {
    let st = this.sessions.get(sessionId);
    if (facts.working || facts.held || facts.settling) {
      if (!st) this.sessions.set(sessionId, st = { busy: false, held: false });
      st.busy = true;
      st.held = facts.held && !facts.working;
      st.graceUntil = undefined;
      this.arm(sessionId, st, facts.working ? undefined : facts.recheckAt);
      return;
    }
    if (!st?.busy) {
      // A conversation merely appearing is not a reply; a failure while idle is still news.
      if (facts.failed) this.mark(sessionId, { at: this.now(), kind: 'failure' });
      return;
    }
    // Questions wait the grace too, or the red alert would flicker when the assistant resumes.
    if (st.held && (facts.readable || facts.asking)) {
      st.graceUntil ??= this.now() + READY_GRACE_MS;
      if (this.now() < st.graceUntil) { this.arm(sessionId, st, st.graceUntil); return; }
    }
    this.arm(sessionId, st, undefined);
    this.sessions.delete(sessionId);
    if (facts.readable) {
      const waiting = this.unseenOf(sessionId);
      // No second chime for an unread reply, or a note that announced this ending. An earlier note gives way.
      if (waiting?.kind === 'reply' || (waiting?.kind === 'note' && facts.announced)) { this.deps.marked?.(sessionId, { at: this.now(), kind: 'reply' }); return; }
      this.mark(sessionId, { at: this.now(), kind: 'reply' });
    } else if (facts.failed) this.mark(sessionId, { at: this.now(), kind: 'failure' });
  }

  /** The session closed. Its unseen reply stays in the record: it is still unread when the chat is reopened. */
  forget(sessionId: string): void {
    const st = this.sessions.get(sessionId);
    if (st) this.arm(sessionId, st, undefined);
    this.sessions.delete(sessionId);
  }

  /** A screen says what it shows, whether it is in front, and whether the person just used it. */
  report(door: ScreenDoor, id: number, said: { sessionId: string | null; front: boolean; input: boolean }): void {
    const key = `${door}:${id}`;
    const now = this.now();
    const prev = this.screens.get(key);
    this.screens.set(key, { door, id, sessionId: said.sessionId, front: said.front, inputAt: said.input ? now : prev?.inputAt ?? -Infinity });
    if (said.input && door === 'desktop') this.computerInputAt = now;
    this.markWatched();
    if (said.front && said.sessionId && this.watchedNow().has(said.sessionId)) this.deps.seen?.(said.sessionId);
    if (door === 'desktop' && prev?.sessionId !== said.sessionId) this.deps.moved?.();
  }

  /** Somebody used one of this computer's windows, seen by main rather than reported by the page. */
  noteComputerInput(): void { this.computerInputAt = this.now(); this.markWatched(); }

  /** Somebody here is looking at this conversation now. */
  watches(conversation: string): boolean { return [...this.watchedNow()].some((id) => this.deps.conversationOf(id) === conversation); }

  /** Read on another device: it no longer waits here either. */
  readElsewhere(conversation: string): void {
    if (!this.unseen.delete(conversation)) return;
    this.deps.save();
    for (const id of this.deps.sessionIds()) if (this.deps.conversationOf(id) === conversation) this.deps.reevaluate(id);
  }

  /** The computer windows that say they show this chat. */
  screensShowing(sessionId: string): number[] {
    return [...this.screens.values()].filter((s) => s.door === 'desktop' && s.sessionId === sessionId).map((s) => s.id);
  }

  /** The buddy opened, closed or changed conversation. */
  buddyChanged(): void { this.markWatched(); this.deps.moved?.(); }
  /** The phone app went on or off screen. */
  setAppForeground(on: boolean): void { this.appForeground = on; this.markWatched(); }

  stop(): void {
    for (const [id, st] of this.sessions) this.arm(id, st, undefined);
    this.sessions.clear();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private mark(sessionId: string, unseen: Unseen, silent = false): void {
    // WHY before the watched test: "watched" means visible and recently used, but an alert goes out whenever
    // YouCoded is not the app in front. Silent marks are a red card's saved copy, which alerts by itself.
    if (!silent && unseen.kind !== 'failure') {
      const kind = unseen.kind === 'reply' ? 'reply' : unseen.label === NEEDS_ANSWER_LABEL ? 'question' : 'note';
      try { this.deps.ended?.(sessionId, kind); } catch { /* benign: an alert must never cost anybody the light */ }
    }
    if (this.watchedNow().has(sessionId)) return; // you were looking as it landed: no light, no sound
    const conversation = this.deps.conversationOf(sessionId);
    this.unseen.delete(conversation); // so the newest is last, and the trim drops the oldest
    this.unseen.set(conversation, unseen);
    this.trim();
    this.deps.save();
    this.deps.marked?.(sessionId, unseen);
    if (silent || unseen.kind === 'failure') return; // amber is silent
    const now = this.now();
    if (now - this.lastChimeAt < SOUND_BURST_WINDOW_MS) return;
    this.lastChimeAt = now;
    try { this.deps.chime(); } catch { /* benign: a sound must never cost anybody the light */ }
  }

  /** Every conversation somebody is looking at this moment. */
  private watchedNow(): Set<string> {
    const out = new Set<string>();
    const now = this.now();
    const atComputer = now - this.computerInputAt < IDLE_AFTER_MS;
    for (const [key, s] of this.screens) {
      if (!s.front || !s.sessionId) continue;
      if (s.door === 'desktop' ? !atComputer : (now - s.inputAt >= IDLE_AFTER_MS || this.appForeground === false)) continue;
      if (!this.deps.screenShowing(s.door, s.id)) { if (s.door === 'remote') this.screens.delete(key); continue; }
      out.add(s.sessionId);
    }
    if (atComputer) { const b = this.deps.buddySession(); if (b) out.add(b); }
    return out;
  }

  private markWatched(): void {
    if (this.loaded && this.unseen.size === 0) return; // the common case: every report while nothing waits
    for (const sessionId of this.watchedNow()) {
      const conversation = this.deps.conversationOf(sessionId);
      if (!this.loaded) this.seenBeforeLoad.add(conversation);
      if (!this.unseen.delete(conversation)) continue;
      this.deps.save();
      this.deps.reevaluate(sessionId);
    }
  }

  private trim(): void {
    while (this.unseen.size > UNSEEN_MAX) this.unseen.delete(this.unseen.keys().next().value as string);
  }

  /** One timer per session, re-armed only when its moment moves (settle runs on every event). */
  private arm(sessionId: string, st: SessionState, at: number | undefined): void {
    if (st.timerAt === at) return;
    if (st.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(st.timer);
    st.timer = undefined;
    st.timerAt = at;
    if (at === undefined) return;
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    st.timer = set(() => { st.timer = undefined; st.timerAt = undefined; this.deps.reevaluate(sessionId); }, Math.max(0, at - this.now()));
  }
}
