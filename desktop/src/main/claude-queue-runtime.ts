import type { ClaudeControlBridge } from './claude-control-bridge';
import type { SessionManager } from './session-manager';
import type { QueueInputBlock } from './session-screens';
import { ClaudeQueue, pauseEndsByItself } from './claude-queue';
import { ClaudeQueueStore } from './claude-queue-store';
import { retainQueueAttachments, MissingAttachment } from './claude-queue-attachments';
import { prepareClaudeQueueInput } from './claude-queue-input';
import { ClaudeQueueTransport } from './claude-queue-transport';
import type { QueueJournal } from '../shared/conversation-queue-types';
import type { ConversationQueueAction, ConversationQueueReply, QueueRefusalReason } from '../shared/conversation-queue-channel-types';
import type { SessionLiveBody } from '../shared/session-live-types';
import { log } from './logger';
import { isStoppedRefusal, chatIsIdle } from './claude-stopped-refusal';

interface Options {
 userDataRoot(): string;
 /** The other conversation ids this chat has run under on this device (it was placed under a fresh one). */
 earlierIds?(conversationId: string): string[];
 bridge: ClaudeControlBridge;
 manager: Pick<SessionManager, 'getSession' | 'sendInput' | 'queueWorkerCommand'>;
 inputSafe(sessionId: string): boolean;
 /** True when this chat may take no message (MeshService.sendHeld): a waiting one is then held, not delivered. */
 muted?(sessionId: string): boolean;
 /** Why inputSafe is false (SessionScreens.queueInputBlock), for Send now's note; absent = say nothing. */
 inputBlock?(sessionId: string): QueueInputBlock | null;
 waitInputSafe?(sessionId: string, deadline: number): Promise<boolean>;
 working(sessionId: string): boolean;
 /** What is typed in Claude Code's message box right now ('' = empty, null = unknown). */
 boxDraft?(sessionId: string): string | null;
 /** Test knob: how long a typed /clear waits for proof (default 10 s). */
 /** A Stop pressed before any reply ended the turn without a trace: the chat is told it stopped (see settleStop). */
 /** `userUuid` null: neither side knows the stopped message's id, so the chat is ended by an interrupt marker instead. */
 stoppedBeforeReply?(sessionId: string, userUuid: string | null): void;
 /** The opening user row the record holds for the turn it shows as running. */
 turnUserUuid?(sessionId: string): string | null | undefined;
 settleStopMs?: number;
 clearConfirmMs?: number;
 publish(sessionId: string, body: SessionLiveBody): void;
 noteSend(sessionId: string, sendId: string): void;
 /** The files of a message just accepted, as the paths the chat will name. */
 keepAttachments?(sessionId: string, paths: string[]): void;
}
/** How long an idle send may stay out of the strip while it is being delivered (its bubble is already drawn). */
const IMMEDIATE_HIDE_MS = 8000;
/** How long a reason to show an idle send in the strip must last before its bubble gives way. */
const REVEAL_GRACE_MS = 2000;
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
/** `seenConversationId`: the conversation the helper last reported, kept even when linking it failed, so the link can be retried. */
interface Binding { incarnation: string; conversationId?: string; seenConversationId?: string; queueId?: string; ready: Promise<void>; clearId?: string; observed?: string; clearing?: boolean; transitioning?: boolean;
 /** When Stop was last pressed in this chat. A /clear soon after it waits for Claude Code to finish handling the interrupt. */
 stoppedAt?: number;
 /** Wakes the typed /clear that is waiting for its proof. */
 typedClearDone?: () => void;
 /** Settles when the Clear being run for this chat is over (answered or failed): messages sent meanwhile wait behind it. */
 clearDone?: Promise<void> }
/** One lazy instance per runtime. No userData read/staging before final dev profile selection. */
export class ClaudeQueueRuntime {
 private service?: Promise<{ queue: ClaudeQueue; transport: ClaudeQueueTransport }>;
 private readonly bindings = new Map<string, Binding>();
 private closed = false;
 /** `sendNow`: the note says why Send now could not send yet; it is re-read on every publish (see publish). */
 private readonly issues = new Map<string,{ message: string; queueItemId?: string; sendNow?: true }>();
 private readonly composerBusy = new Set<string>();
 /** One pending Stop check per chat: a new Stop restarts it, closing the chat cancels it. */
 private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
 /** Per session: idle sends already moved to the strip (they stay there), and when a reason to move each one was first seen. */
 private readonly reveals = new Map<string, { shown: Set<string>; since: Map<string, number> }>();
 private readonly republishTimers = new Map<string, ReturnType<typeof setTimeout>>();
 private readonly onReady: (id: string, incarnation: string) => void;
 private readonly onState: (id: string, state: { claudeSessionId?: string }) => void;
 constructor(private readonly options: Options) {
  this.onReady = (id, incarnation) => {
   const previous = this.bindings.get(id);
   if (previous && previous.incarnation !== incarnation) {
    // Replace, not freeze: the helper inside Claude Code restarted. Release the old link as closing the chat would and
    // link afresh from the new helper's first state report (a conversation id seen mid-Clear may be stale).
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
    if (b.queueId && b.conversationId !== identity) {
     // Receipt of a different ID alone is NOT a Clear authorization. Freeze; the
     // authoritative lifecycle hook/our executing Clear resolves the replacement.
     const { queue } = await this.get();
     b.transitioning = true;
     await queue.freezeForClear(b.queueId, b.incarnation); return;
    }
    if (!b.queueId) await this.link(id, b, identity);
   }).catch(error => {
    // Only with a link: marking a failed FIRST link "transitioning" fails every later send. An unlinked chat is
    // retried by the next state report or send.
    if (b.queueId) b.transitioning = true;
    this.note(id, 'Queue link failed', error);
   });
  };
  options.bridge.setQueueInitializer(async () => { await this.get(); });
  options.bridge.on('native-ready', this.onReady); options.bridge.on('state', this.onState);
 }
 private get(): Promise<{ queue: ClaudeQueue; transport: ClaudeQueueTransport }> {
  this.service ??= (async () => {
   const queue = new ClaudeQueue({ storage: new ClaudeQueueStore(this.options.userDataRoot()), muted: (root, input) => [...this.bindings].some(([id,b]) => b.queueId === root && b.incarnation === input.incarnation && !!this.options.muted?.(id)), ready: (root, input) => [...this.bindings].some(([id,b]) => b.queueId === root && b.incarnation === input.incarnation && !b.transitioning && this.options.inputSafe(id)), publish: r => {
    for (const [id,b] of this.bindings) if (b.queueId === r.queueId) this.publish(id,r);
   } });
   const transport = new ClaudeQueueTransport({ queue, worker: (id,c) => this.options.manager.queueWorkerCommand(id,c), inputSafe: id => this.options.inputSafe(id), waitInputSafe: this.options.waitInputSafe,
    prepare: (p,cwd) => prepareClaudeQueueInput({text:p.originalText,attachments:p.preparedAttachments ?? p.attachments,cwd}),
    onIssue: (id,issue) => { this.issues.set(id,{ message: issue.message, ...(issue.queueItemId ? { queueItemId: issue.queueItemId } : {}) }); const root=this.bindings.get(id)?.queueId;if(root)this.publish(id,queue.snapshot(root)); },
    onComposerBusy: (id,busy) => { if (busy) this.composerBusy.add(id); else this.composerBusy.delete(id); const root=this.bindings.get(id)?.queueId;if(root)this.publish(id,queue.snapshot(root)); } });
   await queue.restore(); this.options.bridge.attachQueueTransport(transport); return { queue, transport };
  })();
  // Forget a failed start-up (e.g. a briefly locked journal) so the next chat retries.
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
  const earlier = this.options.earlierIds?.(conversationId) ?? [];
  if (earlier.length) await queue.adopt(alias, earlier.map(c => ({ provider: 'claude' as const, conversationId: c })));
  await queue.releaseStaleLive(alias, incarnation => this.releasing.has(incarnation) || [...this.bindings.values()].some(o => o !== b && !!o.queueId && o.incarnation === incarnation));
  const queueId = await queue.bind(alias, b.incarnation);
  // The chat ended while it was being linked (forget() saw no link to close): close this one instead of leaving it live.
  if (this.closed || this.bindings.get(id) !== b) { await queue.close(queueId, b.incarnation); return; }
  b.queueId = queueId; b.conversationId = conversationId; b.transitioning = false;
  // Left over from before this link: a Clear nothing is running any more, or an edit held by a chat that no longer
  // exists (its saved token is keyed by that chat id). Either one would refuse sends or the message for good.
  try {
   await queue.abandonClear(queueId);
   for (const i of queue.snapshot(queueId).items) if (i.checkout && i.checkout.sessionId !== id) await queue.cancelCheckout(queueId, i.checkout);
  } catch (error) {
   b.queueId = b.conversationId = undefined; // not linked: the next send or state report links again
   throw error;
  }
  if (this.bindings.get(id) !== b) return; // closed during the cleanup; forget() already let the queue go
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
 /** Is this message on screen as a sent bubble, not a row in the strip? (IMMEDIATE_HIDE_MS still applies on top.) */
 private asBubble(id: string, i: QueueJournal['items'][number]): boolean {
  // A send waiting on text in the terminal's box shows at once, with its note, rather than as a bubble that looks sent.
  return !!i.immediate && !this.reveals.get(id)?.shown.has(i.queueItemId) && !this.composerBusy.has(id) && (i.status === 'delivering' || (i.status === 'waiting' && !this.options.working(id) && this.options.inputSafe(id)));
 }
 /**
  * The message just sent (still a bubble), which a Stop must not let go out after all. It stays in the queue, held, until
  * the screen that sent it has put the words in its box and removed it (state/take-back.ts).
  * WHY not hand the words back in Stop's reply (review F1): a watcher gives up after 8 s and a phone can drop, and then
  * the words existed nowhere.
  */
 private justSent(id: string, r: QueueJournal): string[] {
  return r.items.filter(i => this.asBubble(id, i) && Date.now() - i.timestamp < IMMEDIATE_HIDE_MS).map(i => i.queueItemId);
 }
 private publish(id: string, r: QueueJournal): void {
  const now = Date.now();
  // A problem belongs to one message; once that message has left the queue, its note goes too.
  const issue = this.issues.get(id);
  if (issue?.queueItemId && !r.items.some(i => i.queueItemId === issue.queueItemId)) this.issues.delete(id);
  // A Send now reason can lift without the message leaving (a question answered mid-turn), so re-read it each publish.
  else if (issue?.sendNow) { const live = SEND_NOW_WAITING[this.options.inputBlock?.(id) ?? 'none']; if (live) issue.message = live; else this.issues.delete(id); }
  let nextReveal = Infinity;
  // An idle send hides behind its chat bubble, capped at IMMEDIATE_HIDE_MS so a stall never looks sent.
  // Busy readings flicker while it is typed, so a reason must last REVEAL_GRACE_MS (unless it cannot clear itself),
  // and once a send is in the strip it stays there.
  let rv = this.reveals.get(id); if (!rv) { rv = { shown: new Set(), since: new Map() }; this.reveals.set(id, rv); }
  const live = new Set(r.items.map(i => i.queueItemId));
  for (const k of rv.shown) if (!live.has(k)) rv.shown.delete(k);
  for (const k of rv.since.keys()) if (!live.has(k)) rv.since.delete(k);
  const reveals = rv;
  const held = (i: QueueJournal['items'][number]) => !!i.held;
  const hidden = (i: QueueJournal['items'][number]) => {
   if (held(i) || !i.immediate || reveals.shown.has(i.queueItemId)) return false;
   const left = i.timestamp + IMMEDIATE_HIDE_MS - now;
   if (left <= 0) return false;
   const ready = i.status === 'delivering' || (i.status === 'waiting' && !this.options.working(id) && this.options.inputSafe(id));
   // A send waiting on text in the terminal's box (or on a question) shows at once, with its note, rather than as a bubble that looks sent.
   const lasting = this.composerBusy.has(id) || (i.status === 'waiting' && this.options.inputBlock?.(id) === 'question');
   if (!ready || lasting) {
    if (lasting || i.status !== 'waiting') return false;
    const since = reveals.since.get(i.queueItemId) ?? now; reveals.since.set(i.queueItemId, since);
    const graceLeft = since + REVEAL_GRACE_MS - now;
    if (graceLeft <= 0) return false;
    nextReveal = Math.min(nextReveal, graceLeft, left); return true;
   }
   reveals.since.delete(i.queueItemId);
   nextReveal = Math.min(nextReveal, left); return true;
  };
  const visible = r.items.filter(i => !i.attempt?.receipt && !hidden(i));
  for (const i of visible) if (i.immediate) reveals.shown.add(i.queueItemId);
  // Sends Claude Code has, or is being given, that the strip does not list: a screen whose strip row just left shows the
  // message in the chat at once, instead of nothing until Claude Code records it.
  const shownIds = new Set(visible.map(i => i.queueItemId));
  const sending = r.items.filter(i => !shownIds.has(i.queueItemId) && (i.attempt?.receipt || i.status === 'delivering' || i.immediate)).map(i => i.sendId);
  const firstWaiting = visible.find(i => i.status === 'waiting' && !held(i) && (!r.paused || i.pauseBypass));
  const noticeOf = (i: QueueJournal['items'][number]): string | undefined => {
   const current = this.issues.get(id);
   // Text left in the terminal's own box is the more useful thing to say than a Send now reason.
   if (current && !(current.sendNow && this.composerBusy.has(id)) && (current.queueItemId ? current.queueItemId === i.queueItemId : i === visible[0])) return current.message;
   if (this.composerBusy.has(id) && i === firstWaiting) return 'Waiting for the message box in the terminal to be empty.';
   return undefined;
  };
  this.options.publish(id, { kind: 'queue', queueIdentity: { queueId: r.queueId, sendEpoch: r.sendEpoch }, paused: r.paused,
   queue: visible.map(i => { const notice = noticeOf(i); return { queueId: i.queueItemId, content: i.displayContent, timestamp: i.timestamp, sendId: i.sendId, sendEpoch: i.sendEpoch, attachments: [...i.attachments], status: i.status, editing: !!i.checkout, paused: held(i) || (r.paused && !i.pauseBypass), ...(!held(i) && pauseEndsByItself(r, i) ? { resumes: true as const } : {}), ...(held(i) && i.status === 'waiting' ? { held: true as const, ...(i.stopped ? { takenBack: true as const } : {}) } : {}), ...(notice ? { notice } : {}) }; }),
   // Which transcript line each recent send became, so every screen can show what the person typed instead of the
   // text the queue gave Claude Code, and confirm the sender's instant bubble by identity rather than by wording.
   // WHY (run 19: the last gap of the lost late message): an item handed to Claude is hidden from `queue` above until its transcript line arrives, so the move could see an empty queue in that gap; these two numbers count every item still unconfirmed.
   pending: { waiting: r.items.filter(i => i.status === 'waiting' && !held(i)).length, delivered: r.items.filter(i => i.status !== 'waiting').length },
   bound: r.tombstones.filter(t => t.reason === 'confirmed' && t.transcriptUuid).slice(-BOUND_SENDS).map(t => ({ sendId: t.sendId, uuid: t.transcriptUuid! })), sending });
  const pending = this.republishTimers.get(id); if (pending) { clearTimeout(pending); this.republishTimers.delete(id); }
  if (nextReveal !== Infinity) {
   const timer = setTimeout(() => { this.republishTimers.delete(id); const root = this.bindings.get(id)?.queueId; if (root && this.service) void this.service.then(s => this.publish(id, s.queue.snapshot(root))).catch(() => {}); }, nextReveal + 50);
   timer.unref?.(); this.republishTimers.set(id, timer);
  }
 }
 /** Wake only after authoritative parsed terminal changes/reconnect, never from a guessed timer. */
 wake(id: string): void {
  if (!this.service) return;
  void this.service.then(s => {
   // WHY the early return: this runs for every chunk of terminal output, and each wake is a round trip through Claude Code.
   if (!this.issues.get(id)?.sendNow && !s.transport.wakeMatters(id)) return;
   if (!this.options.inputSafe(id)) return;
   // The input just became safe: a Send now note naming what blocked it is stale now (publish drops it).
   const root = this.bindings.get(id)?.queueId;
   if (this.issues.get(id)?.sendNow && root) this.publish(id, s.queue.snapshot(root));
   s.transport.requestIdle(id);
  }).catch(() => {});
 }
 async identityChanged(id: string, source: string, conversationId: string): Promise<void> {
  const b = this.bindings.get(id); if (!b) return;
  // Hooks, Clear receipts and raw state share this chain: checking identity
  // outside it lets a duplicate freeze AGAIN after the first durable rebind.
  const transition = b.ready.then(async () => {
   if (this.closed || this.bindings.get(id) !== b || !b.queueId) return;
   const s = await this.get();
   if (b.conversationId === conversationId) return;
   b.transitioning = true;
   // A Clear left half-done by an earlier failure cannot be begun again; start a fresh one.
   if (!b.clearing) await s.queue.abandonClear(b.queueId);
   const c = await s.queue.freezeForClear(b.queueId, b.incarnation); await s.transport.revoke(id);
   // Rebind on an outside change too (/clear or /resume in the terminal): staying frozen refuses
   // every later send. rebindAfterClear leaves retained messages paused, so nothing auto-delivers
   // into the new conversation.
   const ours = source === 'clear' && !!b.clearId && b.clearId === c.clearId;
   if (!ours) {
    // Our own Clear is mid-flight: its receipt rebinds. If none confirms it, the change seen here is applied after.
    if (b.clearId) { b.observed = conversationId; return; }
    await s.queue.beginClear(b.queueId, c.clearId); // throws (stays frozen) only while a delivery is unresolved
   }
   await s.queue.rebindAfterClear(b.queueId, c.clearId, { provider: 'claude', conversationId }, b.incarnation);
   s.transport.rebind(id, { queueId: b.queueId, incarnation: b.incarnation, alias: { provider: 'claude', conversationId }, cwd: this.options.manager.getSession(id)?.cwd ?? '' });
   b.conversationId = conversationId; b.transitioning = false; b.clearId = b.observed = undefined; b.typedClearDone?.();
  });
  b.ready = transition.catch(() => { b.transitioning = true; });
  await transition;
 }
 async action(id: string, action: ConversationQueueAction): Promise<ConversationQueueReply> {
  const b = this.bindings.get(id);
  // WHY before everything, the missing link included: until its first hook Claude Code may be on a start question, and "unavailable" sends the words
  // to the terminal, which types them into it. `starting` makes the sender hold them and ask again.
  if ((action.kind === 'identity' || action.kind === 'enqueue') && !this.closed && this.options.manager.getSession?.(id)?.awaitingStart) return { status: 'rejected', message: 'Claude Code is still starting.', retryable: true, starting: true };
  if (action.kind === 'stop' && !this.closed && this.options.manager.getSession(id)) {
   // WHY: deliberate cancellation must not wait for bridge health, binding IO or cleanup replies.
   this.options.manager.sendInput(id,'\x1b');
   // WHY: remember the interrupt so a /clear typed right after it waits for Claude Code to finish handling it (see 'clear').
   // Whatever the helper's last turn report said: it can lag the Stop (live re-test: it said "no turn" with the reply still streaming).
   if (b) { b.stoppedAt = Date.now(); log('INFO', 'ClaudeQueue', 'Stop noted', { sessionId: id }); this.settleStop(id); }
   if(b)void b.ready.then(async()=>{const s=await this.get();const revoke=s.transport.revoke(id).catch(()=>{});if(b.queueId)await s.queue.stop(b.queueId,b.incarnation,this.justSent(id,s.queue.snapshot(b.queueId)));await revoke;}).catch(()=>{});
   return {status:'done'};
  }
  // WHY two answers: "unavailable" lets the sender type into the terminal (no helper link), which is wrong once the session is gone.
  if (!b) return this.options.manager.getSession && !this.options.manager.getSession(id) ? { status: 'rejected', message: 'The chat has ended.' } : {status:'unavailable'};
  if (this.closed || !this.options.bridge.isReady(id)) { this.note(id, 'Claude Code helper not answering'); return { status: 'unknown', message: 'The queue connection is no longer ready. Check the conversation before sending again.', retryable: !this.closed }; }
  try {
   // WHY: a message (or Send now) sent while a /clear is pending must be delivered AFTER it, into the new conversation, never ahead of it.
   if (b.clearDone && (action.kind === 'enqueue' || action.kind === 'send-now')) await b.clearDone;
   await b.ready;
   // A send retries a failed first link: the helper's next state report only comes after a turn, which needs the link.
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
   // Lets a phone that lost a send's answer ask whether it was accepted (items and tombstones are durable,
   // keyed by sendId). Read-only: nothing is resent.
   if (action.kind === 'lookup') {
    if (action.queueId !== root) return { status: 'unknown', message: 'Conversation identity changed.' };
    const found = snapshot.items.some(i => i.sendId === action.sendId) || snapshot.tombstones.some(t => t.sendId === action.sendId);
    return { status: 'lookup', identity, found };
   }
   if (action.kind === 'enqueue') {
    if (action.queueId !== root || b.transitioning) throw Error('Conversation identity changed. Review the message before sending again.');
    const result = await queue.enqueue(root, action.payload,async p=>{ const kept = await retainQueueAttachments(this.options.userDataRoot(),root,p.attachments); if (kept.length) this.options.keepAttachments?.(id, kept); return kept; }, !this.options.working(id) && this.options.inputSafe(id) && !queue.hasWriteBarrier(root)); this.options.noteSend(id,action.payload.sendId); transport.requestIdle(id);
    return { status: 'queued', identity, itemId: result.item.queueItemId, sendId: action.payload.sendId };
   }
   if (action.kind === 'dismiss') {
    const dismissed = queue.snapshot(root).items.find(i => i.queueItemId === action.itemId);
    await transport.dismiss(id, action.itemId); this.issues.delete(id); this.publish(id, queue.snapshot(root));
    // Dismissing the message that paused a running queue lifts that pause (ClaudeQueue.releaseCause), so wake it.
    // A queue paused for another reason ignores this.
    transport.requestIdle(id);
    // The words go back to the person's message box (only an empty one; the screen decides), so dismissing loses nothing.
    return { status: 'done', ...(dismissed ? { restore: { text: dismissed.originalText, attachments: [...dismissed.attachments] } } : {}) };
   }
   if (action.kind === 'remove') { await queue.remove(root, action.itemId); return { status: 'done' }; }
   if (action.kind === 'checkout') return { status: 'reserved', item: await queue.checkout(root, action.itemId, action.token) };
   if (action.kind === 'ack') { await queue.ackCheckout(root, action.token); return { status: 'done' }; }
   if (action.kind === 'cancel') { await queue.cancelCheckout(root, action.token); return { status: 'done' }; }
   if (action.kind === 'send-now') {
    const selected=queue.snapshot(root).items.find(i=>i.queueItemId===action.itemId);
    if(selected?.status==='uncertain'&&selected.attempt){const confirmed=await transport.reconcile(id,selected.attempt.attemptId);if(confirmed){this.issues.delete(id);this.publish(id,queue.snapshot(root));}return confirmed?{status:'done'}:{status:'unknown',message:'Delivery remains unconfirmed after restart. Review the original conversation '+selected.attempt.alias.conversationId+'. The saved message has not been resent.'};}
    this.issues.delete(id);
    // Interrupt promptly once, but do not reorder/resume until native composer cleanup is classified.
    const cleanup=transport.revokeAndWait(id);
    if(this.options.working(id))this.options.manager.sendInput(id,'\x1b');
    await cleanup;
    await queue.prioritize(root,action.itemId,b.incarnation,false);
    // Say on the message why it still waits, or Send now looks broken. A passing reason (bytes mid-parse) says nothing.
    const why = SEND_NOW_WAITING[this.options.inputBlock?.(id) ?? 'none'];
    if (why) { this.issues.set(id,{ message: why, queueItemId: action.itemId, sendNow: true }); this.publish(id,queue.snapshot(root)); }
    transport.requestIdle(id); return { status: 'done' };
   }
   if (action.kind === 'clear') {
    if (b.clearing) return { status: 'rejected', message: 'Clear is already running.' };
    b.clearing = true;
    // WHY (live re-test): a message sent while a /clear was waiting after a Stop went out at once into the old conversation, and the /clear then never showed. Sends wait behind it (top of try).
    let over!: () => void; b.clearDone = new Promise<void>(resolve => { over = resolve; });
    try {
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
     if (result.status === 'accepted' && result.claudeSessionId) { await this.identityChanged(id,'clear',result.claudeSessionId); return { status: 'done' }; }
     // WHY (live fault, read off Claude Code's own refusal text): after a Stop, Claude Code refuses ANY command run by the
     // helper until the person has typed something. That refusal is definite (nothing ran), and waiting or asking again can
     // never lift it. The person's /clear IS their own input, so type it into the terminal exactly as the composer's fallback
     // does, but only when the terminal is verifiably at an empty message box (nothing to glue onto, nothing to overwrite).
     if (isStoppedRefusal(result) && await this.typeClear(id, b)) return { status: 'done' };
     return { status: 'unknown', message: 'Clear was not confirmed. Queued messages remain paused.' };
    } finally {
     // Unconfirmed or failed: drop the freeze, or every later send is refused. Messages stay paused. On b.ready,
     // because the clear hook may still be rebinding there, and it needs the pending Clear to finish.
     const cleanup = b.ready.then(async () => {
      b.clearing = false; // not sooner: a rebind still queued ahead must not drop this Clear itself
      if (b.clearId) { b.clearId = undefined; await queue.abandonClear(root); }
     });
     b.ready = cleanup.catch(error => this.note(id, 'Unconfirmed Clear not dropped', error));
     await cleanup.finally(() => { b.clearDone = undefined; over(); });
     if (b.observed) await this.identityChanged(id,'resume',b.observed).catch(error => this.note(id, 'Conversation change not applied', error));
    }
   }
   return { status: 'rejected', message: 'Unsupported queue operation.' };
  } catch (error) {
   this.note(id, 'Queue action refused', error);
   const reason = (error as { reason?: QueueRefusalReason } | null)?.reason;
   return { status: 'rejected', message: error instanceof Error ? error.message : 'Queue action could not be confirmed.', ...(reason ? { reason } : {}), ...(error instanceof MissingAttachment ? { missingFile: error.missingFile } : {}) };
  }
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
 /** Mark this session's waiting messages "not sent". Nothing to do without a queue. */
 /** Kept messages of conversations that run nowhere on this device. */
 async unsent(conversationIds: string[]): Promise<{ id: string; content: string; text: string; attachments: string[]; timestamp: number; uncertain?: true }[]> {
  const { queue } = await this.get();
  return conversationIds.flatMap(conversationId => queue.keptFor({ provider: 'claude', conversationId }))
   .map(i => ({ id: i.queueItemId, content: i.displayContent, text: i.originalText, attachments: [...i.attachments], timestamp: i.timestamp, ...(i.status === 'waiting' ? {} : { uncertain: true as const }) }));
 }
 async dropUnsent(conversationIds: string[], itemId: string): Promise<void> {
  const { queue } = await this.get();
  for (const conversationId of conversationIds) await queue.dropTaken({ provider: 'claude', conversationId }, itemId);
 }
 async takeIn(conversationId: string, rows: Parameters<import('./claude-queue').ClaudeQueue['takeIn']>[1]): Promise<void> {
  const { queue } = await this.get();
  await queue.takeIn({ provider: 'claude', conversationId }, rows);
 }
 async pause(id: string): Promise<string[]> {
  const b = this.bindings.get(id); if (!b?.queueId || !this.service) return [];
  return (await this.service).queue.pause(b.queueId);
 }
 async resume(id: string, ids: string[]): Promise<void> {
  if (!this.service) return;
  const s = await this.service; const root = this.bindings.get(id)?.queueId;
  if (root) s.queue.stopPausing(root);
  await s.queue.unpause(ids);
  s.transport.requestIdle(id);
 }
 async hold(id: string): Promise<void> {
  const b = this.bindings.get(id); if (!b?.queueId || !this.service) return;
  await (await this.service).queue.holdAll(b.queueId);
 }
 async forget(id: string): Promise<void> {
  const b = this.bindings.get(id); if (!b) return;
  // Per-session notes and timers end with the session, so a reopened conversation never inherits a stale "waiting" note.
  this.issues.delete(id); this.composerBusy.delete(id); this.noted.delete(id); this.reveals.delete(id);
  const timer = this.republishTimers.get(id); if (timer) { clearTimeout(timer); this.republishTimers.delete(id); }
  const settle = this.settleTimers.get(id); if (settle) { clearTimeout(settle); this.settleTimers.delete(id); }
  try {
   if (this.service) { const s = await this.service; if (b.queueId) s.queue.stopPausing(b.queueId); await s.transport.unbind(id); if (b.queueId) {
     const r=s.queue.snapshot(b.queueId);
     // Closing a fully resolved queue can retire its old namespace; stale queueId/epoch requests cannot recreate it.
     // Best effort: a failed tidy-up must not skip close(), or the conversation stays marked live and cannot be relinked.
     if(!r.items.length&&!s.queue.hasWriteBarrier(b.queueId)&&(r.tombstones.length||r.cancelledCheckouts.length))await s.queue.rotateSendEpoch(b.queueId,r.sendEpoch).catch(()=>{});
     await s.queue.close(b.queueId,b.incarnation);
    } }
  } finally { if (this.bindings.get(id) === b) this.bindings.delete(id); }
 }
 async close(): Promise<void> {
  this.closed = true; this.options.bridge.off('native-ready',this.onReady); this.options.bridge.off('state',this.onState);
  // One chat's queue already let go by its own exit must not stop the rest of quit's cleanup.
  for (const id of [...this.bindings.keys()]) await this.forget(id).catch(error => log('INFO', 'ClaudeQueue', 'Queue already closed', { sessionId: id, error: String(error) }));
  if (this.service) await (await this.service).transport.close();
 }
}
