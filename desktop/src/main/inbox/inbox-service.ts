// Keeps the Inbox list: watches the session records, remembers open asks, and tells every screen when it changes.
//
// A stored ask is in one of two states. Live: its chat's record holds it. Saved: its chat is gone (a restart, a
// closed window) and it is remembered here. It is forgotten only when something shows it was dealt with.
// Electron-free and injected, so tests drive it.
import type { InboxClosedAs, InboxProvider, InboxSnapshot } from '../../shared/inbox-types';
import type { SessionRecords } from '../session-record';
import { mediaAskWaits } from '../../shared/media-types';
import { buildInbox, askKind, askTitle, payloadOf, type ListAsk, type ListSaved, type ListSession, type ListWait } from './inbox-list';
import { withoutSecrets, type InboxStore, type SavedAsk } from './inbox-store';
import { StopBook, stopView, type LimitNote, type StopChat } from './stops';
import { CarryOn } from './carry-on';
import type { InboxStop, InboxStopAction } from '../../shared/inbox-types';

const DEBOUNCE_MS = 100;
/** This long without input on any screen brings the catch-up card. */
const AWAY_MS = 3 * 86_400_000;
const CLOSED_KEPT_MS = 10 * 60_000;
/** A cut-off mark nobody came back to. */
const CUT_OFF_KEPT_MS = 30 * 86_400_000;
/** Claude Code's footer while it waits for a limit to reset by itself (2.1.358), and what it says once cancelled. */
const CC_CARRIES_ON = /(Continuing automatically at [^\n]*?|Continuing shortly)\s*·\s*esc to cancel/i;
const CC_CANCELLED = /Automatic continue cancelled/i;
/** How long a sent answer gets to show up in the chat. */
const CONFIRM_MS = 8_000;
/** Before this, pressing again only waits: the first copy may still be on its way. */
const RESEND_AFTER_MS = 60_000;
const PRESSES_MAX = 100;
/** setTimeout fires at once above this. */
const TIMER_MAX_MS = 2_147_483_647;

export interface InboxSession {
  id: string;
  /** null until known (a Claude Code chat before its first hook). */
  conversationId: string | null;
  name: string;
  cwd: string;
  provider: InboxProvider;
  binding?: { providerId: string; modelId: string };
}

type InboxRecords = Pick<SessionRecords,
  'summary' | 'facts' | 'askEntries' | 'passwordAsksOf' | 'runningToolOf' | 'openPrompts' | 'browserAskOf' | 'mediaAskOf'
  | 'addSummaryListener' | 'addNoteListener'>;

export interface InboxServiceDeps {
  records: InboxRecords;
  /** The open chats, plain terminals left out. */
  sessions(): InboxSession[];
  store: InboxStore;
  push(snapshot: InboxSnapshot): void;
  /** Reopen a saved conversation; answers its session id, or null when it could not be opened. */
  reopen(saved: SavedAsk): Promise<string | null>;
  /** Send a message into an open chat; false = it was not sent. */
  send(sessionId: string, provider: InboxProvider, text: string): Promise<boolean>;
  now?(): number;
  confirmMs?: number;
  /** Stopped chats. */
  stopped: {
    online(): Promise<boolean>;
    carryOn(sessionId: string, provider: InboxProvider): Promise<boolean>;
    interrupt(sessionId: string, provider: InboxProvider): void;
    /** The plan-limit timer's own buttons (limit-resume.ts). */
    limit(sessionId: string, action: 'arm' | 'cancel' | 'continue'): Promise<boolean>;
    limitTyped(sessionId: string): void;
    /** Claude Code's visible screen. */
    screen(sessionId: string): string | null;
    escape(sessionId: string): boolean;
    replyFinished(conversationId: string, cwd: string): Promise<boolean | null>;
  };
}

type SavedDecision = { decision?: { behavior?: string; updatedInput?: { answers?: Record<string, unknown> } } } | null;
interface SentAnswer { sessionId: string; text: string; at: number; arrived: Promise<void>; arrive(): void; done: boolean }

/** One line: the terminal would read a newline as Enter. */
const oneLine = (s: unknown): string => String(s ?? '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();

/** The message that carries a late answer into a reopened chat. */
function answerMessage(answers: Record<string, unknown>): string | null {
  const parts = Object.entries(answers).map(([q, a]) => [oneLine(q), oneLine(a)]).filter(([q, a]) => q && a);
  if (!parts.length) return null;
  return `Answering ${parts.length > 1 ? 'questions' : 'a question'} you asked before the app restarted. `
    + parts.map(([q, a]) => `"${q}" My answer: ${a}`).join(' ');
}

export class InboxService {
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wake: ReturnType<typeof setTimeout> | null = null;
  private offs: Array<() => void> = [];
  private stopped = false;
  private started = false;
  private lastPushed = '';
  /** Item id → first sighting. */
  private readonly seen = new Map<string, number>();
  /** Stored ask id → the chat holding it now. Not saved: after a restart nothing is live. */
  private readonly liveIn = new Map<string, string>();
  private readonly closed = new Map<string, { as: InboxClosedAs; at: number }>();
  private readonly pressed = new Set<string>();
  /** Saved ask id → the answer being delivered. */
  private readonly answering = new Map<string, { answer: string; done: Promise<boolean> }>();
  /** Saved ask id → a message handed to a chat that has not shown it yet. */
  private readonly sent = new Map<string, SentAnswer>();
  /** Stopped item id → the button last taken. */
  private readonly presses = new Map<string, { action: InboxStopAction; done: Promise<boolean> }>();
  readonly stops: StopBook;
  readonly carry: CarryOn;
  /** Conversation → the chat it was last seen working in. */
  private readonly workingIn = new Map<string, string>();
  /** Conversations already looked at for a cut-off in this run. */
  private readonly cutChecked = new Set<string>();

  constructor(private readonly deps: InboxServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.stops = new StopBook({
      now: this.now,
      online: () => deps.stopped.online(),
      changed: () => { this.carry?.watch(); this.schedule(); },
      fresh: (id) => this.carry.fresh(id),
      cleared: (r) => {
        const conversation = r.reason === 'cut-off' ? this.chat(r.sessionId)?.conversationId : null;
        if (conversation && deps.store.data.cutOff?.[conversation] !== undefined) { delete deps.store.data.cutOff[conversation]; deps.store.save(); }
      },
    });
    const tries = () => (deps.store.data.tries ??= {});
    this.carry = new CarryOn({
      book: this.stops,
      chat: (id) => this.chat(id),
      tries: {
        get: (key) => tries()[key] ?? 0,
        set: (key, n) => {
          if ((tries()[key] ?? 0) === n) return;
          if (n) tries()[key] = n; else delete tries()[key];
          deps.store.save();
        },
      },
      now: this.now,
      online: () => deps.stopped.online(),
      asking: (id) => this.asking(id),
      working: (id) => deps.records.facts(id)?.working === true,
      send: (id, provider) => deps.stopped.carryOn(id, provider),
    });
  }

  private chat(sessionId: string): StopChat | null {
    return this.deps.sessions().find((s) => s.id === sessionId) ?? null;
  }

  private asking(sessionId: string): boolean {
    return this.deps.records.askEntries(sessionId).length > 0 || this.waitsOf(sessionId).length > 0;
  }

  async start(): Promise<void> {
    await this.deps.store.load();
    if (this.stopped) return;
    const data = this.deps.store.data;
    for (const a of Object.values(data.asks)) this.seen.set(a.id, a.since);
    // Whatever was still working when the last run ended did not finish.
    const cutOff = { ...data.cutOff, ...data.working };
    for (const [id, at] of Object.entries(cutOff)) if (this.now() - at > CUT_OFF_KEPT_MS) delete cutOff[id];
    data.cutOff = cutOff;
    data.working = {};
    // Before any input, so the card is already there when the person looks. `lastHereAt` stays until they do.
    if (data.lastHereAt !== undefined && this.now() - data.lastHereAt >= AWAY_MS) data.away = { since: data.lastHereAt };
    this.deps.store.save();
    this.started = true;
    this.offs = [
      this.deps.records.addSummaryListener(() => this.schedule()),
      this.deps.records.addNoteListener((id, type, payload) => this.noted(id, type, payload)),
    ];
    this.schedule();
  }

  /** Quitting: chats closing from here on must not erase what is saved. */
  async stop(): Promise<void> {
    if (!this.stopped && this.started) {
      this.collect();
      const { working } = this.deps.store.data;
      for (const id of Object.keys(working ?? {})) working![id] = this.now();
      this.deps.store.save();
    }
    this.stopped = true;
    this.carry.stop();
    for (const off of this.offs) off();
    this.offs = [];
    if (this.timer) clearTimeout(this.timer);
    if (this.wake) clearTimeout(this.wake);
    this.timer = this.wake = null;
    await this.deps.store.flush();
  }

  /** Something the list shows changed where no record can say so (a rename). */
  schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.refresh(); }, DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private noted(sessionId: string, type: string, payload: unknown): void {
    const ev = payload as { type?: string; kind?: string; data?: { text?: unknown } } | null;
    if (type === 'transcript:event' && ev?.type === 'user-message') this.heard(sessionId, ev.data?.text);
    if (type === 'hook:event') {
      const id = payloadOf(payload)._requestId;
      if (typeof id === 'string') {
        // An app timeout tells the expiry BEFORE the resolution; a cancel the other way round. Expiry wins either way.
        if (ev?.type === 'PermissionExpired' && !this.pressed.has(id)) this.close(id, 'closed');
        else if (ev?.type === 'PermissionResolved' && this.closed.get(id)?.as !== 'closed') this.close(id, 'answered');
      }
      this.schedule();
    } else if (type === 'session:live') {
      const live = payload as { sessionId?: string; kind?: string; state?: string };
      if (live.kind === 'attention' && live.sessionId && live.state) this.stops.noteAttention(live.sessionId, live.state);
      this.schedule();
    }
    // Streamed words change nothing here; turns starting and ending arrive as summary changes.
    else if (type === 'transcript:event') {
      this.stops.noteTranscript(payload as never);
      if (['tool-use', 'tool-result', 'user-message'].includes(ev?.type ?? '')) this.schedule();
    }
  }

  // ── Stopped chats ────────────────────────────────────────────────────────

  /** The chat's program ended by itself. */
  crashed(chat: StopChat): void {
    if (this.stopped || !this.started) return;
    delete this.deps.store.data.working?.[chat.conversationId ?? ''];
    this.stops.crashed(chat);
  }

  /** The built-in assistant found, on reopening, that the last reply never ended. */
  cutOff(sessionId: string, midChange: boolean): void {
    if (!this.stopped && this.started) this.stops.cutOff(sessionId, { midChange });
  }

  /** The person typed, sent or pressed Stop in a chat. */
  typed(sessionId: string): void {
    const r = this.stops.get(sessionId);
    if (r && r.reason !== 'stuck' && !this.stops.isCancelled(sessionId)) this.stops.cancel(sessionId);
  }

  interrupted(sessionId: string): void {
    this.deps.stopped.limitTyped(sessionId);
    this.stops.clear(sessionId);
  }

  limitNoted(sessionId: string, note: LimitNote | null): void { this.stops.limit(sessionId, note); }

  private stopList(): InboxStop[] {
    const out: InboxStop[] = [];
    for (const r of this.stops.all()) {
      const chat = this.chat(r.sessionId) ?? r.chat;
      if (!chat) continue;
      if (r.limit?.phase === 'theirs') {
        const screen = this.deps.stopped.screen(r.sessionId) ?? '';
        if (CC_CANCELLED.test(screen) && !CC_CARRIES_ON.test(screen)) { delete r.limit.resetsAt; r.limit.phase = 'past'; this.stops.cancel(r.sessionId); }
      }
      out.push(stopView(r, chat, this.now(), { tries: this.carry.triesOf(r.sessionId), asking: this.asking(r.sessionId) }));
    }
    return out;
  }

  /** The one button of a stopped card. False = nothing was done. A press the card no longer offers does nothing;
   *  a repeat of the one that was taken answers as the first did, so a second screen is not told it failed. */
  async stoppedAction(itemId: string, action: InboxStopAction): Promise<boolean> {
    const view = this.stopList().find((s) => s.id === itemId);
    if (!view || view.action !== action || this.stopped) {
      const taken = this.presses.get(itemId);
      return taken?.action === action ? taken.done : false;
    }
    const done = this.act(view, action);
    const press = { action, done };
    this.presses.set(itemId, press);
    if (this.presses.size > PRESSES_MAX) this.presses.delete(this.presses.keys().next().value!);
    const forget = () => { if (this.presses.get(itemId) === press) this.presses.delete(itemId); };
    void done.then((ok) => { if (!ok) forget(); }, forget);
    return done;
  }

  private async act(view: InboxStop, action: InboxStopAction): Promise<boolean> {
    const { sessionId } = view;
    const record = this.stops.get(sessionId)!;
    const { stopped } = this.deps;
    switch (action) {
      case 'stop':
        stopped.interrupt(sessionId, view.provider);
        this.stops.clear(sessionId);
        return true;
      case 'cancel':
        if (view.carry?.by === 'claude') {
          // Esc only while its own footer offers it: anywhere else the key means something different.
          if (!CC_CARRIES_ON.test(stopped.screen(sessionId) ?? '') || !stopped.escape(sessionId)) return false;
          record.limit = { phase: 'past' };
          this.stops.cancel(sessionId);
          return true;
        }
        return record.reason === 'limit' ? stopped.limit(sessionId, 'cancel') : this.carry.cancel(sessionId);
      case 'arm':
        return stopped.limit(sessionId, 'arm');
      case 'retry':
      case 'continue':
        // A limit the timer still holds is sent by the timer, so its wait ends with the send. The card is taken first,
        // or a second press would send again before the chat has shown anything.
        if (record.limit?.phase === 'missed') {
          this.stops.take(sessionId);
          this.carry.fresh(sessionId);
          const sent = await stopped.limit(sessionId, 'continue');
          if (!sent && !this.stops.get(sessionId)) this.stops.put(record);
          return sent;
        }
        // Lets the limit timer go, through its typing route, which is not the person cancelling.
        {
          const cancelled = this.stops.isCancelled(sessionId);
          const { held } = record;
          stopped.limitTyped(sessionId);
          if (!cancelled) { this.stops.uncancel(sessionId); record.held = held; }
        }
        return this.carry.continueNow(sessionId);
      default:
        return false;
    }
  }

  /** Claude Code chats: keep the marks a restart turns into cut-off cards, and look at the ones left from last time.
   *  A chat that goes away mid-reply without the person closing it keeps its mark: that is how a window closes. */
  private noteCutOffs(sessions: ListSession[]): boolean {
    const data = this.deps.store.data;
    const before = Object.keys(data.working ?? {}).sort().join();
    const working: Record<string, number> = {};
    for (const s of sessions) {
      if (s.provider !== 'claude' || !s.conversationId) continue;
      if (this.deps.records.facts(s.id)?.working) {
        working[s.conversationId] = data.working?.[s.conversationId] ?? this.now();
        this.workingIn.set(s.conversationId, s.id);
        continue;
      }
      const at = data.cutOff?.[s.conversationId];
      if (at === undefined || this.cutChecked.has(s.conversationId)) continue;
      this.cutChecked.add(s.conversationId);
      void this.lookAtCutOff(s.id, s.conversationId, s.cwd, at);
    }
    const open = new Set(this.deps.sessions().map((s) => s.id));
    for (const [conversation, at] of Object.entries(data.working ?? {})) {
      const holder = this.workingIn.get(conversation);
      // Still open under another conversation id (/clear): not a chat that went away.
      if (conversation in working || !holder || open.has(holder)) continue;
      (data.cutOff ??= {})[conversation] = at;
      this.cutChecked.delete(conversation);
    }
    for (const conversation of this.workingIn.keys()) if (!(conversation in working)) this.workingIn.delete(conversation);
    data.working = working;
    return before !== Object.keys(working).sort().join();
  }

  private async lookAtCutOff(sessionId: string, conversationId: string, cwd: string, at: number): Promise<void> {
    const { store, stopped, records } = this.deps;
    const finished = await stopped.replyFinished(conversationId, cwd);
    // A question kept from before has its own card.
    const asked = Object.values(store.data.asks).some((a) => a.conversationId === conversationId);
    if (finished === false && !asked && !this.stopped && !records.facts(sessionId)?.working && !this.stops.get(sessionId)) {
      this.stops.cutOff(sessionId, { at, appClosed: true });
    } else if (store.data.cutOff) {
      delete store.data.cutOff[conversationId];
      store.save();
    }
  }


  private close(id: string, as: InboxClosedAs): void { this.closed.set(id, { as, at: this.now() }); }

  /** A permission:respond that was accepted. */
  noteAnswered(requestId: string): void {
    this.pressed.add(requestId);
    this.close(requestId, 'answered');
    this.schedule();
  }

  /** The person closed this chat: what it asked goes with it. */
  chatClosed(sessionId: string, conversationId: string | null): void {
    this.stops.closed(sessionId);
    const { asks, working, cutOff } = this.deps.store.data;
    if (conversationId !== null) { delete working?.[conversationId]; delete cutOff?.[conversationId]; }
    for (const a of Object.values(asks)) {
      if (this.liveIn.get(a.id) === sessionId || (conversationId !== null && a.conversationId === conversationId)) this.forget(a.id);
    }
    this.deps.store.save();
    this.schedule();
  }

  private forget(id: string): void {
    delete this.deps.store.data.asks[id];
    delete this.deps.store.data.snoozes[id];
    this.liveIn.delete(id);
    this.seen.delete(id);
    this.sent.delete(id);
  }

  /** Gather the facts and bring the saved asks up to date. */
  private collect(): ListSession[] {
    const { records, store } = this.deps;
    const sessions: ListSession[] = [];
    const live = new Set<string>();
    let dirty = false;
    for (const s of this.deps.sessions()) {
      const summary = records.summary(s.id);
      if (!summary) continue;
      const asks: ListAsk[] = records.askEntries(s.id);
      for (const a of asks) {
        const payload = payloadOf(a.event);
        const id = String(payload._requestId ?? '');
        if (!id) continue;
        live.add(id);
        if (!s.conversationId) continue;
        if (!this.seen.has(id)) this.seen.set(id, this.now());
        this.liveIn.set(id, s.id);
        const stored = store.data.asks[id];
        if (stored && stored.name !== s.name) { stored.name = s.name; dirty = true; }
        if (!stored) {
          const kind = askKind(payload);
          store.data.asks[id] = withoutSecrets({
            id, conversationId: s.conversationId, name: s.name, cwd: s.cwd, provider: s.provider, binding: s.binding,
            kind, title: askTitle(a.event), since: this.seen.get(id)!,
            payload: kind === 'question' ? { tool_name: payload.tool_name, tool_input: payload.tool_input } : { tool_name: payload.tool_name },
          });
          dirty = true;
        }
      }
      sessions.push({ ...s, summary, asks, waits: this.waitsOf(s.id), runningTool: records.runningToolOf(s.id) });
    }

    if (this.noteCutOffs(sessions)) dirty = true;
    // A conversation opened again is no longer the chat that crashed.
    for (const r of this.stops.all()) {
      if (r.chat?.conversationId && sessions.some((s) => s.conversationId === r.chat!.conversationId && s.id !== r.sessionId)) this.stops.clear(r.sessionId);
    }

    for (const a of Object.values(store.data.asks)) {
      if (live.has(a.id)) continue;
      const holder = this.liveIn.get(a.id);
      let dealtWith = false;
      if (holder !== undefined) {
        // Its chat is still here without it: answered, declined or called off.
        if (records.summary(holder)) dealtWith = true;
        else this.liveIn.delete(a.id);
      } else {
        dealtWith = sessions.some((s) => s.conversationId === a.conversationId && (
          // A record starts with none, so this is something typed since the chat was reopened.
          !!records.facts(s.id)?.humanUserUuid
          || s.asks.some((x) => askKind(payloadOf(x.event)) === a.kind && askTitle(x.event) === a.title)));
      }
      if (dealtWith) { this.forget(a.id); dirty = true; }
    }
    if (dirty) store.save();
    return sessions;
  }

  private waitsOf(sessionId: string): ListWait[] {
    const { records } = this.deps;
    const waits: ListWait[] = records.openPrompts(sessionId).map((p) => ({ id: `prompt:${sessionId}:${p.promptId}`, text: p.title, at: p.at }));
    for (const id of records.passwordAsksOf(sessionId)) waits.push({ id: `password:${id}`, text: 'Waiting for your password' });
    const browser = records.browserAskOf(sessionId);
    if (browser) waits.push({ id: `browser:${browser.id}`, text: browser.message });
    const media = records.mediaAskOf(sessionId);
    if (media && mediaAskWaits(media)) waits.push({ id: `media:${media.id}`, text: 'Waiting for your OK to make media' });
    return waits;
  }

  snapshot(fullItemId?: string): InboxSnapshot {
    const sessions = this.started && !this.stopped ? this.collect() : [];
    const now = this.now();
    for (const [id, c] of this.closed) if (now - c.at > CLOSED_KEPT_MS) { this.closed.delete(id); this.pressed.delete(id); }
    const { asks, snoozes, backgrounds } = this.deps.store.data;
    const live = new Set(sessions.flatMap((s) => s.asks.map((a) => String(payloadOf(a.event)._requestId))));
    const saved: ListSaved[] = Object.values(asks).filter((a) => !live.has(a.id)).map((a) => ({
      ...a, sessionId: sessions.find((s) => s.conversationId === a.conversationId)?.id ?? null,
    }));
    const stops = this.started && !this.stopped ? this.stopList() : [];
    const snapshot = buildInbox({ sessions, saved, stops, snoozes, backgrounds, seen: this.seen, closed: Object.fromEntries([...this.closed].map(([id, c]) => [id, c.as])), now, fullItemId });
    for (const item of snapshot.items) if (!this.seen.has(item.id)) this.seen.set(item.id, item.waitingSince);
    // Sightings of things that are gone are dropped, so the map cannot grow for the life of the app.
    const present = new Set(snapshot.items.map((i) => i.id));
    for (const id of this.seen.keys()) if (!present.has(id) && !asks[id]) this.seen.delete(id);
    const { away } = this.deps.store.data;
    return away ? { ...snapshot, away: { ...away } } : snapshot;
  }

  refresh(): void {
    if (this.stopped || !this.started) return;
    const snapshot = this.snapshot();
    this.wakeForSnooze();
    const text = JSON.stringify(snapshot);
    if (text === this.lastPushed) return;
    this.lastPushed = text;
    this.deps.push(snapshot);
  }

  /** No event says a snooze ran out. */
  private wakeForSnooze(): void {
    if (this.wake) clearTimeout(this.wake);
    this.wake = null;
    const now = this.now();
    const { snoozes } = this.deps.store.data;
    let next = Infinity;
    for (const [id, until] of Object.entries(snoozes)) {
      if (until <= now) { delete snoozes[id]; this.deps.store.save(); } else next = Math.min(next, until);
    }
    if (next === Infinity) return;
    this.wake = setTimeout(() => this.refresh(), Math.min(next - now, TIMER_MAX_MS));
    this.wake.unref?.();
  }

  snooze(itemId: string, until: number): boolean {
    if (!Number.isFinite(until) || until <= this.now() || !this.snapshot().items.some((i) => i.id === itemId)) return false;
    this.deps.store.data.snoozes[itemId] = until;
    this.deps.store.save();
    this.schedule();
    return true;
  }

  unsnooze(itemId: string): boolean {
    if (!this.deps.store.data.snoozes[itemId]) return false;
    delete this.deps.store.data.snoozes[itemId];
    this.deps.store.save();
    this.schedule();
    return true;
  }

  /** Input on any screen, the computer's or a phone's. */
  here(caughtUp = false): boolean {
    if (this.stopped || !this.started) return false;
    const data = this.deps.store.data;
    const now = this.now();
    if (caughtUp) delete data.away;
    else if (data.lastHereAt !== undefined && now - data.lastHereAt >= AWAY_MS) data.away = { since: data.lastHereAt, back: now };
    else if (data.away && !data.away.back) data.away.back = now;
    data.lastHereAt = now;
    this.deps.store.save();
    this.schedule();
    return true;
  }

  /** An answer for an ask no engine holds any more. null = not a saved ask, so the ordinary path takes it. */
  answerSaved(requestId: string, decision: unknown): Promise<boolean> | null {
    const d = (decision as SavedDecision)?.decision;
    const answer = d?.behavior === 'allow' ? answerMessage(d.updatedInput?.answers ?? {}) ?? '' : String(d?.behavior);
    const going = this.answering.get(requestId);
    // A different answer was thrown away: false, so that screen looks up what happened and says "Already answered".
    if (going) return going.answer === answer ? going.done : going.done.then(() => false);
    if (this.stopped || !this.started) return null;
    this.collect();
    const saved = this.deps.store.data.asks[requestId];
    if (!saved || this.liveIn.has(requestId)) return null;
    const work = this.deliver(saved, decision)
      .catch(() => false) // benign: the card says the answer did not go, and the question stays
      .finally(() => this.answering.delete(requestId));
    this.answering.set(requestId, { answer, done: work });
    return work;
  }

  private async deliver(saved: SavedAsk, decision: unknown): Promise<boolean> {
    if (saved.kind !== 'question') return false;
    const d = (decision as SavedDecision)?.decision;
    if (d?.behavior === 'allow') {
      const text = answerMessage(d.updatedInput?.answers ?? {});
      if (!text) return false;
      const open = this.deps.sessions().find((s) => s.conversationId === saved.conversationId);
      const sessionId = open?.id ?? await this.deps.reopen(saved);
      return sessionId ? this.sendAnswer(saved, sessionId, text) : false;
    }
    this.settle(saved.id);
    return true;
  }

  private settle(id: string): void {
    this.forget(id);
    this.deps.store.save();
    this.noteAnswered(id);
  }

  /** True only once the chat shows the message: a send queue can drop it, and a terminal can withhold its Enter. */
  private async sendAnswer(saved: SavedAsk, sessionId: string, text: string): Promise<boolean> {
    let going = this.sent.get(saved.id);
    if (going && (going.sessionId !== sessionId || this.now() - going.at >= RESEND_AFTER_MS)) going = undefined;
    if (!going) {
      // Listening before sending: the built-in assistant records the message during the send itself.
      let arrive!: () => void;
      const arrived = new Promise<void>((resolve) => { arrive = resolve; });
      going = { sessionId, text, at: this.now(), arrived, arrive, done: false };
      this.sent.set(saved.id, going);
      const taken = await this.deps.send(sessionId, saved.provider, text).catch(() => false); // benign: reads as not sent
      if (!taken && !going.done) { this.sent.delete(saved.id); return false; }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deps.confirmMs ?? CONFIRM_MS); });
    await Promise.race([going.arrived, late]);
    clearTimeout(timer);
    return going.done && going.text === text;
  }

  private heard(sessionId: string, message: unknown): void {
    const said = oneLine(message);
    for (const [id, s] of this.sent) {
      if (s.sessionId !== sessionId || !said.includes(s.text)) continue;
      s.done = true;
      this.settle(id);
      s.arrive();
    }
  }
}

let service: InboxService | null = null;
export function setInboxService(next: InboxService | null): void { service = next; }
export function getInboxService(): InboxService | null { return service; }
