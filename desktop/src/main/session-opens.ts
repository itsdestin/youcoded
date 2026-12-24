// Which OPEN of a chat a running session is, and which chat a session runs. Destin: closing a chat closes it on every device, always; a close names the open it saw.
import { randomUUID } from 'node:crypto';

export function createSessionOpens(conversationOf: (sessionId: string) => string) {
  /** Running sessions that were asked for their token. */
  const live = new Map<string, { token: string; conversation: string }>();
  /** Programs that ended by themselves, by conversation: started again, the chat is still the same open. */
  const died = new Map<string, string>();
  return {
    /** A token minted the first time it is asked for, kept until the session ends. */
    instanceOf(sessionId: string): string {
      let s = live.get(sessionId);
      if (!s) {
        const conversation = conversationOf(sessionId);
        // WHY the dead program's token is taken up: a watcher that saw it may close the chat before it has heard of the new one, and that close must end this session
        live.set(sessionId, (s = { token: died.get(conversation) ?? randomUUID(), conversation }));
        died.delete(conversation);
      }
      return s.token;
    },
    peek: (sessionId: string): string | undefined => live.get(sessionId)?.token,
    /** Somebody closed or moved it: that open is over for good. */
    closed(sessionId: string): void { live.delete(sessionId); },
    /** The program ended by itself. */
    exited(sessionId: string): void {
      const s = live.get(sessionId); if (!s) return;
      live.delete(sessionId);
      const now = conversationOf(sessionId); died.set(now !== sessionId ? now : s.conversation, s.token);
    },
    /** A close of this open has been applied and nothing is starting: a later start is a new open. */
    forget(token: string): void { for (const [c, t] of died) if (t === token) died.delete(c); },
  };
}
