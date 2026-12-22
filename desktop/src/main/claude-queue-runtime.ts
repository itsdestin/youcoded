import type { ClaudeControlBridge } from './claude-control-bridge';
import type { SessionManager } from './session-manager';
import type { QueueInputBlock } from './session-screens';
import { ClaudeQueue } from './claude-queue';
import { ClaudeQueueStore } from './claude-queue-store';
import { retainQueueAttachments } from './claude-queue-attachments';
import { prepareClaudeQueueInput } from './claude-queue-input';
import { ClaudeQueueTransport } from './claude-queue-transport';
import type { QueueJournal } from '../shared/conversation-queue-types';
import type { ConversationQueueAction, ConversationQueueReply } from '../shared/conversation-queue-channel-types';
import type { SessionLiveBody } from '../shared/session-live-types';
import { log } from './logger';
import { isStoppedRefusal, chatIsIdle } from './claude-stopped-refusal';

interface Options {
 userDataRoot(): string;
 bridge: ClaudeControlBridge;
 manager: Pick<SessionManager, 'getSession' | 'sendInput' | 'queueWorkerCommand'>;
 inputSafe(sessionId: string): boolean;
 /** Why inputSafe is false (SessionScreens.queueInputBlock), for Send now's note; absent = say nothing. */
 inputBlock?(sessionId: string): QueueInputBlock | null;
 waitInputSafe?(sessionId: string, deadline: number): Promise<boolean>;
 working(sessionId: string): boolean;
 /** What is typed in Claude Code's message box right now ('' = empty, null = unknown). */
 boxDraft?(sessionId: string): string | null;
 /** Test knobs: how long a typed /clear and an unconfirmed one wait for proof (defaults 10 s and 5 s). */
 /** A Stop pressed before any reply ended the turn without a trace: the chat is told it stopped (see settleStop). */
 /** `userUuid` null: neither side knows the stopped message's id, so the chat is ended by an interrupt marker instead. */
 stoppedBeforeReply?(sessionId: string, userUuid: string | null): void;
 /** The opening user row the record holds for the turn it shows as running. */
 turnUserUuid?(sessionId: string): string | null | undefined;
 settleStopMs?: number;
 clearConfirmMs?: number;
 /** Test knob: how long a Stop waits to learn that the message it caught never went in (default 12 s). */
 takeBackMs?: number;
 clearSettleMs?: number;
 publish(sessionId: string, body: SessionLiveBody): void;
 noteSend(sessionId: string, sendId: string): void;
}
/** How long an idle send may stay out of the strip while it is being delivered (its bubble is already drawn). */
const IMMEDIATE_HIDE_MS = 8000;
/** What a queued message says after Send now could not send it yet, by the reason the screen check gave. */
const SEND_NOW_WAITING: Record<QueueInputBlock | 'none', string | undefined> = {
 none: undefined,
 updating: undefined,
 'no-terminal': 'Waiting for Claude Code to be ready.',
 question: 'Waiting for your answer to the question in this chat.',
 screen: 'Waiting — something in the terminal has the keyboard. Open the terminal to see it.',
};
/** How long a typed /clear may take to show its proof (the new conversation) before it counts as unconfirmed. */
const CLEAR_CONFIRM_MS = 10000;
/** Recent confirmed sends whose transcript identity is republished with every queue snapshot. */
const BOUND_SENDS = 16;
/** A delivery lease lasts 10 s; its outcome is known by then or not at all. */
const TAKE_BACK_MS = 12000;
/** `seenConversationId`: the conversation the helper last reported, kept even when linking it failed, so the link can be retried. */
interface Binding { incarnation: string; conversationId?: string; seenConversationId?: string; queueId?: string; ready: Promise<void>; clearId?: string; transitioning?: boolean;
 /** When Stop was last pressed in this chat. A /clear soon after it waits for Claude Code to finish handling the interrupt. */
 stoppedAt?: number;
 /** A /clear the person asked for could not be confirmed: messages sent after it stay Paused for them to decide. */
 clearUnsure?: boolean;
 /** Wakes the Clear that is waiting to learn whether its unconfirmed attempt happened ('same' = the conversation did not change). */
 clearSettled?: (how: 'same' | 'changed') => void;
 /** A Clear whose answer was never confirmed: the next report of the conversation's identity settles it. */
 unconfirmedClear?: string;
 /** Wakes the typed /clear that is waiting for its proof. */
 typedClearDone?: () => void;
 /** Settles when the Clear being run for this chat is over (answered or failed). */
 clearing?: Promise<void>;
 /** The Clear in progress, whose outcome a second Clear asked for meanwhile receives. */
 clearRun?: Promise<ConversationQueueReply> }
/** One lazy instance per runtime. No userData read/staging before final dev profile selection. */
export class ClaudeQueueRuntime {
 private service?: Promise<{ queue: ClaudeQueue; transport: ClaudeQueueTransport }>;
 private readonly bindings = new Map<string, Binding>();
 private closed = false;
 /** `sendNow`: the note says why Send now could not send yet; it is re-read on every publish (see publish). */
 private readonly issues = new Map<string,{ message: string; queueItemId?: string; sendNow?: true }>();
 private readonly composerBusy = new Set<string>();
 /** Sends a Stop took back, per chat: every screen drops their bubble. */
 private readonly withdrawn = new Map<string, string[]>();
 /** One pending Stop check per chat: a new Stop restarts it, closing the chat cancels it. */
 private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
 private readonly republishTimers = new Map<string, ReturnType<typeof setTimeout>>();
 private readonly onReady: (id: string, incarnation: string) => void;
 private readonly onState: (id: string, state: { claudeSessionId?: string }) => void;
 constructor(private readonly options: Options) {
  this.onReady = (id, incarnation) => {
   const previous = this.bindings.get(id);
   if (previous && previous.incarnation !== incarnation) {
    // WHY replace, not freeze (2026-11-07, "Queue identity is not ready"): the helper inside Claude Code introduced itself
    // again (it restarted or reloaded). The old binding used to be marked "transitioning" for good, so every later send in
    // the chat failed until it was reopened. Let go of the old link the way closing the chat would (in-flight deliveries
    // kept for recovery, never resent) and link afresh under the new helper; its first state report does the linking.
    // A conversation id seen mid-Clear may already be the old one: wait for the new helper's own report instead.
    const next: Binding = { incarnation, seenConversationId: previous.clearId || previous.transitioning ? undefined : previous.seenConversationId, ready: Promise.resolve() };
    // Until it is released the old incarnation still counts as holding its conversation (releaseStaleLive's check).
    this.releasing.add(previous.incarnation);
    next.ready = previous.ready.then(() => this.release(id, previous)).catch(error => this.note(id, 'Old queue link not released', error)).finally(() => this.releasing.delete(previous.incarnation));
    this.bindings.set(id, next);
    return;
   }
   this.bindings.set(id, previous ?? { incarnation, ready: Promise.resolve() });
  };
  this.onState = (id, state) => {
   const b = this.bindings.get(id); if (!b || !state.claudeSessionId || this.closed) return;
   const identity = state.claudeSessionId;
   b.seenConversationId = identity;
   b.ready = b.ready.then(async () => {
    // WHY (live fault, /clear right after Stop): a Clear that was never confirmed left the queue frozen for good, so every
    // later message sat as "Paused". The helper reports the conversation's identity right after each command, so that report
    // says what happened. SAME identity: the Clear did not happen, nothing is clearing, so end the freeze on the old
    // conversation (retained messages stay paused, exactly as after a Clear). A DIFFERENT identity falls through to the
    // existing path below, where Claude Code's own "clear" start-of-session notice completes the rebind.
    if (b.unconfirmedClear && b.queueId && b.conversationId === identity) {
     const { queue, transport } = await this.get();
     await queue.rebindAfterClear(b.queueId, b.unconfirmedClear, { provider: 'claude', conversationId: identity }, b.incarnation);
     transport.rebind(id, { queueId: b.queueId, incarnation: b.incarnation, alias: { provider: 'claude', conversationId: identity }, cwd: this.options.manager.getSession(id)?.cwd ?? '' });
     b.transitioning = false; b.clearId = undefined; b.unconfirmedClear = undefined; b.clearSettled?.('same'); return;
    }
    if (b.unconfirmedClear && b.queueId && b.conversationId !== identity) b.clearSettled?.('changed');
    if (b.queueId && b.conversationId !== identity) {
     // Receipt of a different ID alone is NOT a Clear authorization. Freeze; the
     // authoritative lifecycle hook/our executing Clear resolves the replacement.
     const { queue } = await this.get();
     b.transitioning = true;
     await queue.freezeForClear(b.queueId, b.incarnation); return;
    }
    if (!b.queueId) await this.link(id, b, identity);
   }).catch(error => {
    // WHY only with a link: a failed FIRST link has nothing to protect, and marking it "transitioning" made every later
    // send fail even after a retry linked it. An unlinked chat is retried by the next state report or the next send.
    if (b.queueId) b.transitioning = true;
    this.note(id, 'Queue link failed', error);
   });
  };
  options.bridge.setQueueInitializer(async () => { await this.get(); });
  options.bridge.on('native-ready', this.onReady); options.bridge.on('state', this.onState);
 }
 private get(): Promise<{ queue: ClaudeQueue; transport: ClaudeQueueTransport }> {
  this.service ??= (async () => {
   const queue = new ClaudeQueue({ storage: new ClaudeQueueStore(this.options.userDataRoot()), ready: (root, input) => [...this.bindings].some(([id,b]) => b.queueId === root && b.incarnation === input.incarnation && !b.transitioning && this.options.inputSafe(id)), publish: r => {
    for (const [id,b] of this.bindings) if (b.queueId === r.queueId) this.publish(id,r);
   } });
   const transport = new ClaudeQueueTransport({ queue, worker: (id,c) => this.options.manager.queueWorkerCommand(id,c), inputSafe: id => this.options.inputSafe(id), waitInputSafe: this.options.waitInputSafe,
    prepare: (p,cwd) => prepareClaudeQueueInput({text:p.originalText,attachments:p.preparedAttachments ?? p.attachments,cwd}),
    onIssue: (id,issue) => { this.issues.set(id,{ message: issue.message, ...(issue.queueItemId ? { queueItemId: issue.queueItemId } : {}) }); const root=this.bindings.get(id)?.queueId;if(root)this.publish(id,queue.snapshot(root)); },
    onComposerBusy: (id,busy) => { if (busy) this.composerBusy.add(id); else this.composerBusy.delete(id); const root=this.bindings.get(id)?.queueId;if(root)this.publish(id,queue.snapshot(root)); } });
   await queue.restore(); this.options.bridge.attachQueueTransport(transport); return { queue, transport };
  })();
  // WHY: a failed start-up (e.g. a briefly locked journal file) must not be remembered forever. Forget it so the next
  // chat tries again with a fresh queue, instead of every chat losing its control link until the app restarts.
  const attempt = this.service;
  attempt.catch(() => { if (this.service === attempt) this.service = undefined; });
  return attempt;
 }
 /** Link this chat to its conversation's queue. Runs on the binding's own chain (b.ready), never alongside another step of it. */
 private async link(id: string, b: Binding, conversationId: string): Promise<void> {
  if (b.queueId || this.closed || this.bindings.get(id) !== b) return;
  const { queue, transport } = await this.get();
  const alias = { provider: 'claude' as const, conversationId };
  // A live mark no running chat of ours holds is left over (a chat that did not close cleanly, a restarted helper): let it go.
  await queue.releaseStaleLive(alias, incarnation => this.releasing.has(incarnation) || [...this.bindings.values()].some(o => o !== b && !!o.queueId && o.incarnation === incarnation));
  const queueId = await queue.bind(alias, b.incarnation);
  // The chat ended while it was being linked (forget() saw no link to close): close this one instead of leaving it live.
  if (this.closed || this.bindings.get(id) !== b) { await queue.close(queueId, b.incarnation); return; }
  b.queueId = queueId; b.conversationId = conversationId; b.transitioning = false;
  transport.bind(id, { queueId, incarnation: b.incarnation, alias, cwd: this.options.manager.getSession(id)?.cwd ?? '' });
  this.publish(id, queue.snapshot(queueId));
 }
 /** Close a binding's queue link exactly as ending the chat would. */
 private async release(id: string, b: Binding): Promise<void> {
  if (!this.service) return;
  const s = await this.service;
  await s.transport.unbind(id);
  if (b.queueId) await s.queue.close(b.queueId, b.incarnation);
 }
 /** Record why sending is not possible — once per session per reason, so a retrying send cannot flood the log. */
 private readonly noted = new Map<string, string>();
 /** Incarnations whose binding is being let go; they still hold their conversation until that finishes. */
 private readonly releasing = new Set<string>();
 private note(id: string, msg: string, detail?: unknown): void {
  const reason = msg + (detail === undefined ? '' : ': ' + (detail instanceof Error ? detail.message : String(detail)));
  if (this.noted.get(id) === reason) return;
  this.noted.set(id, reason);
  log('WARN', 'ClaudeQueue', msg, { sessionId: id, ...(detail === undefined ? {} : { error: detail instanceof Error ? detail.message : String(detail) }) });
 }
 /** Is this message on screen as a sent bubble (not a row in the strip)? (IMMEDIATE_HIDE_MS still applies on top.) */
 private asBubble(id: string, i: QueueJournal['items'][number]): boolean {
  // A send waiting on text in the terminal's box shows at once, with its note, rather than as a bubble that looks sent.
  return !!i.immediate && !this.composerBusy.has(id) && (i.status === 'delivering' || (i.status === 'waiting' && !this.options.working(id) && this.options.inputSafe(id)));
 }
 /** stopQueue, bounded: the Escape has already gone, so only the words coming back are waited for. */
 private async stopWithin(id: string, b: Binding): Promise<{ status: 'done'; restore?: { text: string; attachments: string[] } }> {
  const limit = this.options.takeBackMs ?? TAKE_BACK_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restore = await Promise.race([
   this.stopQueue(id, b, Date.now() + limit).catch(error => { this.note(id, 'Stop could not update the queue', error); return undefined; }),
   // +2 s: stopQueue's own deadline ends first, so words it already took out of the queue are never dropped on the floor.
   new Promise<undefined>(r => { timer = setTimeout(() => r(undefined), limit + 2000); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
  return restore ? { status: 'done', restore } : { status: 'done' };
 }
 /**
  * Stop, for the queue. The message just sent (still a bubble) is taken back once Claude Code's own side proves it never
  * went in, and its words are returned for the Stop-presser's message box. An unproven outcome stays "Unconfirmed".
  * WHY (two-computer run, 2026-12-21): it used to go back in line and be sent a moment after the person stopped it.
  */
 private async stopQueue(id: string, b: Binding, deadline: number): Promise<{ text: string; attachments: string[] } | undefined> {
  await b.ready;
  const s = await this.get(); const revoke = s.transport.revoke(id).catch(() => {});
  const root = b.queueId;
  if (!root) { await revoke; return undefined; }
  const caught = s.queue.snapshot(root).items.filter(i => this.asBubble(id, i) && Date.now() - i.timestamp < IMMEDIATE_HIDE_MS);
  // WHY no await between revoke() and stop(): the stop must reach the journal before the revocation's own outcome does.
  await s.queue.stop(root, b.incarnation, caught.map(i => i.queueItemId));
  // WHY: with nothing to take back the reply never waits for cleanup.
  if (!caught.length) return undefined;
  await revoke;
  // A receipt means it went in: nothing to take back, so stop waiting for it.
  const open = () => s.queue.snapshot(root).items.some(i => !i.attempt?.receipt && caught.some(c => c.queueItemId === i.queueItemId));
  while (open() && Date.now() < deadline && this.bindings.get(id) === b) await new Promise(r => setTimeout(r, 50));
  // WHY: once the reply stops waiting, a later proof must leave the message as a row; removing it then would lose the words.
  await s.queue.keep(root, caught.map(i => i.queueItemId));
  const r = s.queue.snapshot(root);
  const back = caught.filter(c => r.tombstones.some(t => t.queueItemId === c.queueItemId && t.reason === 'removed'));
  if (!back.length) return undefined;
  this.withdrawn.set(id, [...(this.withdrawn.get(id) ?? []), ...back.map(i => i.sendId)].slice(-BOUND_SENDS));
  this.publish(id, r);
  return { text: back.map(i => i.originalText).join('\n'), attachments: back.flatMap(i => [...i.attachments]) };
 }
 private publish(id: string, r: QueueJournal): void {
  const now = Date.now();
  // A problem belongs to one message; once that message has left the queue, its note goes too.
  const issue = this.issues.get(id);
  if (issue?.queueItemId && !r.items.some(i => i.queueItemId === issue.queueItemId)) this.issues.delete(id);
  // WHY re-read (review of #278): a Send now note states a reason that can lift without the message leaving (the question
  // answered while the turn still runs). Read the reason again on every publish and drop the note once nothing blocks.
  else if (issue?.sendNow) { const live = SEND_NOW_WAITING[this.options.inputBlock?.(id) ?? 'none']; if (live) issue.message = live; else this.issues.delete(id); }
  let nextReveal = Infinity;
  // WHY: immediate readiness is a classification, not a hide timer. Unknown and genuinely
  // waiting work remains visible; an accepted receipt is tracked internally until its UUID arrives.
  // WHY the IMMEDIATE_HIDE_MS cap (2026-10-22): the chat now draws an idle send's bubble at once, so a hidden item that
  // stalls would look sent while nothing happens. After the cap it shows in the strip, which takes its bubble's place.
  const hidden = (i: QueueJournal['items'][number]) => {
   if (!this.asBubble(id, i)) return false;
   const left = i.timestamp + IMMEDIATE_HIDE_MS - now;
   if (left <= 0) return false;
   nextReveal = Math.min(nextReveal, left); return true;
  };
  const visible = r.items.filter(i => !i.attempt?.receipt && !hidden(i));
  const firstWaiting = visible.find(i => i.status === 'waiting' && (!r.paused || i.pauseBypass));
  const noticeOf = (i: QueueJournal['items'][number]): string | undefined => {
   const current = this.issues.get(id);
   // Text left in the terminal's own box is the more useful thing to say than a Send now reason.
   if (current && !(current.sendNow && this.composerBusy.has(id)) && (current.queueItemId ? current.queueItemId === i.queueItemId : i === visible[0])) return current.message;
   if (this.composerBusy.has(id) && i === firstWaiting) return 'Waiting for the message box in the terminal to be empty.';
   return undefined;
  };
  this.options.publish(id, { kind: 'queue', queueIdentity: { queueId: r.queueId, sendEpoch: r.sendEpoch }, paused: r.paused,
   queue: visible.map(i => { const notice = noticeOf(i); return { queueId: i.queueItemId, content: i.displayContent, timestamp: i.timestamp, sendId: i.sendId, sendEpoch: i.sendEpoch, attachments: [...i.attachments], status: i.status, editing: !!i.checkout, paused: r.paused && !i.pauseBypass, ...(notice ? { notice } : {}) }; }),
   // Which transcript line each recent send became, so every screen can show what the person typed instead of the
   // text the queue gave Claude Code, and confirm the sender's instant bubble by identity rather than by wording.
   // WHY (run 19: the last gap of the lost late message): an item handed to Claude is hidden from `queue` above until its transcript line arrives, so the move could see an empty queue in that gap; these two numbers count every item still unconfirmed.
   pending: { waiting: r.items.filter(i => i.status === 'waiting').length, delivered: r.items.filter(i => i.status !== 'waiting').length },
   ...(this.withdrawn.get(id) ? { withdrawn: this.withdrawn.get(id) } : {}),
   bound: r.tombstones.filter(t => t.reason === 'confirmed' && t.transcriptUuid).slice(-BOUND_SENDS).map(t => ({ sendId: t.sendId, uuid: t.transcriptUuid! })) });
  const pending = this.republishTimers.get(id); if (pending) { clearTimeout(pending); this.republishTimers.delete(id); }
  if (nextReveal !== Infinity) {
   const timer = setTimeout(() => { this.republishTimers.delete(id); const root = this.bindings.get(id)?.queueId; if (root && this.service) void this.service.then(s => this.publish(id, s.queue.snapshot(root))).catch(() => {}); }, nextReveal + 50);
   timer.unref?.(); this.republishTimers.set(id, timer);
  }
 }
 /** Wake only after authoritative parsed terminal changes/reconnect, never from a guessed timer. */
 wake(id: string): void {
  if (!this.service || !this.options.inputSafe(id)) return;
  void this.service.then(s => {
   // The input just became safe: a Send now note naming what blocked it is stale now (publish drops it).
   const root = this.bindings.get(id)?.queueId;
   if (this.issues.get(id)?.sendNow && root) this.publish(id, s.queue.snapshot(root));
   s.transport.requestIdle(id);
  }).catch(() => {});
 }
 async identityChanged(id: string, source: string, conversationId: string): Promise<void> {
  const b = this.bindings.get(id); if (!b) return;
  // WHY: hooks, Clear receipts and raw state share this chain. Checking identity
  // outside it lets a duplicate freeze AGAIN after the first durable rebind.
  const transition = b.ready.then(async () => {
   if (this.closed || this.bindings.get(id) !== b || !b.queueId) return;
   const s = await this.get();
   if (b.conversationId === conversationId) return;
   b.transitioning = true;
   const c = await s.queue.freezeForClear(b.queueId, b.incarnation); await s.transport.revoke(id);
   // WHY rebind on an outside change too (plan "Yes, clear context", /clear or /resume typed in
   // the terminal): staying frozen refused EVERY later send in the session with "Conversation
   // identity changed" until it was reopened. The hook gate upstream already refuses foreign
   // remaps, and rebindAfterClear leaves retained messages paused — they never auto-deliver into
   // the new conversation; only new sends (pauseBypass) and a deliberate Send now go through.
   const ours = source === 'clear' && !!b.clearId && b.clearId === c.clearId;
   if (!ours) {
    if (b.clearId) return; // our own Clear is mid-flight: its receipt rebinds
    await s.queue.beginClear(b.queueId, c.clearId); // throws (stays frozen) only while a delivery is unresolved
   }
   await s.queue.rebindAfterClear(b.queueId, c.clearId, { provider: 'claude', conversationId }, b.incarnation);
   s.transport.rebind(id, { queueId: b.queueId, incarnation: b.incarnation, alias: { provider: 'claude', conversationId }, cwd: this.options.manager.getSession(id)?.cwd ?? '' });
   b.conversationId = conversationId; b.transitioning = false; b.clearId = undefined; b.unconfirmedClear = undefined; b.typedClearDone?.();
   // WHY (review): the conversation really changed, so a hold kept only for "typed expecting a cleared chat" is satisfied, even when the proof of a typed /clear
   // arrived after the Clear gave up waiting.
   b.clearUnsure = false;
  });
  b.ready = transition.catch(() => { b.transitioning = true; });
  await transition;
 }
 async action(id: string, action: ConversationQueueAction): Promise<ConversationQueueReply> {
  const b = this.bindings.get(id);
  if (action.kind === 'stop' && !this.closed && this.options.manager.getSession(id)) {
   // WHY: deliberate cancellation must not wait for bridge health, binding IO or cleanup replies.
   this.options.manager.sendInput(id,'\x1b');
   // WHY: remember the interrupt so a /clear typed right after it waits for Claude Code to finish handling it (see 'clear').
   // Whatever the helper's last turn report said: it can lag the Stop (live re-test: it said "no turn" with the reply still streaming).
   if (b) { b.stoppedAt = Date.now(); log('INFO', 'ClaudeQueue', 'Stop noted', { sessionId: id }); this.settleStop(id); }
   return b ? await this.stopWithin(id, b) : {status:'done'};
  }
  if (!b) return {status:'unavailable'};
  if (this.closed || !this.options.bridge.isReady(id)) { this.note(id, 'Claude Code helper not answering'); return { status: 'unknown', message: 'The queue connection is no longer ready. Check the conversation before sending again.', retryable: !this.closed }; }
  try {
   // WHY: a message (or Send now) sent while a /clear is pending must be delivered AFTER it, into the new conversation, never ahead of it.
   if (b.clearing && (action.kind === 'enqueue' || action.kind === 'send-now')) await b.clearing;
   await b.ready;
   // WHY retry here (2026-11-07): a chat whose first link failed was only ever linked again by the helper's next state
   // report, which comes after a turn — and no turn could start, because sending needed the link. A send now links it.
   if (!b.queueId && b.seenConversationId) { const conversationId = b.seenConversationId; b.ready = b.ready.then(() => this.link(id, b, conversationId)).catch(error => this.note(id, 'Queue link failed', error)); await b.ready; }
   if (!b.queueId) { this.note(id, 'Conversation queue not linked yet'); return { status: 'rejected', message: 'Conversation queue is still starting.', retryable: true }; }
   const { queue, transport } = await this.get(); const root = b.queueId;
   let snapshot=queue.snapshot(root);
   // Only a NEW deliberate identity lookup may roll a fully drained history. Enqueue retries retain their captured epoch.
   if(action.kind==='identity'&&!snapshot.items.length&&!queue.hasWriteBarrier(root)&&(snapshot.tombstones.length>=1024||snapshot.cancelledCheckouts.length>=1024)) {
    await queue.rotateSendEpoch(root,snapshot.sendEpoch);snapshot=queue.snapshot(root);
   }
   const identity = { queueId: root, sendEpoch: snapshot.sendEpoch };
   if (action.kind === 'identity') { this.noted.delete(id); return { status: 'identity', identity }; }
   // WHY (2026-10-22 phone reliability): a phone whose send lost its answer (a frozen laptop, a drop) kept the request and
   // refused every different message until the exact text was retyped. The queue's items and tombstones are durable and
   // keyed by sendId, so it can say whether it ever accepted that send — read-only, nothing is resent.
   if (action.kind === 'lookup') {
    if (action.queueId !== root) return { status: 'unknown', message: 'Conversation identity changed.' };
    const found = snapshot.items.some(i => i.sendId === action.sendId) || snapshot.tombstones.some(t => t.sendId === action.sendId);
    return { status: 'lookup', identity, found };
   }
   if (action.kind === 'enqueue') {
    if (action.queueId !== root || b.transitioning) throw Error('Conversation identity changed. Review the message before sending again.');
    const result = await queue.enqueue(root, action.payload,p=>retainQueueAttachments(this.options.userDataRoot(),root,p.attachments), !this.options.working(id) && this.options.inputSafe(id) && !queue.hasWriteBarrier(root) && !b.clearUnsure, b.clearUnsure); this.options.noteSend(id,action.payload.sendId); transport.requestIdle(id);
    return { status: 'queued', identity, itemId: result.item.queueItemId, sendId: action.payload.sendId };
   }
   if (action.kind === 'dismiss') {
    const dismissed = queue.snapshot(root).items.find(i => i.queueItemId === action.itemId);
    await transport.dismiss(id, action.itemId); this.issues.delete(id); this.publish(id, queue.snapshot(root));
    // WHY wake (2026-10-22): dismissing the message that paused a running queue lifts that pause (ClaudeQueue.releaseCause),
    // and the messages behind it should continue without a click each. A queue still paused for another reason ignores the wake.
    transport.requestIdle(id);
    // The words go back to the person's message box (only an empty one; the screen decides), so dismissing loses nothing.
    return { status: 'done', ...(dismissed ? { restore: { text: dismissed.originalText, attachments: [...dismissed.attachments] } } : {}) };
   }
   if (action.kind === 'remove') { await queue.remove(root, action.itemId); return { status: 'done' }; }
   if (action.kind === 'checkout') return { status: 'reserved', item: await queue.checkout(root, action.itemId, action.token) };
   if (action.kind === 'ack') { await queue.ackCheckout(root, action.token); return { status: 'done' }; }
   if (action.kind === 'cancel') { await queue.cancelCheckout(root, action.token); return { status: 'done' }; }
   if (action.kind === 'send-now') {
    b.clearUnsure = false; // the person decided
    const selected=queue.snapshot(root).items.find(i=>i.queueItemId===action.itemId);
    if(selected?.status==='uncertain'&&selected.attempt){const confirmed=await transport.reconcile(id,selected.attempt.attemptId);if(confirmed){this.issues.delete(id);this.publish(id,queue.snapshot(root));}return confirmed?{status:'done'}:{status:'unknown',message:'Delivery remains unconfirmed after restart. Review the original conversation '+selected.attempt.alias.conversationId+'. The saved message has not been resent.'};}
    this.issues.delete(id);
    // Interrupt promptly once, but do not reorder/resume until native composer cleanup is classified.
    const cleanup=transport.revokeAndWait(id);
    if(this.options.working(id))this.options.manager.sendInput(id,'\x1b');
    await cleanup;
    await queue.prioritize(root,action.itemId,b.incarnation,false);
    // WHY (card #278): Send now used to ask again silently; when the same check refused, nothing on screen changed and the
    // button looked broken. Say on that message why it still waits. A passing reason (bytes mid-parse) says nothing.
    const why = SEND_NOW_WAITING[this.options.inputBlock?.(id) ?? 'none'];
    if (why) { this.issues.set(id,{ message: why, queueItemId: action.itemId, sendNow: true }); this.publish(id,queue.snapshot(root)); }
    transport.requestIdle(id); return { status: 'done' };
   }
   if (action.kind === 'clear') {
    // WHY (live re-test): a message sent while a /clear was held went out at once into the old conversation, and the /clear
    // then never showed. The Clear is now one tracked step from the moment it is asked for; sends wait behind it (top of try).
    // WHY (review): a second /clear while the first is held or typing joins it and gets its outcome. Starting its own freeze,
    // command and typed line could type /clear twice and overwrite the first one's waiting state.
    if (b.clearRun) { log('INFO', 'ClaudeQueue', 'Clear asked for again; joining the one in progress', { sessionId: id }); return await b.clearRun; }
    const run = (async (): Promise<ConversationQueueReply> => {
     // WHY (live fault): Claude Code refuses a /clear while it is still winding down an interrupted reply, so it was never
     // cleared. After a recent Stop, wait (bounded) until the chat is verifiably idle at its prompt. Without a Stop a /clear
     // mid-reply works and must not wait.
     const afterStop = b.stoppedAt !== undefined && Date.now() - b.stoppedAt < 30000;
     log('INFO', 'ClaudeQueue', 'Clear asked for', { sessionId: id, afterStop });
     if (afterStop) { const how = await this.waitTurnOver(id); log(how === 'expired' ? 'WARN' : 'INFO', 'ClaudeQueue', how === 'expired' ? 'Clear hold expired; trying anyway' : 'Clear hold ended', { sessionId: id }); }
     b.stoppedAt = undefined;
     const c = await queue.freezeForClear(root,b.incarnation); b.clearId = c.clearId;
     await transport.revokeAndWait(id); await queue.beginClear(root,c.clearId);
     const result = await this.options.bridge.executeQueueClear(id,c.clearId);
     log('INFO', 'ClaudeQueue', 'Clear answered', { sessionId: id, status: result.status, ...(result.status === 'accepted' ? {} : { reason: 'message' in result ? result.message : undefined }) });
     if (result.status === 'accepted' && result.claudeSessionId) { await this.identityChanged(id,'clear',result.claudeSessionId); b.clearUnsure = false; return { status: 'done' }; }
     // WHY (live fault, read off Claude Code's own refusal text): after a Stop, Claude Code refuses ANY command run by the
     // helper until the person has typed something. That refusal is definite (nothing ran), and waiting or asking again can
     // never lift it. The person's /clear IS their own input, so type it into the terminal exactly as the composer's fallback
     // does, but only when the terminal is verifiably at an empty message box (nothing to glue onto, nothing to overwrite).
     if (isStoppedRefusal(result)) {
      if (await this.typeClear(id, b)) { b.clearUnsure = false; return { status: 'done' }; }
     }
     // WHY: not confirmed. Do not leave the queue frozen: the helper's next identity report settles it (see onState), and says
     // whether anything changed. Unchanged means nothing happened; changed means the clear did happen, late.
     const settled = new Promise<'same' | 'changed' | 'none'>(resolve => { b.clearSettled = resolve; setTimeout(() => resolve('none'), this.options.clearSettleMs ?? 5000).unref?.(); });
     b.unconfirmedClear = c.clearId;
     const before = b.conversationId; const how = await settled; b.clearSettled = undefined;
     // WHY: whatever the person types next was typed expecting a cleared chat; it stays Paused for them to decide.
     b.clearUnsure = how !== 'changed' && b.conversationId === before; // changed meanwhile (even late proof): nothing to hold
     return { status: 'unknown', message: 'Clear was not confirmed. Queued messages remain paused.' };
    })();
    const tracked = run.then(() => undefined, () => undefined).finally(() => { if (b.clearing === tracked) b.clearing = undefined; if (b.clearRun === run) b.clearRun = undefined; });
    b.clearing = tracked; b.clearRun = run;
    return await run;
   }
   return { status: 'rejected', message: 'Unsupported queue operation.' };
  } catch (error) { this.note(id, 'Queue action refused', error); return { status: 'rejected', message: error instanceof Error ? error.message : 'Queue action could not be confirmed.' }; }
 }
 /**
  * Types the person's /clear into the terminal and waits for Claude Code's own proof (the new conversation id, arriving through
  * identityChanged). False means it was not typed, or no proof came in time; the caller then reports it as unconfirmed.
  * WHY these checks: typing needs the idle message box (waitTurnOver reads the screen) and an EMPTY box, or the line would be
  * glued onto whatever is already there.
  */
 private async typeClear(id: string, b: Binding): Promise<boolean> {
  if (await this.waitTurnOver(id) !== 'idle') { log('WARN', 'ClaudeQueue', 'Clear not typed: terminal not at its message box', { sessionId: id }); return false; }
  if (this.options.boxDraft?.(id) !== '') { log('WARN', 'ClaudeQueue', 'Clear not typed: message box is not empty', { sessionId: id }); return false; }
  const proof = new Promise<boolean>(resolve => { b.typedClearDone = () => resolve(true); setTimeout(() => resolve(false), this.options.clearConfirmMs ?? CLEAR_CONFIRM_MS).unref?.(); });
  if (!this.options.manager.sendInput(id, '/clear\r')) { b.typedClearDone = undefined; log('WARN', 'ClaudeQueue', 'Clear not typed: terminal refused the write', { sessionId: id }); return false; }
  log('INFO', 'ClaudeQueue', 'Clear typed into the terminal', { sessionId: id });
  const ok = await proof; b.typedClearDone = undefined;
  log(ok ? 'INFO' : 'WARN', 'ClaudeQueue', ok ? 'Typed Clear confirmed' : 'Typed Clear not confirmed in time', { sessionId: id });
  return ok;
 }
 /**
  * WHY (live: Stop pressed before Claude Code produced anything): Claude Code writes no interrupt line and ends no turn; it puts the
  * sent prompt back in its message box. The chat then waited for ever and the queue waited for an empty box. A normal Stop is over
  * within a second or two, so a turn STILL reported running a few seconds after Stop is asked to settle: the helper clears the box only
  * when this turn has had no reply and the box holds exactly the text that opened it (claude-control-plugin 'settle-stop'), then the
  * chat is told it stopped exactly as a confirmed direct Stop is (stop-confirmed). Any doubt, and nothing is touched.
  */
 private settleStop(id: string, tries = 3): void {
  // WHY one chain per chat: repeated Stops used to start parallel chains of checks; a new Stop replaces the pending one.
  const pending = this.settleTimers.get(id); if (pending) clearTimeout(pending);
  const timer = setTimeout(() => { this.settleTimers.delete(id); void (async () => {
   const bridge = this.options.bridge;
   // A chat closed meanwhile (forget) has nothing left to settle.
   if (this.closed || !this.bindings.has(id)) return;
   // WHY both: the helper's turn flag can be off while the chat still shows working (live: second turn stopped before any reply), so the
   // chat's own state counts too. Every step leaves one log line (ids and words only, no chat text).
   const turnReported = !!bridge.turnActive?.(id); const working = this.options.working(id);
   log('INFO', 'ClaudeQueue', 'Stop check', { sessionId: id, turnReported, working, triesLeft: tries });
   if (!turnReported && !working) return;
   log('INFO', 'ClaudeQueue', 'Settle-stop sent to the helper', { sessionId: id });
   const answer = await bridge.settleStop(id).catch(error => { this.note(id, 'Settle-stop failed', error); return undefined; }); // WHY: a failed ask is recorded, not swallowed; the next try (or giving up) follows as before
   log('INFO', 'ClaudeQueue', 'Settle-stop answered', { sessionId: id, status: answer?.status ?? 'no-answer', ...(answer && answer.status !== 'accepted' && answer.status !== 'unavailable' ? { reason: answer.message } : {}) });
   if (answer?.status === 'accepted') {
    // WHY the helper's id first: it judged by its own last human row, and has already cleared the box and dropped its turn, so the chat must be
    // told about exactly that message (the record still refuses a mismatch). The record's id is the fallback; with neither, the chat is
    // ended by an interrupt marker instead, so it is never left "working" over an empty box.
    const userUuid = answer.settledUuid ?? this.options.turnUserUuid?.(id) ?? bridge.turnUserUuid?.(id) ?? null;
    if (!userUuid) log('WARN', 'ClaudeQueue', 'Stopped before any reply, but no message id is known: ending the chat with an interrupt marker', { sessionId: id });
    else log('INFO', 'ClaudeQueue', 'Stopped before any reply: message box cleared and chat told it stopped', { sessionId: id, from: answer.settledUuid ? 'helper' : 'record' });
    this.options.stoppedBeforeReply?.(id, userUuid);
    return;
   }
   if (tries > 1) this.settleStop(id, tries - 1);
  })(); }, this.options.settleStopMs ?? 3000);
  this.settleTimers.set(id, timer);
  timer.unref?.();
 }
 /**
  * Waits (bounded) until the chat is verifiably idle: Claude Code reports no turn, the app reads the chat as not working, and
  * the terminal is back at its message box. All three, because each alone has been seen to lag a Stop. Checked on every turn
  * report and on a short repeat.
  */
 private waitTurnOver(id: string, limitMs = 20000): Promise<'idle' | 'expired'> {
  const bridge = this.options.bridge;
  const verdict = (): 'idle' | null => chatIsIdle({ turnActive: !!bridge.turnActive?.(id), working: this.options.working(id), messageBox: this.options.inputSafe(id) }) ? 'idle' : null;
  return new Promise(resolve => {
   const first = verdict(); if (first) { resolve(first); return; }
   log('INFO', 'ClaudeQueue', 'Clear held until the interrupted reply is over', { sessionId: id });
   const finish = (how: 'idle' | 'expired') => { clearTimeout(timer); clearInterval(poll); bridge.off('state', check); resolve(how); };
   const check = () => { const v = verdict(); if (v) finish(v); };
   const timer = setTimeout(() => finish('expired'), limitMs); const poll = setInterval(check, 250); bridge.on('state', check);
  });
 }
 async forget(id: string): Promise<void> {
  const b = this.bindings.get(id); if (!b) return;
  // Per-session notes and timers end with the session, so a reopened conversation never inherits a stale "waiting" note.
  this.issues.delete(id); this.composerBusy.delete(id); this.withdrawn.delete(id); this.noted.delete(id);
  const timer = this.republishTimers.get(id); if (timer) { clearTimeout(timer); this.republishTimers.delete(id); }
  const settle = this.settleTimers.get(id); if (settle) { clearTimeout(settle); this.settleTimers.delete(id); }
  try {
   if (this.service) { const s = await this.service; await s.transport.unbind(id); if (b.queueId) {
     const r=s.queue.snapshot(b.queueId);
     // Closing a fully resolved queue can retire its old namespace; stale queueId/epoch requests cannot recreate it.
     // WHY best effort (desktop.log 2026-11-03/06 "Queue close failed: Stale send epoch"): a failed tidy-up skipped
     // close(), so the conversation stayed marked live and could not be linked again until the app restarted.
     if(!r.items.length&&!s.queue.hasWriteBarrier(b.queueId)&&(r.tombstones.length||r.cancelledCheckouts.length))await s.queue.rotateSendEpoch(b.queueId,r.sendEpoch).catch(()=>{});
     await s.queue.close(b.queueId,b.incarnation);
    } }
  } finally { if (this.bindings.get(id) === b) this.bindings.delete(id); }
 }
 async close(): Promise<void> {
  this.closed = true; this.options.bridge.off('native-ready',this.onReady); this.options.bridge.off('state',this.onState);
  for (const id of [...this.bindings.keys()]) await this.forget(id);
  if (this.service) await (await this.service).transport.close();
 }
}
