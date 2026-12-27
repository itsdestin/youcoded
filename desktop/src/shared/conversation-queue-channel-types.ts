import type { QueueCheckout, QueueItem, QueuePayload } from './conversation-queue-types';

interface ConversationQueueIdentity { queueId: string; sendEpoch: string }
export type ConversationQueueAction =
  | { kind: 'identity' }
  | { kind: 'enqueue'; queueId: string; payload: QueuePayload }
  | { kind: 'remove' | 'dismiss'; itemId: string }
  | { kind: 'send-now'; itemId: string }
  | { kind: 'checkout'; itemId: string; token: QueueCheckout }
  | { kind: 'ack' | 'cancel'; token: QueueCheckout }
  | { kind: 'stop' | 'clear' }
  // Did this queue ever accept this send? Asked for a saved send whose answer was lost (submit-outgoing.ts settleSavedQueueSend).
  | { kind: 'lookup'; queueId: string; sendId: string };
export type QueueRefusalReason = 'too-many-files' | 'file-too-large' | 'file-unreadable' | 'not-waiting';
export type ConversationQueueReply =
  | { status: 'unavailable' }
  | { status: 'identity'; identity: ConversationQueueIdentity }
  | { status: 'queued'; identity: ConversationQueueIdentity; itemId: string; sendId: string; /** watching only: the running device had already taken this message */ duplicate?: true }
  | { status: 'reserved'; item: QueueItem }
  | { status: 'lookup'; identity: ConversationQueueIdentity; found: boolean }
  | { status: 'done'; /** Dismiss: the words to put back in the dismissing screen's empty message box. */ restore?: { text: string; attachments: string[] } }
  /** `retryable`: the queue is only not ready YET (the helper catching up, the conversation being linked); a send may ask again shortly. */
  /** `missingFile`: refused because this attached file is not there any more. `reason`: a refusal the chat can put into its own words. */
  | { status: 'rejected' | 'unknown'; message: string; retryable?: boolean; missingFile?: string; reason?: QueueRefusalReason; starting?: true; /** The chat is being moved to another device (its name when known): nothing was queued and the text stays in the box. */ heldFor?: string; /** Watching another device's chat: the message was not taken by it; the text stays in the box. */ notSent?: { reason: string; keepText: true } };
export interface ConversationQueueBridge { action(sessionId: string, action: ConversationQueueAction): Promise<ConversationQueueReply> }
export interface ConversationQueueChannelTypes {
  'session:queue-action': { request: { sessionId: string; action: ConversationQueueAction }; response: ConversationQueueReply };
}
