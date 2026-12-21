import React, { useLayoutEffect, useRef, useState } from 'react';
import { SectionLabel } from '../ui';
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

// More lines than the box can show at any width: then the count is worth saying.
const BOX_LINES = 9;

function Whole({ text, what }: { text: string; what: string }) {
  const box = useRef<HTMLPreElement>(null);
  const [overflows, setOverflows] = useState(false);
  // WHY measured and not counted: how much fits depends on the width, and on a narrow phone a short command already wraps past the box.
  // Before paint, so the line under the box does not push the buttons down after they are on screen; then only when the box changes size.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text]);
  const lines = text.split('\n').length;
  const more = !overflows ? '' : lines > BOX_LINES ? `${lines} lines. Scroll to see all of it.` : `Long ${what}. Scroll to see all of it.`;
  return (
    <div>
      {/* The frame keeps its fill and edge whole; only the text fades where there is more (as ToolBody's ErrorBlock). */}
      <div className="bg-canvas border border-edge rounded-sm overflow-hidden">
        <pre ref={box} className="scroll-mask-y text-xs font-mono px-2 py-1 overflow-auto max-h-48 whitespace-pre-wrap break-all text-fg" tabIndex={more ? 0 : undefined}>{text}</pre>
      </div>
      {more && <div className="mt-1 text-3xs text-fg-muted">{more}</div>}
    </div>
  );
}

/**
 * What an Antigravity approval must show whether or not the card is open: the command itself (the header shows Antigravity's summary of
 * it), a web address in full, that a command leaves Antigravity's sandbox, that a write may replace a file, and every argument the card has no place for (`otherArguments`, main/agy/tool-shapes.ts). Once answered,
 * only the last three remain, in the opened card.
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
  const listed = !tool.toolName.startsWith('mcp__') && others && typeof others === 'object' ? { ...others } as Record<string, unknown> : {};
  // WHY a sentence of its own: the card otherwise looks the same as the one for the command's first try, inside the sandbox.
  const unboxed = tool.toolName === 'Bash' && listed.BypassSandbox === true;
  if (unboxed) delete listed.BypassSandbox;
  // The one argument that changes what an approved write does to a file that is already there.
  const replaces = tool.toolName === 'Write' && listed.Overwrite === true;
  if (replaces) delete listed.Overwrite;
  // WHY these two in words: they are agy's own (recorded 1.6.0) and say plainly what the step does; listed raw they read as code.
  const appends = tool.toolName === 'Write' && listed.Append === true;
  if (appends) delete listed.Append;
  const site = tool.toolName === 'WebSearch' && typeof listed.domain === 'string' && listed.domain.trim() ? listed.domain.trim() : '';
  if (site) delete listed.domain;
  const extra = Object.keys(listed).length > 0 ? JSON.stringify(listed, null, 2) : '';
  if (!main && !extra && !unboxed && !replaces && !appends && !site) return null;
  return (
    <div className="px-3 pb-2 space-y-2" data-testid="agy-ask-details">
      {main}
      {unboxed && <div className="text-xs text-fg">Runs outside Antigravity's sandbox</div>}
      {replaces && <div className="text-xs text-fg">Replaces the file if it exists</div>}
      {appends && <div className="text-xs text-fg">Adds to the end of the file</div>}
      {site && <div className="text-xs text-fg">Only on {site}</div>}
      {extra && (
        <div>
          <SectionLabel className="mb-1">Also sent</SectionLabel>
          <Whole text={extra} what="list" />
        </div>
      )}
    </div>
  );
}
