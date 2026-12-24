// Bubble content and sent text come from ONE string: the bubble is confirmed by matching it
// against the transcript, else it stays pending and a stray `\r` is fired.
import type { SessionProvider } from '../../shared/types';
import { sendsThroughNativeChannel } from '../../shared/session-capabilities';

export interface OutgoingMessage {
  content: string;
  /** The words as sent. For the PTY the caller appends `\r`. */
  ptyText: string;
}

export function buildOutgoingMessage(
  rawText: string,
  filePaths: string[],
  provider?: SessionProvider,
): OutgoingMessage | null {
  // WHY one line for anything with a PTY (or unknown): a newline submits early there, and Claude Code
  // reads a tab as the Tab key. The other chats take the text as typed.
  const sanitized = (sendsThroughNativeChannel(provider)
    ? rawText.replace(/\r\n?/g, '\n')
    : rawText.replace(/[\r\n]+/g, ' ').replace(/\t/g, ' ')).trim();
  if (!sanitized && filePaths.length === 0) return null;
  return {
    content: [...filePaths, sanitized].filter(Boolean).join(' '),
    ptyText: sanitized,
  };
}
