// Putting something into the message box from outside it ("Ask about this"). InputBar listens.
import type { ComposeRef } from './compose-ref';

export const COMPOSE_INSERT = 'youcoded:compose-insert';

export interface ComposeInsert {
  /** Whose message box. Absent: the chat on screen. */
  sessionId?: string;
  /** A reference chip. */
  ref?: ComposeRef;
  /** A file to attach. */
  path?: string;
}

/** `from`: what it was asked on. With two boxes on screen, an insert naming no chat goes to the box of the chat
 *  area ([data-chat-drop]) that holds it, else to the main one. */
export function composeInsert(detail: ComposeInsert, from?: Element): void {
  (from?.isConnected ? from : window).dispatchEvent(new CustomEvent<ComposeInsert>(COMPOSE_INSERT, { detail, bubbles: true }));
}
