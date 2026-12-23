import { useLayoutEffect, useRef, useState } from 'react';
import { SectionLabel } from '../ui';
import type { ToolCallState } from '../../../shared/types';

/** Its request ids carry the prefix (main/agy/acp-translator.ts). */
export function isAgyAsk(tool: ToolCallState): boolean {
  return tool.status === 'awaiting-approval' && !!tool.requestId?.startsWith('agy:');
}

/** A sub-agent ask: its conversation id prefixes the call id. */
export function isAgyHelperAsk(tool: ToolCallState): boolean {
  return isAgyAsk(tool) && /^[0-9a-f][0-9a-f-]{7,}:/i.test(tool.toolUseId);
}

const BOX_LINES = 9;

export function Whole({ text, what }: { text: string; what: string }) {
  const box = useRef<HTMLPreElement>(null);
  const [overflows, setOverflows] = useState(false);
  // Measured, since fit depends on width; before paint so buttons do not move.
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
      {/* Only the text fades. */}
      <div className="bg-canvas border border-edge rounded-sm overflow-hidden">
        <pre ref={box} className="scroll-mask-y text-xs font-mono px-2 py-1 overflow-auto max-h-48 whitespace-pre-wrap break-all text-fg" tabIndex={more ? 0 : undefined}>{text}</pre>
      </div>
      {more && <div className="mt-1 text-3xs text-fg-muted">{more}</div>}
    </div>
  );
}

/**
 * What an approval must show even with the card closed: the command, full address, leaving the
 * sandbox, replacing a file, and arguments the card has no place for. No command box once
 * `opened`: the card's own view has it.
 */
export function AgyAskDetails({ tool, opened }: { tool: ToolCallState; opened: boolean }) {
  const asking = isAgyAsk(tool);
  const { command, url, otherArguments: others } = tool.input;
  const main = !asking ? null
    : tool.toolName === 'Bash' && typeof command === 'string' ? (opened ? null : <Whole text={command} what="command" />)
    : tool.toolName === 'WebFetch' && typeof url === 'string' ? <Whole text={url} what="address" />
    : null;
  // A connected server's tool can have an argument with that name.
  const listed = !tool.toolName.startsWith('mcp__') && others && typeof others === 'object' ? { ...others } as Record<string, unknown> : {};
  // Else it looks like the first, sandboxed try.
  const unboxed = tool.toolName === 'Bash' && listed.BypassSandbox === true;
  if (unboxed) delete listed.BypassSandbox;
  const replaces = tool.toolName === 'Write' && listed.Overwrite === true;
  if (replaces) delete listed.Overwrite;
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
