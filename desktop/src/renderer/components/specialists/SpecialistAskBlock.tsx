import type React from 'react';
import type { SubagentSegment } from '../../../shared/types';
import { PermissionAsk } from '../tool-card/PermissionAsk';
import { AdminPasswordPrompt } from '../permissions/AdminPasswordPrompt';
import { useChatDispatch } from '../../state/chat-context';
import { useArtifactSelectorOptional } from '../../state/ArtifactContext';
import { commandRunNotes } from '../ask-card/tool-words';
import { siteKeyFor } from '../../../shared/site-key';

type ToolSegment = Extract<SubagentSegment, { type: 'tool' }>;

/**
 * A helper's permission ask: the SAME PermissionAsk as the top-level card, without its frame, plus an outside-the-folder note. Rendered in two places, the Task card's Activity row
 * and the specialists popup; same requestId, so answering either clears both.
 */
export function SpecialistAskBlock({ segment, sessionId, specialistName, compact = false, leading }: {
  segment: ToolSegment;
  sessionId?: string;
  specialistName?: string;
  /** Popup rows: no border/background chrome, tighter notes — the row supplies the frame. */
  compact?: boolean;
  /** Compact only: the request text, laid out on the SAME line as the buttons
   *  (buttons right-aligned; the line wraps when the request is long). */
  leading?: React.ReactNode;
}) {
  const dispatch = useChatDispatch();
  // Narrow selector: redraws only when this session's cwd changes.
  const sessionCwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));

  // A helper's OWN sudo nests here like its permission ask (chat-types.ts, segment.passwordAsk): the password
  // field, never Yes/No/Always (it has no requestId of its own on this row).
  if (segment.passwordAsk) {
    const ask = segment.passwordAsk;
    return (
      <div data-testid="nested-ask" className={compact ? 'nested-ask' : 'nested-ask px-2.5 pb-2.5'}>
        <AdminPasswordPrompt
          ask={ask}
          asker={specialistName}
          onSubmit={async (password) => {
            const requestId = ask.requestId;
            const ok = await window.claude.native.submitAdminPassword(requestId, password);
            // Mirrors ToolAskCard's own top-level password card: an expired ask
            // has nothing left on the main side to push a resolution for
            // THIS device, so say so locally rather than leave the field
            // disabled forever.
            if (!ok && sessionId) dispatch({ type: 'PASSWORD_RESOLVED', sessionId, requestId });
          }}
        />
      </div>
    );
  }

  const requestId = segment.requestId!;
  // WHY no buttons here for Antigravity: what is being approved (the whole command, every argument) and a question's choices are drawn by
  // the card at the bottom of the chat only. Yes beside a short summary would approve what the person has not seen.
  if (requestId.startsWith('agy:')) {
    return (
      <div data-testid="nested-ask" className={compact ? 'nested-ask space-y-1' : 'nested-ask'}>
        {compact && leading}
        <p className={`${compact ? 'text-2xs leading-snug' : 'px-3 py-2 text-xs'} text-fg-muted`}>Answer at the bottom of the chat.</p>
      </div>
    );
  }
  // The name lands mid-sentence in the outside-the-folder note, so the default is sentence case.
  const whoMid = specialistName ?? 'the specialist';
  const onResponded = () => {
    if (!sessionId) return;
    const action = { type: 'PERMISSION_RESPONDED' as const, sessionId, requestId };
    dispatch(action);
    window.claude?.remote?.broadcastAction(action);
  };
  const onFailed = () => {
    if (!sessionId) return;
    const action = { type: 'PERMISSION_EXPIRED' as const, sessionId, requestId };
    dispatch(action);
    window.claude?.remote?.broadcastAction(action);
  };
  const note = compact ? 'text-2xs leading-snug' : 'px-3 pt-2 text-xs';
  const runs = segment.toolName === 'Bash' ? commandRunNotes(segment.input ?? {}) : '';
  const buttons = (
    <PermissionAsk
      requestId={requestId}
      // Helper requests are click-only — see PermissionAsk.noKeyboard.
      noKeyboard
      denyListed={segment.denyListed}
      toolName={segment.toolName}
      external={segment.external}
      site={segment.toolName === 'WebFetch' ? siteKeyFor(segment.input?.url) : undefined}
      specialistName={specialistName ?? 'the specialist'}
      permissionMode={segment.permissionMode}
      command={typeof segment.input?.command === 'string' ? (segment.input.command as string) : undefined}
      folderName={sessionCwd ? sessionCwd.split(/[\\/]/).filter(Boolean).pop() : undefined}
      // An outside agent's step is never remembered: one Yes, one step.
      suppressAlwaysAllow={segment.external === true || !!segment.floorStop || segment.toolName === 'AgentStep'}
      floorStop={segment.floorStop}
      risk={segment.risk}
      // The engine answers these with words of its own.
      noNote={segment.toolName === 'AgentStep' || segment.toolName === 'doom_loop' || segment.toolName === 'max_steps'}
      checkNote={segment.checkNote}
      onResponded={onResponded}
      onFailed={onFailed}
    />
  );
  return (
    <div data-testid="nested-ask" className={compact ? 'nested-ask space-y-1' : 'nested-ask'}>
      {compact && leading && (
        <div className="flex items-center gap-3 flex-wrap">
          <div className="min-w-0 flex-1">{leading}</div>
          {/* WHY: safety stops include explanatory text, not just buttons;
              cap this non-shrinking flex item so it wraps inside the popup card. */}
          <div className="shrink-0 max-w-full ml-auto">{buttons}</div>
        </div>
      )}
      {runs && <p className={`${note} text-fg-muted`}>{runs}</p>}
      {segment.external && (
        <p className={`${note} text-fg-muted`}>
          {/* No "no Always allow" clause: the button is simply absent here (suppressAlwaysAllow). */}
          This is outside the project folder, so {whoMid} has to ask every time.
        </p>
      )}
      {!(compact && leading) && (compact ? buttons : <div className="px-2.5 pb-2.5">{buttons}</div>)}
    </div>
  );
}

