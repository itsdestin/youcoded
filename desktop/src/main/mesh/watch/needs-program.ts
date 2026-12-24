/** Is this call something the person just did that needs the chat's program: a message, or a press on Continue / Retry? Everything else a view asks is looking. */
export function needsProgram(channel: string, payload: unknown): boolean {
  if (channel === 'native:send' || channel === 'native:continue-turn' || channel === 'native:retry') return true;
  if (channel === 'session:claude-control') { const k = (payload as { kind?: unknown } | null)?.kind; return k === 'send-text' || k === 'command'; }
  // WHY 'identity' too: a Claude Code chat's send FIRST asks who the queue is, and is never made if that is refused
  const k = channel === 'session:queue-action' ? (payload as { action?: { kind?: unknown } } | null)?.action?.kind : undefined;
  return k === 'enqueue' || k === 'identity';
}
