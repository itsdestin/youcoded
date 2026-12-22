// Is this transcript event a message the PERSON typed? The Full Auto gate waits for one after bouncing the first paid media call,
// so notices, slash commands and helper reports must not count. Uncertain = not human (fail closed).
// Excluded rows: `injected`, `slashCommand`, `parentAgentToolUseId`, wrapper tags (tests/media-human-user.test.ts).
const WRAPPER_START = /^\s*<(task-notification|system-reminder|command-name|command-message|local-command-stdout|local-command-stderr)\b/;

export function isHumanUserMessage(ev: unknown): boolean {
  const e = ev as { type?: unknown; uuid?: unknown; data?: Record<string, unknown> } | null | undefined;
  if (!e || e.type !== 'user-message') return false;
  if (typeof e.uuid !== 'string' || !e.uuid) return false;
  const d = e.data ?? {};
  if (typeof d.text !== 'string' || !d.text.trim()) return false;
  if (d.parentAgentToolUseId) return false;
  if (d.slashCommand) return false;
  if (d.injected !== undefined || d.injectedMeta !== undefined) return false;
  if (d.isMeta || d.meta) return false;
  // Claude Code's origin stamp: a person's row has none, 'human' or 'composer'.
  if (d.originKind !== undefined && d.originKind !== 'human' && d.originKind !== 'composer') return false;
  if (WRAPPER_START.test(d.text)) return false;
  return true;
}
