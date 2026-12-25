// A step nothing else draws (connected services, mostly): its values by name, with the original under Details.
import { useMemo } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { useCardOpen } from '../../hooks/useExpandAllToggle';
import { AskFacts } from '../ask-card/AskCard';
import { fieldsOf } from '../ask-card/tool-words';
import { ChevronIcon } from '../Icons';

const MAX_ROWS = 40;

/** Named values out of an answer that is one JSON object; null when it is anything else. */
function objectOf(text: string | undefined): Record<string, unknown> | null {
  if (!text || text.length > 200_000 || !/^\s*\{/.test(text)) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= MAX_ROWS ? value as Record<string, unknown> : null;
  } catch { return null; } // benign: it is shown as text
}

export function NamedFields({ tool, input, sentText, resultText, sessionId }: {
  tool: ToolCallState; input: Record<string, unknown>; sessionId?: string;
  sentText: (text: string) => React.ReactNode;
  /** Draws a result exactly as it came. */
  resultText: (text: string) => React.ReactNode;
}) {
  const [open, toggle] = useCardOpen(`details:${sessionId ?? ''}:${tool.toolUseId}`);
  const answer = useMemo(() => objectOf(tool.response), [tool.response]);
  const sent = fieldsOf(input);
  const got = answer ? fieldsOf(answer) : [];
  return (
    <div className="space-y-2">
      {sent.length > 0 && <AskFacts rows={sent} />}
      {got.length > 0 ? <div><div className="pb-1 text-xs text-fg-dim">Result</div><AskFacts rows={got} /></div>
        : tool.response ? <div><div className="pb-1 text-xs text-fg-dim">Result</div>{resultText(tool.response)}</div> : null}
      {(sent.length > 0 || got.length > 0) && (
        <div>
          <button type="button" onClick={toggle} aria-expanded={open} className="inline-flex items-center gap-1 text-xs text-fg-dim hover:text-fg">Details <ChevronIcon className="w-3 h-3" expanded={open} /></button>
          {open && <div className="pt-1 space-y-2">{sent.length > 0 && sentText(JSON.stringify(input, null, 2))}{got.length > 0 && resultText(tool.response ?? '')}</div>}
        </div>
      )}
    </div>
  );
}
