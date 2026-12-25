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

const DEBOUNCE_MS = 100;
const CLOSED_KEPT_MS = 10 * 60_000;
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
}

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
  private readonly answering = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: InboxServiceDeps) { this.now = deps.now ?? Date.now; }

  async start(): Promise<void> {
    await this.deps.store.load();
    if (this.stopped) return;
    for (const a of Object.values(this.deps.store.data.asks)) this.seen.set(a.id, a.since);
    this.started = true;
    this.offs = [
      this.deps.records.addSummaryListener(() => this.schedule()),
      this.deps.records.addNoteListener((_id, type, payload) => this.noted(type, payload)),
    ];
    this.schedule();
  }

  /** Quitting: chats closing from here on must not erase what is saved. */
  async stop(): Promise<void> {
    if (!this.stopped && this.started) this.collect();
    this.stopped = true;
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

  private noted(type: string, payload: unknown): void {
    const ev = payload as { type?: string; kind?: string } | null;
    if (type === 'hook:event') {
      const id = payloadOf(payload)._requestId;
      if (typeof id === 'string') {
        // An app timeout tells the expiry BEFORE the resolution; a cancel the other way round. Expiry wins either way.
        if (ev?.type === 'PermissionExpired' && !this.pressed.has(id)) this.close(id, 'closed');
        else if (ev?.type === 'PermissionResolved' && this.closed.get(id)?.as !== 'closed') this.close(id, 'answered');
      }
      this.schedule();
    } else if (type === 'session:live') this.schedule();
    // Streamed words change nothing here; turns starting and ending arrive as summary changes.
    else if (type === 'transcript:event' && ['tool-use', 'tool-result', 'user-message'].includes(ev?.type ?? '')) this.schedule();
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
    const { asks } = this.deps.store.data;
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
    const snapshot = buildInbox({ sessions, saved, snoozes, backgrounds, seen: this.seen, closed: Object.fromEntries([...this.closed].map(([id, c]) => [id, c.as])), now, fullItemId });
    for (const item of snapshot.items) if (!this.seen.has(item.id)) this.seen.set(item.id, item.waitingSince);
    // Sightings of things that are gone are dropped, so the map cannot grow for the life of the app.
    const present = new Set(snapshot.items.map((i) => i.id));
    for (const id of this.seen.keys()) if (!present.has(id) && !asks[id]) this.seen.delete(id);
    return snapshot;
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

  /** An answer for an ask no engine holds any more. null = not a saved ask, so the ordinary path takes it. */
  answerSaved(requestId: string, decision: unknown): Promise<boolean> | null {
    const going = this.answering.get(requestId);
    if (going) return going;
    if (this.stopped || !this.started) return null;
    this.collect();
    const saved = this.deps.store.data.asks[requestId];
    if (!saved || this.liveIn.has(requestId)) return null;
    const work = this.deliver(saved, decision)
      .catch(() => false) // benign: the card says the answer did not go, and the question stays
      .finally(() => this.answering.delete(requestId));
    this.answering.set(requestId, work);
    return work;
  }

  private async deliver(saved: SavedAsk, decision: unknown): Promise<boolean> {
    if (saved.kind !== 'question') return false;
    const d = (decision as { decision?: { behavior?: string; updatedInput?: { answers?: Record<string, unknown> } } } | null)?.decision;
    if (d?.behavior === 'allow') {
      const text = answerMessage(d.updatedInput?.answers ?? {});
      if (!text) return false;
      const open = this.deps.sessions().find((s) => s.conversationId === saved.conversationId);
      const sessionId = open?.id ?? await this.deps.reopen(saved);
      if (!sessionId || !await this.deps.send(sessionId, saved.provider, text)) return false;
    }
    this.forget(saved.id);
    this.deps.store.save();
    this.noteAnswered(saved.id);
    return true;
  }
}

let service: InboxService | null = null;
export function setInboxService(next: InboxService | null): void { service = next; }
export function getInboxService(): InboxService | null { return service; }
