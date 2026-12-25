// The pieces of an "ask an outside agent" card: what a Yes covers (each step it asks about) and
// how a failed run reads. The card itself is the helper card (ToolBody's AgentView).
import { useState } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { isLinkedStopped, stripAgentFrame } from '../../../shared/linked-agents';
import { asString } from '../../utils/tool-input';
import { ErrorState } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';

/** A Yes covers all of this, so it is shown whole, above the buttons, as plain text. */
function Exact({ label, text }: { label?: string; text: string }) {
  return (
    <div>
      {label && <div className="text-3xs text-fg-muted mb-0.5">{label}</div>}
      <pre className="text-xs font-mono text-fg-2 bg-canvas rounded-sm border border-edge-dim p-2 whitespace-pre-wrap break-words max-h-48 overflow-auto scroll-mask">{text}</pre>
    </div>
  );
}

/** One step an outside agent took or is asking about. */
export function AgentStepDetails({ tool }: { tool: ToolCallState }) {
  const title = asString(tool.input.title);
  const command = asString(tool.input.command);
  const path = asString(tool.input.path);
  const details = asString(tool.input.details);
  return (
    <div className="px-3 py-2 space-y-1.5">
      {/* The row's header already shows a short title; a long one is cut there. */}
      {title.length > 80 && <div className="text-xs text-fg-dim break-words">{title}</div>}
      {command && <Exact label="Command" text={command} />}
      {path && <Exact label="File" text={path} />}
      {details && <Exact label="Details" text={details} />}
      {tool.response && tool.status === 'complete' && <Exact label="Result" text={tool.response} />}
      {tool.error && <Exact label="Error" text={tool.error} />}
    </div>
  );
}

/** The person's own Stop is not an error; anything else shows the agent's own words. */
export function LinkedRunError({ agent, error: framed }: { agent: string; error: string }) {
  const [reporting, setReporting] = useState(false);
  const error = stripAgentFrame(framed);
  if (isLinkedStopped(error)) return <div className="text-xs text-fg-muted whitespace-pre-wrap">{error}</div>;
  const at = error.indexOf('\n\nWhat it had said so far:\n');
  const message = at === -1 ? error : error.slice(0, at);
  return (
    <>
      <ErrorState
        message={<span className="whitespace-pre-wrap break-words">{message}</span>}
        details={at === -1 ? undefined : error.slice(at + 2)}
        onReportBug={() => setReporting(true)}
      />
      {reporting && <BugReportPopup open onClose={() => setReporting(false)} context={{ surface: `Handing work to ${agent}`, error }} />}
    </>
  );
}
