import React, { useState } from 'react';
import { ChatMessage } from '../../shared/types';
import type { InjectedMeta } from '../state/chat-types';
import MarkdownContent from './MarkdownContent';
import { specialistFailureText } from '../utils/specialist-failure';
import { CheckIcon, FailIcon, ChevronIcon } from './Icons';
import { formatBubbleTime } from '../utils/format-time';
import { Tooltip } from './ui';

interface Props {
  message: ChatMessage;
  injected: string;
  /** Absent on older events and plain host notes: fall back to the prose. */
  meta?: InjectedMeta;
  sessionId: string;
  showTimestamps: boolean;
}

// With `meta`, the header replaces the prose's status sentence, so the body starts after the
// first blank line.
function splitPreamble(text: string): { first: string; rest: string } {
  const idx = text.indexOf('\n\n');
  if (idx === -1) return { first: text.trim(), rest: '' };
  return { first: text.slice(0, idx).trim(), rest: text.slice(idx + 2) };
}

/** A host-injected user-role turn (specialist report): an EVENT, shown as a collapsed
 *  tool-card-style row, never as a user bubble. */
export default React.memo(function SpecialistReportCard({ message, injected, meta, sessionId, showTimestamps }: Props) {
  const [expanded, setExpanded] = useState(false);
  // Only the specialist shape of `meta` is drawn here; shell marks degrade to prose.
  const spec = meta?.kind === 'shell' || meta?.kind === 'shell-running' ? undefined : meta;
  const { first, rest } = splitPreamble(message.content);
  const failed = spec ? spec.status === 'failed' : /^\[Background specialist failed\]/.test(first);
  const label = spec
    ? `${spec.title} ${failed ? 'failed' : 'finished'}`
    : (injected === 'specialist-report' ? 'Note for the assistant' : 'System message');
  const detailParts: string[] = [];
  if (spec?.description) detailParts.push(spec.description);
  if (spec && spec.steps !== undefined) detailParts.push(`${spec.steps} step${spec.steps === 1 ? '' : 's'}`);
  const shown = (text: string) => (failed ? specialistFailureText(text, !spec) : text);
  if (!spec) detailParts.push(shown(first).replace(/^\[[^\]]*\]\s*/, ''));
  const detail = detailParts.join(' · ');
  const body = shown(spec ? (rest || first) : message.content);

  return (
    <div className="px-4 py-1" data-testid="specialist-report-card" data-injected={injected} data-status={failed ? 'failed' : 'completed'}>
      <div className="border border-edge rounded-lg overflow-hidden max-w-[85%] bg-inset/40">
        <Tooltip text={expanded ? 'Hide the report' : 'Show the report'}>
          <button
            onClick={() => setExpanded((v) => !v)}
            className="w-full flex items-center gap-1.5 px-3 py-1.5 text-left hover:bg-inset/50 transition-colors"
            aria-expanded={expanded}
          >
            <span className={`shrink-0 inline-flex ${failed ? 'text-destructive-fg' : 'text-fg-muted'}`}>
              {failed ? <FailIcon className="w-3.5 h-3.5" /> : <CheckIcon className="w-3.5 h-3.5" />}
            </span>
            <span className="text-fg-faint text-xs select-none">|</span>
            <span className="text-xs font-medium text-fg-2 shrink-0">{label}</span>
            {detail && <span className="text-xs text-fg-muted truncate flex-1 min-w-0">{detail}</span>}
            <span data-testid="specialist-report-chevron" className="shrink-0 inline-flex ml-auto">
              <ChevronIcon className="w-3.5 h-3.5 text-fg-muted" expanded={expanded} />
            </span>
          </button>
        </Tooltip>
        {expanded && (
          <div className="px-4 py-3 border-t border-edge-dim text-sm">
            <MarkdownContent content={body} sessionId={sessionId} />
            {showTimestamps && (
              <div className="bubble-timestamp text-4xs text-fg-muted text-right mt-1 -mb-0.5 select-none leading-none">
                {formatBubbleTime(message.timestamp)}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
