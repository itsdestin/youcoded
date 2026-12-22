// Bubble content and PTY text come from ONE sanitized string: the bubble is confirmed by an
// exact match against the transcript, else it stays pending and a stray `\r` is fired.
// Newlines become spaces so Shift+Enter text does not submit early.

export interface OutgoingMessage {
  content: string;
  /** Written to the PTY; the caller appends `\r`. */
  ptyText: string;
}

export function buildOutgoingMessage(
  rawText: string,
  filePaths: string[],
): OutgoingMessage | null {
  // Tabs too: Claude Code reads a PTY tab as the Tab key, so the transcript would not match.
  const sanitized = rawText.replace(/[\r\n]+/g, ' ').replace(/\t/g, ' ').trim();
  if (!sanitized && filePaths.length === 0) return null;
  return {
    content: [...filePaths, sanitized].filter(Boolean).join(' '),
    ptyText: sanitized,
  };
}
