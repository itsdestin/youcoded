import type React from 'react';
import type { SubagentSegment } from '../../../shared/types';
import { PermissionButtons } from '../tool-card/PermissionButtons';
import { AdminPasswordPrompt } from '../permissions/AdminPasswordPrompt';
import { useChatDispatch } from '../../state/chat-context';
import { useArtifactSelectorOptional } from '../../state/ArtifactContext';
import { siteKeyFor } from '../../../shared/site-key';

type ToolSegment = Extract<SubagentSegment, { type: 'tool' }>;

/**
 * A helper's permission ask: the SAME PermissionButtons the top-level card
 * uses (same decisions, same "Always allow" derivation, same keyboard
 * handling) — a helper's ask is not a lesser ask. One addition over the
 * top-level row: an "external" (outside-the-folder) note. (The amber "waited
 * 5 minutes, then carried on" line is gone: since 2026-09-16 a helper waits
 * for the answer with no time limit, like the main assistant.)
 *
 * Rendered in TWO places from one component (Destin, 1c round 1: buttons deep
 * inside a card are impossible to navigate): inside the Task card's Activity
 * row, AND in the specialists popup (SpecialistsChip), which is where asks
 * are managed centrally. Same requestId → answering in either place clears both.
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

  // admin-password (coordinator, 2026-09-26): a helper's OWN sudo nests here
  // exactly like its permission ask (chat-types.ts's own comment on the
  // segment's passwordAsk field) — same card position, different UI: the
  // password field, never Yes/No/Always (a password ask has no requestId of
  // its own on this row — see needsUserAnswer/askIdOf in specialist-cards.ts).
  if (segment.passwordAsk) {
    const ask = segment.passwordAsk;
    return (
      <div data-testid="nested-ask" className={compact ? 'space-y-1' : 'border-t border-edge/60 bg-canvas/40'}>
        {compact && leading}
        <AdminPasswordPrompt
          ask={ask}
          onSubmit={async (password) => {
            const requestId = ask.requestId;
            const ok = await window.claude.native.submitAdminPassword(requestId, password);
            // Mirrors ToolCard's own top-level password card: an expired ask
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
      <div data-testid="nested-ask" className={compact ? 'space-y-1' : 'border-t border-edge/60 bg-canvas/40'}>
        {compact && leading}
        <p className={`${compact ? 'text-2xs leading-snug' : 'px-3 py-2 text-xs'} text-fg-muted`}>Answer at the bottom of the chat.</p>
      </div>
    );
  }
  // Destin's 2026-08-26/27 copy review: the outside-the-folder note is now a
  // full sentence, so the name lands MID-sentence — "The specialist" would
  // read as a capitalised stranger there. Same name, sentence-case default.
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
  const buttons = (
    <PermissionButtons
      requestId={requestId}
      // Helper requests are click-only — see PermissionButtons.noKeyboard.
      noKeyboard
      denyListed={segment.denyListed}
      toolName={segment.toolName}
      external={segment.external}
      site={segment.toolName === 'WebFetch' ? siteKeyFor(segment.input?.url) : undefined}
      specialistName={specialistName ?? 'the specialist'}
      permissionMode={segment.permissionMode}
      command={typeof segment.input?.command === 'string' ? (segment.input.command as string) : undefined}
      folderName={sessionCwd ? sessionCwd.split(/[\\/]/).filter(Boolean).pop() : undefined}
      suppressAlwaysAllow={segment.external === true || !!segment.floorStop}
      floorStop={segment.floorStop}
      onResponded={onResponded}
      onFailed={onFailed}
      bare={compact}
    />
  );
  return (
    <div data-testid="nested-ask" className={compact ? 'space-y-1' : 'border-t border-edge/60 bg-canvas/40'}>
      {compact && leading && (
        <div className="flex items-center gap-3 flex-wrap">
          <div className="min-w-0 flex-1">{leading}</div>
          {/* WHY: safety stops include explanatory text, not just buttons;
              cap this non-shrinking flex item so it wraps inside the popup card. */}
          <div className="shrink-0 max-w-full ml-auto">{buttons}</div>
        </div>
      )}
      {segment.external && (
        <p className={`${note} text-fg-muted`}>
          {/* Destin's 2026-08-26/27 copy review: a sentence, not a fragment.
              The "no Always allow" clause went because the button is simply
              absent here (suppressAlwaysAllow) — naming a control that is not
              on screen was the noise. */}
          This is outside the project folder, so {whoMid} has to ask every time.
        </p>
      )}
      {!(compact && leading) && buttons}
    </div>
  );
}

