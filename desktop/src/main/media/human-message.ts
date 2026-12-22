// Is this transcript event a message the PERSON typed? (card 267, design §4 "Full Auto".)
//
// WHY exact and narrow: the Full Auto gate bounces the first paid media call back to the assistant and then
// waits for "a new message from him". A background notice, a slash command or a helper's report must never
// count, or the assistant could re-attempt in the same breath and the bounce would prove nothing. Anything
// uncertain is NOT human (fail closed: the gate stays shut and the card is shown instead).
//
// Row kinds checked (a fixture each in tests/media-human-user.test.ts):
//  - native notices carry `data.injected` (specialist report, shell-complete ...);
//  - slash commands carry `data.slashCommand`;
//  - sub-agent rows carry `data.parentAgentToolUseId`;
//  - Claude Code's task notices arrive as their own 'background-task' event type, and meta rows are dropped
//    by the watcher, but if either ever reached here as text they start with their wrapper tags.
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
  // Claude Code's own origin stamp (transcript-watcher): a person's row has none, 'human', or 'composer' (the app's queue). Anything else
  // (task-notification, peer, plugin, ...) is not the person.
  if (d.originKind !== undefined && d.originKind !== 'human' && d.originKind !== 'composer') return false;
  if (WRAPPER_START.test(d.text)) return false;
  return true;
}
