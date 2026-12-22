// The media money card's book (card 267, design §4): publishes the `media-ask` session fact, keeps ONE open ask per
// chat (the rest wait their turn), and clears the fact on every way out.
//
// WHY main keeps its own copy of what was offered (makerIds, limitOptions): an answer from a screen is only ever a
// CHOICE among those; a price, a maker list or a limit sent back by a renderer is never read.
// WHY answers are idempotent by ask id: two windows (or a window and a phone) can press at once; the first wins and the
// second gets "no such ask", so there is exactly one effect.
import { randomUUID } from 'crypto';
import type { MediaAnswerRequest, MediaAnswerResult, MediaAskFact } from '../../shared/media-types';

const MEDIA_ASK_TIMEOUT_MS = 10 * 60_000;

export type WithdrawReason = 'abort' | 'stop' | 'transcript' | 'exit';
export type AskOutcome =
  | { kind: 'answered'; choice: 'approve' | 'allow-chat' | 'decline'; maker?: string; newLimit?: number }
  | { kind: 'skipped' }
  | { kind: 'timeout' }
  | { kind: 'withdrawn'; reason: WithdrawReason };

export interface AskSpec {
  fact: Omit<MediaAskFact, 'id' | 'at'>;
  /** The maker ids the card offers; an answer's `maker` must be one of them. */
  makerIds?: string[];
  /** The limits the card offers; a Continue answer's `newLimit` must be one of them. */
  limitOptions?: number[];
  /** Checked when this ask's turn comes: true = no card (Allow for this chat was pressed while it waited). */
  skip?: () => boolean;
  /** Called SYNCHRONOUSLY when this ask is answered, before the next queued ask is looked at (so an "Allow for this chat" is seen by it). */
  onAnswered?: (o: Extract<AskOutcome, { kind: 'answered' }>) => void;
  signal?: AbortSignal;
}

export interface MediaAsksDeps {
  /** Publish the fact (null = nothing is waiting). The caller turns it into a session:live event. */
  publish: (sessionId: string, ask: MediaAskFact | null) => void;
  now?: () => number;
  timeoutMs?: number;
}

interface Entry {
  id: string; spec: AskSpec; resolve: (o: AskOutcome) => void; timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void; notice: boolean; fact?: MediaAskFact;
}
interface ChatAsks { open: Entry | null; queue: Entry[] }

export class MediaAsks {
  private readonly chats = new Map<string, ChatAsks>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  constructor(private readonly deps: MediaAsksDeps) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? MEDIA_ASK_TIMEOUT_MS;
  }

  private chat(sessionId: string): ChatAsks {
    let c = this.chats.get(sessionId);
    if (!c) { c = { open: null, queue: [] }; this.chats.set(sessionId, c); }
    return c;
  }
  private drop(sessionId: string, c: ChatAsks): void { if (!c.open && !c.queue.length) this.chats.delete(sessionId); }

  /** Wait for the person. Resolves once; never rejects. */
  ask(sessionId: string, spec: AskSpec): Promise<AskOutcome> {
    return new Promise<AskOutcome>((resolve) => {
      if (spec.signal?.aborted) { resolve({ kind: 'withdrawn', reason: 'abort' }); return; }
      const e: Entry = { id: 'ma_' + randomUUID(), spec, resolve, notice: false };
      // WHY: a notice (no provider / ChatGPT only) has nothing to answer, so it must never hold the one open slot against a paid ask.
      // Done BEFORE fetching the chat book: finishing the notice can drop an empty book, and the new ask must go in a live one.
      const stale = this.chats.get(sessionId)?.open;
      if (stale?.notice) this.finish(sessionId, stale, { kind: 'withdrawn', reason: 'transcript' });
      const c = this.chat(sessionId);
      if (spec.signal) {
        e.onAbort = () => this.finish(sessionId, e, { kind: 'withdrawn', reason: 'abort' });
        spec.signal.addEventListener('abort', e.onAbort, { once: true });
      }
      c.queue.push(e);
      this.pump(sessionId);
    });
  }

  /** A card with nothing to approve (no provider / ChatGPT only). Shown once; never blocks; never stacks on a money card. */
  notice(sessionId: string, fact: Omit<MediaAskFact, 'id' | 'at'>): void {
    const c = this.chat(sessionId);
    if (c.open) { this.drop(sessionId, c); return; }
    const e: Entry = { id: 'ma_' + randomUUID(), spec: { fact }, resolve: () => {}, notice: true };
    c.open = e;
    e.fact = { ...fact, id: e.id, at: this.now() };
    this.deps.publish(sessionId, e.fact);
  }

  private pump(sessionId: string): void {
    const c = this.chats.get(sessionId);
    if (!c || c.open) return;
    while (c.queue.length) {
      const e = c.queue.shift()!;
      if (e.spec.skip?.()) { this.cleanup(e); e.resolve({ kind: 'skipped' }); continue; }
      c.open = e;
      e.fact = { ...e.spec.fact, id: e.id, at: this.now() };
      // WHY the timer starts here: a queued ask has not been shown, so it must not time out unseen.
      e.timer = setTimeout(() => this.finish(sessionId, e, { kind: 'timeout' }), this.timeoutMs);
      (e.timer as any)?.unref?.();
      this.deps.publish(sessionId, e.fact);
      return;
    }
    this.drop(sessionId, c);
  }

  private cleanup(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    if (e.onAbort) e.spec.signal?.removeEventListener('abort', e.onAbort);
  }

  /** Resolve one entry (open or queued) and, if it was the open one, clear the fact and bring in the next. */
  private finish(sessionId: string, e: Entry, outcome: AskOutcome): void {
    const c = this.chats.get(sessionId);
    if (!c) return;
    const wasOpen = c.open === e;
    if (wasOpen) c.open = null;
    else {
      const i = c.queue.indexOf(e);
      if (i < 0) return; // already finished: idempotent
      c.queue.splice(i, 1);
    }
    this.cleanup(e);
    if (wasOpen) this.deps.publish(sessionId, null);
    e.resolve(outcome);
    if (wasOpen) this.pump(sessionId); else this.drop(sessionId, c);
  }

  /** Stop, a new transcript (/clear) or the session ending: withdraw the open card and everything waiting behind it. */
  clearChat(sessionId: string, reason: Exclude<WithdrawReason, 'abort'>): void {
    const c = this.chats.get(sessionId);
    if (!c) return;
    const all = [...(c.open ? [c.open] : []), ...c.queue];
    const hadOpen = !!c.open;
    c.open = null; c.queue = [];
    this.chats.delete(sessionId);
    for (const e of all) { this.cleanup(e); e.resolve({ kind: 'withdrawn', reason }); }
    if (hadOpen) this.deps.publish(sessionId, null);
  }

  /** The card a screen answered. Validated only against what main stored; a second answer for the same id gets "no such ask". */
  answer(req: MediaAnswerRequest): MediaAnswerResult {
    if (!req || typeof req.askId !== 'string') return { ok: false, error: 'no such ask' };
    let found: { sessionId: string; e: Entry } | null = null;
    for (const [sessionId, c] of this.chats) if (c.open && c.open.id === req.askId) { found = { sessionId, e: c.open }; break; }
    if (!found) return { ok: false, error: 'no such ask' };
    const { sessionId, e } = found;
    const choice = req.choice;
    if (choice !== 'approve' && choice !== 'allow-chat' && choice !== 'decline') return { ok: false, error: 'unknown choice' };
    if (e.notice) { this.finish(sessionId, e, { kind: 'answered', choice: 'decline' }); return { ok: true }; }
    const kind = e.spec.fact.kind;
    const out: Extract<AskOutcome, { kind: 'answered' }> = { kind: 'answered', choice };
    if (choice !== 'decline') {
      if (kind === 'limit') {
        if (choice !== 'approve') return { ok: false, error: 'not offered on this card' };
        if (typeof req.newLimit !== 'number' || !(e.spec.limitOptions ?? []).includes(req.newLimit)) return { ok: false, error: 'choose one of the offered limits' };
        out.newLimit = req.newLimit;
      } else {
        if (req.maker !== undefined) {
          if (typeof req.maker !== 'string' || !(e.spec.makerIds ?? []).includes(req.maker)) return { ok: false, error: 'that maker was not offered' };
          out.maker = req.maker;
        }
      }
    }
    try { e.spec.onAnswered?.(out); } catch { /* benign: a bookkeeping hook must not lose the answer */ }
    this.finish(sessionId, e, out);
    return { ok: true };
  }

  /** The ask id currently open for a chat (tests and the runner's bookkeeping). */
  openAskId(sessionId: string): string | null { return this.chats.get(sessionId)?.open?.id ?? null; }
}
