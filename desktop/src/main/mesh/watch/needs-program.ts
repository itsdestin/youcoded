/** Is this call something the person just did that needs the chat's program: a message, or a press on Continue / Retry? Everything else a view asks is looking. */
export function needsProgram(channel: string, payload: unknown): boolean {
  if (channel === 'native:send' || channel === 'native:continue-turn' || channel === 'native:retry') return true;
  if (channel === 'session:claude-control') { const k = (payload as { kind?: unknown } | null)?.kind; return k === 'send-text' || k === 'command'; }
  // WHY 'identity' too: a Claude Code chat's send FIRST asks who the queue is, and is never made if that is refused
  const k = channel === 'session:queue-action' ? (payload as { action?: { kind?: unknown } } | null)?.action?.kind : undefined;
  return k === 'enqueue' || k === 'identity';
}

/** Words the person typed (and the queue's "who are you?" that goes before them). The only calls that may be held, sent again, or arrive late: everything else presses on what the chat is doing right now. */
export function isTypedMessage(channel: string, payload: unknown): boolean {
  if (channel === 'native:send') return true;
  if (channel === 'session:claude-control') return (payload as { kind?: unknown } | null)?.kind === 'send-text';
  return channel === 'session:queue-action' && needsProgram(channel, payload);
}
