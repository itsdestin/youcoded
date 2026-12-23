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

export function composeInsert(detail: ComposeInsert): void {
  window.dispatchEvent(new CustomEvent<ComposeInsert>(COMPOSE_INSERT, { detail }));
}
