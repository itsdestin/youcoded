// In Plan mode agy writes `implementation_plan.md` in its own folder, ends the turn and waits for an ordinary message.
import path from 'node:path';
import { isRecord, type AcpToolCallFields } from './acp-types';

/** The plan as the existing plan card, else null. No Approve buttons: those press keys in Claude Code's menu. Not for sub-agents.
 *  The approval path must NOT use this name (an open ask named ExitPlanMode draws those buttons). */
export function planCard(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } | null {
  const raw = call.rawInput;
  if (call.name !== 'write_file' || !isRecord(raw) || call.toolCallId.includes(':')) return null;
  if (!isRecord(raw.ArtifactMetadata) || raw.ArtifactMetadata.RequestFeedback !== true) return null;
  if (typeof raw.Path !== 'string' || path.basename(raw.Path) !== 'implementation_plan.md') return null;
  return typeof raw.Content === 'string' && raw.Content.trim() ? { toolName: 'ExitPlanMode', toolInput: { plan: raw.Content, planFilePath: raw.Path, answerInChat: true } } : null;
}
