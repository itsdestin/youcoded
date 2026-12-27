import { z } from 'zod';
import { IPC } from '../../shared/backend-contract';
import { defineChannel } from './channel-def';
import { sessionOpsWhenReady } from './session';
import { ifWatched, movingWords } from './watched';
import type { ConversationQueueAction, ConversationQueueReply } from '../../shared/conversation-queue-channel-types';
const id = z.string().min(1).max(256).refine(s => !/[\x00-\x1f]/.test(s));
const token = z.object({ checkoutId: id, sessionId: id, draftRevision: z.number().int().nonnegative().safe(), sendEpoch: z.string().uuid().optional() }).strict();
const payload = z.object({ sendEpoch: z.string().uuid(), sendId: z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/), originalText: z.string().max(262144), displayContent: z.string().max(262144), attachments: z.array(z.string().min(1).max(4096)).max(32) }).strict();
const request = z.object({ sessionId: id, action: z.discriminatedUnion('kind', [
 z.object({ kind: z.literal('identity') }).strict(), z.object({ kind: z.literal('enqueue'), queueId: z.string().uuid(), payload }).strict(),
 z.object({ kind: z.enum(['remove','send-now','dismiss']), itemId: id }).strict(), z.object({ kind: z.literal('checkout'), itemId: id, token }).strict(),
 z.object({ kind: z.enum(['ack','cancel']), token }).strict(), z.object({ kind: z.enum(['stop','clear']) }).strict(),
 z.object({ kind: z.literal('lookup'), queueId: z.string().uuid(), sendId: payload.shape.sendId }).strict(),
]) }).strict();
// Destin, watching deck W-13, 2026-12-07: full parity. peerAllowed: a paired device watching this chat may send, stop, remove / send-now and edit a waiting message here, as a closed call (mesh/watch/policy.ts) whose session id the host fills in.
// The actions that change what a moving chat does next: a new message, and clear, send-now and remove (send-now would start a reply while the move is deciding).
const HELD_WHILE_MOVING = new Set(['enqueue', 'clear', 'send-now', 'remove']);
export const queueChannels = [defineChannel({ name: IPC.SESSION_QUEUE_ACTION, kind: 'handle', peerAllowed: true, scope: 'session',
  personSaid: (p) => p?.action?.kind === 'enqueue',
 // A watched chat: the whole action goes to the device running it. This device has no session of that id, so the local queue would answer "unavailable" and the screen would type into a terminal that does not exist.
 watched: (value) => { const p = request.safeParse(value); return p.success ? ifWatched(p.data.sessionId, (w, id) => w.queueAction(id, p.data.action as ConversationQueueAction)) : undefined; },
 // retryable: the text stays in the box
 holdWhileMoving: { when: (value) => { const p = request.safeParse(value); return p.success && HELD_WHILE_MOVING.has(p.data.action.kind); },
 // WHY removing is allowed in a chat that waits for "Continue here": words taken back into the box must not also stay in the list
 alsoWhenClosed: (value) => { const p = request.safeParse(value); return p.success && p.data.action.kind === 'remove'; }, answer: (to) => ({ status: 'rejected' as const, message: movingWords(to), retryable: true, ...(to.why === 'moving' ? { heldFor: to.to } : {}), ...(to.why === 'update' ? { notSent: { reason: 'update-needed', keepText: true as const } } : {}) }) },
 handler: async (value,ctx): Promise<ConversationQueueReply> => {
 const parsed = request.safeParse(value);
 if (!parsed.success) {
  const tooMany = parsed.error.issues.some(i => i.code === 'too_big' && i.path.at(-1) === 'attachments');
  return { status: 'rejected', message: 'Invalid queue action.', ...(tooMany ? { reason: 'too-many-files' as const } : {}) };
 }
 const { sessionId, action } = parsed.data;
 // WHY registered HERE, before the first wait (run 19, the 0.1 s lost message): the hold check above passed, but a queued send does its disk work and is only counted as taken when that finishes. A move asking "is anything on its way in" in
 // between saw nothing, sealed, and ended the session; the message was then accepted by a session that no longer existed. Now the move sees it and waits.
 const sendOver = action.kind === 'enqueue' || action.kind === 'send-now' ? ctx.runtime?.records?.beginSend?.(sessionId) : undefined;
 try {
 const ops = await sessionOpsWhenReady(ctx);
 // WHY (reviewer item 2): a talk-only chat has no way to start a new Claude Code conversation (/clear, or a queued /clear or /resume line). Rejected, so the screen's own "did not go through" notice answers.
 const typed = action.kind === 'enqueue' ? action.payload.originalText : action.kind === 'clear' ? '/clear' : null;
 if (typed !== null && ops.sessionManager.talkOnlyBlocks?.(sessionId, typed)) return { status: 'rejected', message: 'This command is not available in this chat.' };
 // A message sent or a Stop is the person taking the chat back from "continue when it resets".
 if (action.kind === 'enqueue' || action.kind === 'stop' || action.kind === 'clear') ops.limitResume?.noteTyped(sessionId);
 if (ops.sessionManager.getSession(sessionId)?.provider === 'native') {
  // WHY delegate unchanged: the native host already owns its FIFO and interruption semantics.
  if (action.kind === 'remove' || action.kind === 'send-now') {
   const result = action.kind === 'remove' ? ops.nativeHost.removeQueued(sessionId,action.itemId) : ops.nativeHost.sendQueuedNow(sessionId,action.itemId);
   return result ? { status: 'done' } : { status: 'rejected', message: 'This message is no longer waiting.' };
  }
  return { status: 'unavailable' };
 }
 // Explicit Claude test: any other non-native session (Antigravity) must not reach Claude Code's durable
 // queue. An unknown session falls through; the queue itself decides.
 const provider = ops.sessionManager.getSession(sessionId)?.provider;
 if (provider !== undefined && provider !== 'claude') return { status: 'unavailable' };
 return ops.queueAction ? await ops.queueAction(sessionId,action as ConversationQueueAction) : { status: 'unavailable' };
 } finally { sendOver?.(); }
} })];
