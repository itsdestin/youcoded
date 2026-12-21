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

interface Options {
 userDataRoot(): string;
 bridge: ClaudeControlBridge;
 manager: Pick<SessionManager, 'getSession' | 'sendInput' | 'queueWorkerCommand'>;
 inputSafe(sessionId: string): boolean;
 /** Why inputSafe is false (SessionScreens.queueInputBlock), for Send now's note; absent = say nothing. */
 inputBlock?(sessionId: string): QueueInputBlock | null;
 waitInputSafe?(sessionId: string, deadline: number): Promise<boolean>;
 working(sessionId: string): boolean;
 publish(sessionId: string, body: SessionLiveBody): void;
 noteSend(sessionId: string, sendId: string): void;
}
/** How long an idle send may stay out of the strip while it is being delivered (its bubble is already drawn). */
const IMMEDIATE_HIDE_MS = 8000;
/** How long a reason to show an idle send in the strip must last before its bubble gives way (card #354). */
const REVEAL_GRACE_MS = 2000;
/** What a queued message says after Send now could not send it yet, by the reason the screen check gave. */
const SEND_NOW_WAITING: Record<QueueInputBlock | 'none', string | undefined> = {
 none: undefined,
 updating: undefined,
 'no-terminal': 'Waiting for Claude Code to be ready.',
 question: 'Waiting for your answer to the question in this chat.',
 screen: 'Waiting — something in the terminal has the keyboard. Open the terminal to see it.',
};
/** Recent confirmed sends whose transcript identity is republished with every queue snapshot. */
const BOUND_SENDS = 16;
/** `seenConversationId`: the conversation the helper last reported, kept even when linking it failed, so the link can be retried. */
interface Binding { incarnation: string; conversationId?: string; seenConversationId?: string; queueId?: string; ready: Promise<void>; clearId?: string; observed?: string; clearing?: boolean; transitioning?: boolean }
/** One lazy instance per runtime. No userData read/staging before final dev profile selection. */
export class ClaudeQueueRuntime {
 private service?: Promise<{ queue: ClaudeQueue; transport: ClaudeQueueTransport }>;
 private readonly bindings = new Map<string, Binding>();
 private closed = false;
 /** `sendNow`: the note says why Send now could not send yet; it is re-read on every publish (see publish). */
 private readonly issues = new Map<string,{ message: string; queueItemId?: string; sendNow?: true }>();
 private readonly composerBusy = new Set<string>();
 /** Per session: idle sends already moved to the strip (they stay there), and when a reason to move each one was first seen. */
 private readonly reveals = new Map<string, { shown: Set<string>; since: Map<string, number> }>();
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
  // WHY steady (card #354, Destin 2026-12-13: the message "rubberbands between message box/queue/send"): the busy and
  // input-safe readings can flip for a moment while a send is typed in, and each flip used to move the bubble into the strip
  // and back out. Now a reason to show an idle send in the strip must last REVEAL_GRACE_MS, unless it is one that will not
  // clear by itself (text left in the terminal's box, a question waiting); and once a send is in the strip it stays there
  // until it is delivered, never hopping back to a hidden bubble.
  let rv = this.reveals.get(id); if (!rv) { rv = { shown: new Set(), since: new Map() }; this.reveals.set(id, rv); }
  const live = new Set(r.items.map(i => i.queueItemId));
  for (const k of rv.shown) if (!live.has(k)) rv.shown.delete(k);
  for (const k of rv.since.keys()) if (!live.has(k)) rv.since.delete(k);
  const reveals = rv;
  const hidden = (i: QueueJournal['items'][number]) => {
   if (!i.immediate || reveals.shown.has(i.queueItemId)) return false;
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
  // message in the chat at once, instead of nothing until Claude Code records it (card #354: "it just disappears entirely").
  const shownIds = new Set(visible.map(i => i.queueItemId));
  const sending = r.items.filter(i => !shownIds.has(i.queueItemId) && (i.attempt?.receipt || i.status === 'delivering' || i.immediate)).map(i => i.sendId);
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
   bound: r.tombstones.filter(t => t.reason === 'confirmed' && t.transcriptUuid).slice(-BOUND_SENDS).map(t => ({ sendId: t.sendId, uuid: t.transcriptUuid! })), sending });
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
   // A Clear left half-done by an earlier failure cannot be begun again; start a fresh one.
   if (!b.clearing) await s.queue.abandonClear(b.queueId);
   const c = await s.queue.freezeForClear(b.queueId, b.incarnation); await s.transport.revoke(id);
   // WHY rebind on an outside change too (plan "Yes, clear context", /clear or /resume typed in
   // the terminal): staying frozen refused EVERY later send in the session with "Conversation
   // identity changed" until it was reopened. The hook gate upstream already refuses foreign
   // remaps, and rebindAfterClear leaves retained messages paused — they never auto-deliver into
   // the new conversation; only new sends (pauseBypass) and a deliberate Send now go through.
   const ours = source === 'clear' && !!b.clearId && b.clearId === c.clearId;
   if (!ours) {
    // Our own Clear is mid-flight: its receipt rebinds. If none confirms it, the change seen here is applied after.
    if (b.clearId) { b.observed = conversationId; return; }
    await s.queue.beginClear(b.queueId, c.clearId); // throws (stays frozen) only while a delivery is unresolved
   }
   await s.queue.rebindAfterClear(b.queueId, c.clearId, { provider: 'claude', conversationId }, b.incarnation);
   s.transport.rebind(id, { queueId: b.queueId, incarnation: b.incarnation, alias: { provider: 'claude', conversationId }, cwd: this.options.manager.getSession(id)?.cwd ?? '' });
   b.conversationId = conversationId; b.transitioning = false; b.clearId = b.observed = undefined;
  });
  b.ready = transition.catch(() => { b.transitioning = true; });
  await transition;
 }
 async action(id: string, action: ConversationQueueAction): Promise<ConversationQueueReply> {
  const b = this.bindings.get(id);
  if (action.kind === 'stop' && !this.closed && this.options.manager.getSession(id)) {
   // WHY: deliberate cancellation must not wait for bridge health, binding IO or cleanup replies.
   this.options.manager.sendInput(id,'\x1b');
   if(b)void b.ready.then(async()=>{const s=await this.get();const revoke=s.transport.revoke(id).catch(()=>{});if(b.queueId)await s.queue.stop(b.queueId,b.incarnation);await revoke;}).catch(()=>{});
   return {status:'done'};
  }
  if (!b) return {status:'unavailable'};
  if (this.closed || !this.options.bridge.isReady(id)) { this.note(id, 'Claude Code helper not answering'); return { status: 'unknown', message: 'The queue connection is no longer ready. Check the conversation before sending again.', retryable: !this.closed }; }
  try {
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
    const result = await queue.enqueue(root, action.payload,p=>retainQueueAttachments(this.options.userDataRoot(),root,p.attachments), !this.options.working(id) && this.options.inputSafe(id) && !queue.hasWriteBarrier(root)); this.options.noteSend(id,action.payload.sendId); transport.requestIdle(id);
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
    if (b.clearing) return { status: 'rejected', message: 'Clear is already running.' };
    b.clearing = true;
    try {
     const c = await queue.freezeForClear(root,b.incarnation); b.clearId = c.clearId;
     await transport.revokeAndWait(id); await queue.beginClear(root,c.clearId);
     const result = await this.options.bridge.executeQueueClear(id,c.clearId);
     if (result.status !== 'accepted' || !result.claudeSessionId) return { status: 'unknown', message: 'Clear was not confirmed. Queued messages remain paused.' };
     await this.identityChanged(id,'clear',result.claudeSessionId); return { status: 'done' };
    } finally {
     // Unconfirmed or failed: drop the freeze, or every later send is refused. Messages stay paused. On b.ready,
     // because the clear hook may still be rebinding there, and it needs the pending Clear to finish.
     const cleanup = b.ready.then(async () => {
      b.clearing = false; // not sooner: a rebind still queued ahead must not drop this Clear itself
      if (b.clearId) { b.clearId = undefined; await queue.abandonClear(root); }
     });
     b.ready = cleanup.catch(error => this.note(id, 'Unconfirmed Clear not dropped', error));
     await cleanup;
     if (b.observed) await this.identityChanged(id,'resume',b.observed).catch(error => this.note(id, 'Conversation change not applied', error));
    }
   }
   return { status: 'rejected', message: 'Unsupported queue operation.' };
  } catch (error) { this.note(id, 'Queue action refused', error); return { status: 'rejected', message: error instanceof Error ? error.message : 'Queue action could not be confirmed.' }; }
 }
 async forget(id: string): Promise<void> {
  const b = this.bindings.get(id); if (!b) return;
  // Per-session notes and timers end with the session, so a reopened conversation never inherits a stale "waiting" note.
  this.issues.delete(id); this.composerBusy.delete(id); this.noted.delete(id); this.reveals.delete(id);
  const timer = this.republishTimers.get(id); if (timer) { clearTimeout(timer); this.republishTimers.delete(id); }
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
