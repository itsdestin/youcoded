import type { ToolCallState } from '../../../shared/types';
import { agyExtras } from '../ask-card/tool-words';

/** Its request ids carry the prefix (main/agy/acp-translator.ts). */
export function isAgyAsk(tool: ToolCallState): boolean {
  return tool.status === 'awaiting-approval' && !!tool.requestId?.startsWith('agy:');
}

/** A sub-agent ask: its conversation id prefixes the call id. */
export function isAgyHelperAsk(tool: ToolCallState): boolean {
  return isAgyAsk(tool) && /^[0-9a-f][0-9a-f-]{7,}:/i.test(tool.toolUseId);
}

/** After the ask: what an Antigravity call also did that its row has no place for. */
export function AgyCallExtras({ tool }: { tool: ToolCallState }) {
  const { why, rest } = agyExtras(tool);
  if (!why && !rest) return null;
  return (
    <div className="px-3 pb-2 space-y-2 text-xs text-fg" data-testid="agy-call-extras">
      {why && <p>{why}</p>}
      {rest}
    </div>
  );
}
