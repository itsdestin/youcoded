import React from 'react';
import type { ToolCallState } from '../../../shared/types';

/** An Antigravity approval waiting for an answer. Its request ids carry the prefix (main/agy/acp-translator.ts permissionRequest). */
export function isAgyAsk(tool: ToolCallState): boolean {
  return tool.status === 'awaiting-approval' && !!tool.requestId?.startsWith('agy:');
}

/**
 * Is a sub-agent asking? Antigravity puts the sub-agent's conversation id in front of the call id (recorded: h-sub, "<id>:call_1").
 * WHY read from the id: it is there on every such ask, also when nothing else tells which sub-agent it belongs to.
 */
export function isAgyHelperAsk(tool: ToolCallState): boolean {
  return isAgyAsk(tool) && /^[0-9a-f][0-9a-f-]{7,}:/i.test(tool.toolUseId);
}

// About what fits in the box: past this the text scrolls, and the line under it says so (a hidden scrollbar does not).
const BOX_LINES = 9;
const BOX_CHARS = 500;

function Whole({ text, what }: { text: string; what: string }) {
  const lines = text.split('\n').length;
  const more = lines > BOX_LINES ? `${lines} lines. Scroll to see all of it.` : text.length > BOX_CHARS ? `Long ${what}. Scroll to see all of it.` : '';
  return (
    <div>
      {/* The frame keeps its fill and edge whole; only the text fades where there is more (as ToolBody's ErrorBlock). */}
      <div className="bg-canvas border border-edge rounded-sm overflow-hidden">
        <pre className="scroll-mask-y text-xs font-mono px-2 py-1 overflow-auto max-h-48 whitespace-pre-wrap break-all text-fg" tabIndex={more ? 0 : undefined}>{text}</pre>
      </div>
      {more && <div className="mt-1 text-3xs text-fg-muted">{more}</div>}
    </div>
  );
}

/**
 * What an Antigravity approval must show whether or not the card is open: the command itself (the header shows Antigravity's summary of
 * it), a web address in full, and every argument the card has no place for (`otherArguments`, main/agy/tool-shapes.ts). Once answered,
 * only those arguments remain, in the opened card.
 * WHY no command box once `opened`: the card's own view then shows the same command, whole and with a copy button.
 */
export function AgyAskDetails({ tool, opened }: { tool: ToolCallState; opened: boolean }) {
  const asking = isAgyAsk(tool);
  const { command, url, otherArguments: others } = tool.input;
  const main = !asking ? null
    : tool.toolName === 'Bash' && typeof command === 'string' ? (opened ? null : <Whole text={command} what="command" />)
    : tool.toolName === 'WebFetch' && typeof url === 'string' ? <Whole text={url} what="address" />
    : null;
  // Not for a connected server's tool: there the name could be one of its own arguments, and the opened card lists them all anyway.
  const extra = !tool.toolName.startsWith('mcp__') && others && typeof others === 'object' && Object.keys(others).length > 0 ? JSON.stringify(others, null, 2) : '';
  if (!main && !extra) return null;
  return (
    <div className="px-3 pb-2 space-y-2" data-testid="agy-ask-details">
      {main}
      {extra && (
        <div>
          <div className="text-3xs font-medium text-fg-muted tracking-wider uppercase mb-1">Also sent</div>
          <Whole text={extra} what="list" />
        </div>
      )}
    </div>
  );
}
