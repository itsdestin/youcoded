// Antigravity's plan: in Plan mode it writes `implementation_plan.md` into its own folder, marked "I want feedback", ends its turn and
// waits for an ordinary message (recorded: mode-plan-reply.jsonl; "Go ahead" as the next message started the work).
import path from 'node:path';
import { isRecord, type AcpToolCallFields } from './acp-types';

/**
 * The plan as the card the chat already has for plans (its text in a Plan box, the file's name on it), or null for any other call.
 * WHY no Approve buttons: the app's plan buttons press keys in Claude Code's own menu, and Antigravity has no such menu; it asks for a
 * reply in words, so the message box is the answer. WHY never for a sub-agent's file: that plan is not waiting for the person.
 * The approval path must NOT use this name (acp-translator.permissionRequest): an open approval named ExitPlanMode draws those buttons.
 */
export function planCard(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } | null {
  const raw = call.rawInput;
  if (call.name !== 'write_file' || !isRecord(raw) || call.toolCallId.includes(':')) return null;
  if (!isRecord(raw.ArtifactMetadata) || raw.ArtifactMetadata.RequestFeedback !== true) return null;
  if (typeof raw.Path !== 'string' || path.basename(raw.Path) !== 'implementation_plan.md') return null;
  return typeof raw.Content === 'string' && raw.Content.trim() ? { toolName: 'ExitPlanMode', toolInput: { plan: raw.Content, planFilePath: raw.Path, answerInChat: true } } : null;
}
