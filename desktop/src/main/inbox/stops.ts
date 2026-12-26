// Stop records: a chat that stopped without finishing, taken at the event that showed it. In memory only; what must
// outlive a restart (the try counter, the cut-off marks) is in inbox-store.ts. Electron-free and injected.
import type { InboxProvider, InboxStop, InboxStopReason } from '../../shared/inbox-types';
import { isHumanUserMessage } from '../media/human-message';
import { withoutSecrets } from './inbox-store';

/** An event older than this is history being read back, not something happening. */
const OLD_EVENT_MS = 10 * 60_000;
/** A frozen spinner clears itself often; only one that stays is worth a card. */
export const STUCK_AFTER_MS = 2 * 60_000;
const DETAIL_MAX = 160;
/** Two automatic tries, then the person. */
export const MAX_TRIES = 2;

/** Tools that only look. Anything else cut off part-way may have changed something. */
const LOOK_ONLY = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'BashOutput', 'TaskOutput', 'TodoWrite', 'ToolSearch', 'Skill']);
export const changesThings = (toolName: unknown): boolean => !LOOK_ONLY.has(String(toolName));

/** Failures the connection cannot explain, so it is not asked about. */
const NOT_THE_NETWORK = new Set(['account', 'too-long', 'blocked', 'model-load']);

export interface LimitNote { phase: 'offer' | 'waiting' | 'missed' | 'past' | 'theirs'; resetsAt?: number }

export interface StopRecord {
  id: string;
  sessionId: string;
  reason: InboxStopReason;
  at: number;
  /** A crashed chat's own facts: it is gone from the open chats. */
  chat?: StopChat;
  detail?: string;
  midChange?: boolean;
  appClosed?: boolean;
  /** Set once something rules out carrying on by itself. */
  held?: 'cancelled' | 'unsent';
  limit?: LimitNote;
  /** Offline, connection back: when it sends. */
  nextAt?: number;
}

export interface StopChat { id: string; conversationId: string | null; name: string; cwd: string; provider: InboxProvider }

export interface StopBookDeps {
  now(): number;
  /** The app's own connection check; 'offline' is claimed only when it says no. */
  online(): Promise<boolean>;
  changed(): void;
  /** A turn finished, or the person wrote: the try counter starts again. */
  fresh(sessionId: string): void;
  /** A record was dealt with (the chat moved on, or was closed). */
  cleared(record: StopRecord): void;
}

type Ev = { type?: string; sessionId?: string; uuid?: string; timestamp?: number; data?: Record<string, any> };

const firstLine = (text: unknown): string | undefined => {
  const line = String(text ?? '').split('\n')[0].trim();
  if (!line) return undefined;
  return withoutSecrets(line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX)}…` : line);
};

export class StopBook {
  private readonly records = new Map<string, StopRecord>();
  /** Changing tool calls started and not finished, per chat. */
  private readonly open = new Map<string, Set<string>>();
  private readonly failedTurn = new Set<string>();
  private readonly quietSince = new Map<string, number>();
  /** Chats whose next "continue" message is the app's own, not the person's. */
  private readonly ownContinue = new Set<string>();
  /** Chats whose carrying on the person cancelled. Held per chat: each further failure makes a new record. */
  private readonly cancelled = new Set<string>();

  constructor(private readonly deps: StopBookDeps) {}

  get(sessionId: string): StopRecord | undefined { return this.records.get(sessionId); }
  all(): StopRecord[] { return [...this.records.values()]; }
  get quiet(): boolean { return this.quietSince.size > 0; }

  isCancelled(sessionId: string): boolean { return this.cancelled.has(sessionId); }

  /** The person said no. It stands until they write, arm a wait themselves, or a turn finishes. */
  cancel(sessionId: string): boolean {
    this.cancelled.add(sessionId);
    const record = this.records.get(sessionId);
    if (record) this.put(record);
    return !!record;
  }

  /** For a button that goes through the typing route but is not the person cancelling. */
  uncancel(sessionId: string): void { this.cancelled.delete(sessionId); }

  put(record: StopRecord): void {
    if (record.held === 'cancelled') this.cancelled.add(record.sessionId);
    else if (this.cancelled.has(record.sessionId)) record.held = 'cancelled';
    if (record.held === 'cancelled') delete record.nextAt;
    this.records.set(record.sessionId, record);
    this.deps.changed();
  }

  /** Claim a stop before sending for it: whoever takes it is the only one who sends. */
  take(sessionId: string): StopRecord | undefined {
    const record = this.records.get(sessionId);
    if (record) { this.records.delete(sessionId); this.deps.changed(); }
    return record;
  }

  clear(sessionId: string): void {
    this.quietSince.delete(sessionId);
    const record = this.take(sessionId);
    if (record) this.deps.cleared(record);
  }

  expectContinue(sessionId: string, on: boolean): void {
    if (on) this.ownContinue.add(sessionId); else this.ownContinue.delete(sessionId);
  }

  private record(sessionId: string, reason: InboxStopReason, extra: Partial<StopRecord> = {}): StopRecord {
    const at = extra.at ?? this.deps.now();
    const record: StopRecord = { id: `stop:${sessionId}:${at}`, sessionId, reason, at, ...extra };
    this.put(record);
    return record;
  }

  private midChange(sessionId: string): boolean { return !!this.open.get(sessionId)?.size; }

  noteTranscript(ev: Ev): void {
    const id = ev?.sessionId;
    const d = ev?.data ?? {};
    if (!id || d.parentAgentToolUseId || d.agentId) return; // a helper's own work
    if (typeof ev.timestamp === 'number' && this.deps.now() - ev.timestamp > OLD_EVENT_MS) return;
    switch (ev.type) {
      case 'user-message': {
        if (d.slashCommand) return;
        if (!d.injected && isHumanUserMessage(ev as never)) {
          if (!(d.text === 'continue' && this.ownContinue.delete(id))) { this.cancelled.delete(id); this.deps.fresh(id); }
        }
        this.failedTurn.delete(id);
        this.open.delete(id);
        this.clear(id);
        return;
      }
      case 'skill-invoked': this.failedTurn.delete(id); this.clear(id); return;
      case 'assistant-text':
        if (typeof d.apiError === 'string') this.failed(id, d, d.apiError === 'rate_limit');
        else { this.failedTurn.delete(id); this.clear(id); }
        return;
      case 'assistant-thinking':
        if (d.stalled) { if (!this.records.has(id)) this.record(id, 'stuck', { midChange: this.midChange(id) }); }
        else if (d.turnStarted || d.text) this.clear(id);
        else if (this.records.get(id)?.reason === 'stuck') this.clear(id);
        return;
      case 'tool-use':
        if (d.toolUseId && changesThings(d.toolName)) (this.open.get(id) ?? this.open.set(id, new Set()).get(id)!).add(d.toolUseId);
        this.clear(id);
        return;
      case 'tool-result': this.open.get(id)?.delete(d.toolUseId); this.clear(id); return;
      case 'turn-complete':
        if (!this.failedTurn.has(id)) { this.cancelled.delete(id); this.deps.fresh(id); this.open.delete(id); this.clear(id); }
        this.quietSince.delete(id);
        return;
      // The person stopped it: nothing waits for them.
      case 'user-interrupt': this.open.delete(id); this.failedTurn.delete(id); this.clear(id); return;
      case 'context-clear': this.open.delete(id); this.failedTurn.delete(id); this.clear(id); return;
      case 'session-error':
        if (d.errorCode === 'cut-off') this.record(id, 'cut-off', { midChange: this.midChange(id) });
        else this.failed(id, d, false);
        this.open.delete(id);
        return;
    }
  }

  /** A reply that ended in a failure. A plan limit is upgraded by limit(), which knows the reset. */
  private failed(sessionId: string, d: Record<string, any>, rateLimit: boolean): void {
    this.failedTurn.add(sessionId);
    this.quietSince.delete(sessionId);
    const offline = d.errorCode === 'no-internet';
    const record = this.record(sessionId, offline ? 'offline' : 'error', {
      midChange: this.midChange(sessionId), ...(offline ? {} : { detail: firstLine(d.text) }),
    });
    if (offline || rateLimit || NOT_THE_NETWORK.has(d.errorKind)) return;
    void this.deps.online().then((up) => {
      const now = this.records.get(sessionId);
      if (up || now?.id !== record.id || now.reason !== 'error') return;
      now.reason = 'offline';
      delete now.detail;
      this.deps.changed();
    }).catch(() => { /* benign: it stays a failed reply */ });
  }

  /** The computer's own reading of a Claude Code terminal. */
  noteAttention(sessionId: string, state: string): void {
    if (state === 'stuck') { if (!this.quietSince.has(sessionId)) this.quietSince.set(sessionId, this.deps.now()); this.deps.changed(); return; }
    this.quietSince.delete(sessionId);
    if (this.records.get(sessionId)?.reason === 'stuck') this.clear(sessionId);
  }

  /** Called on the timer: a quiet spell long enough becomes a card. */
  promoteQuiet(): void {
    for (const [sessionId, since] of this.quietSince) {
      if (this.deps.now() - since < STUCK_AFTER_MS) continue;
      this.quietSince.delete(sessionId);
      if (!this.records.has(sessionId)) this.record(sessionId, 'stuck', { at: since, midChange: this.midChange(sessionId) });
    }
  }

  crashed(chat: StopChat): void {
    const midChange = this.midChange(chat.id);
    this.open.delete(chat.id);
    this.quietSince.delete(chat.id);
    this.record(chat.id, 'crashed', { chat, midChange });
  }

  cutOff(sessionId: string, extra: { at?: number; midChange?: boolean; appClosed?: boolean }): void {
    this.record(sessionId, 'cut-off', extra);
  }

  /** The plan-limit timer's state for a chat (limit-resume.ts); null: it let the wait go. */
  limit(sessionId: string, note: LimitNote | null): void {
    const record = this.records.get(sessionId);
    if (!note) {
      // Let go by something the person did: the card stays, and waits for them.
      if (record?.reason === 'limit') { record.held = 'cancelled'; delete record.limit; this.deps.changed(); }
      return;
    }
    if (!record) { this.record(sessionId, 'limit', { limit: note, midChange: this.midChange(sessionId) }); return; }
    if (record.limit?.phase === 'waiting' && note.phase === 'offer') record.held = 'cancelled';
    // A cancelled chat is never armed by the app, so a wait here was armed by the person.
    if (note.phase === 'waiting') this.cancelled.delete(sessionId);
    if (note.phase === 'waiting' || note.phase === 'theirs') delete record.held;
    record.reason = 'limit';
    record.limit = { ...note, resetsAt: note.resetsAt ?? record.limit?.resetsAt };
    delete record.detail;
    this.put(record);
  }

  /** The chat was closed by the person, or left the app. */
  closed(sessionId: string): void {
    this.open.delete(sessionId);
    this.failedTurn.delete(sessionId);
    this.ownContinue.delete(sessionId);
    this.cancelled.delete(sessionId);
    this.clear(sessionId);
  }
}

/** Only the built-in assistant can redo a failed reply without a made-up message. */
const FAILED_REPLY: Record<InboxProvider, 'retry' | 'open'> = { native: 'retry', claude: 'open', antigravity: 'open' };

/** A record as the card shows it. `tries` and `asking` are the computer's current facts about that chat. */
export function stopView(r: StopRecord, chat: StopChat, now: number, facts: { tries: number; asking: boolean }): InboxStop {
  const base = {
    id: r.id, sessionId: r.sessionId, conversationId: chat.conversationId, name: chat.name, cwd: chat.cwd, provider: chat.provider,
    reason: r.reason, at: r.at, ...(r.detail ? { detail: r.detail } : {}), ...(r.appClosed ? { appClosed: true as const } : {}),
  };
  const sends = chat.provider !== 'antigravity';
  switch (r.reason) {
    case 'stuck': return { ...base, action: 'stop' };
    case 'crashed': return { ...base, action: 'open' };
    case 'cut-off': return { ...base, action: sends ? 'continue' : 'open', ...(r.midChange ? { waits: 'mid-change' as const } : {}) };
    case 'error': return { ...base, action: FAILED_REPLY[chat.provider] };
    case 'offline': {
      const waits = r.held ?? (r.midChange ? 'mid-change' as const : facts.tries >= MAX_TRIES ? 'tried-twice' as const : facts.asking ? 'asking' as const : undefined);
      if (!sends) return { ...base, action: 'open' };
      return waits ? { ...base, action: 'retry', waits } : { ...base, action: 'cancel', carry: r.nextAt ? { at: r.nextAt } : {} };
    }
    case 'limit': {
      const { phase, resetsAt } = r.limit ?? {};
      const withReset = { ...base, ...(resetsAt ? { resetsAt } : {}) };
      if (phase === 'theirs') return { ...withReset, action: 'cancel', carry: { ...(resetsAt ? { at: resetsAt } : {}), by: 'claude' } };
      if (phase === 'waiting') return { ...withReset, action: 'cancel', carry: { at: resetsAt } };
      // Claude Code's own limit menu is up: only the chat can answer it.
      if (facts.asking) return { ...withReset, action: 'open', waits: 'asking' };
      const waits = r.midChange ? 'mid-change' as const : facts.tries >= MAX_TRIES ? 'tried-twice' as const : r.held;
      return { ...withReset, action: phase === 'offer' && resetsAt && resetsAt > now ? 'arm' : 'continue', ...(waits ? { waits } : {}) };
    }
  }
}
