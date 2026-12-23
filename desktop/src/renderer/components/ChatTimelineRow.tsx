// One entry of ChatView's timeline. Memoised because ChatView re-renders on every streamed
// word: with stable props (unchanged entries keep their references; callbacks are stable or
// read through `actionsRef`) a word re-renders only the reply being written.
// Guard: tests/ChatView-render-cost.test.tsx.
import { announceFailed } from '../utils/announce';
import { copyText } from './context-menu/clipboard';
import React from 'react';
import type { AssistantTurn, SessionChatState, TimelineEntry } from '../state/chat-types';
import type { ChatAction } from '../state/chat-types';
import type { ToolCallState, ToolGroupState, SessionProvider } from '../../shared/types';
import UserMessage from './UserMessage';
import SpecialistReportCard from './SpecialistReportCard';
import AssistantTurnBubble from './AssistantTurnBubble';
import PromptCard, { type PromptCardButton } from './PromptCard';
import UsageCard from './UsageCard';
import SystemMarker from './SystemMarker';
import SkillInvocationCard from './SkillInvocationCard';
import CompactingCard from './CompactingCard';
import CopyPicker from './CopyPicker';
import ControlFailureCard from './ControlFailureCard';
import { retryControlFailure } from '../state/control-failure-retry';
import { TimelineEntryHint } from './TimelineEntryHint';
import { archivedTooltip } from '../state/archive-boundary';
import type { PromptAnswerResult } from '../state/prompt-input';
import { sendAgain, discardUnsent } from '../state/submit-outgoing';
import { isClaudeCode } from '../../shared/session-capabilities';
import { sameToolEntries } from '../state/same-turn-tools';

/** Callbacks into ChatView, read through a ref so a skipped row never holds a stale one. */
export interface TimelineRowActions {
  // Keep the returned promise: PromptCard shows its failure.
  promptSelect: (promptId: string, button: PromptCardButton, label: string, promptTitle?: string) => void | Promise<PromptAnswerResult> | undefined;
  dispatch: (action: ChatAction) => void;
  /** This chat's live state, for notices that leave when their reason is gone. */
  getSession?: (id: string) => SessionChatState | undefined;
}

interface Props {
  entry: TimelineEntry;
  entryKey: string;
  /** `turn` and the tool maps: assistant rows only. */
  turn?: AssistantTurn;
  toolGroups?: Map<string, ToolGroupState>;
  toolCalls?: Map<string, ToolCallState>;
  sessionId: string;
  provider?: SessionProvider;
  showTimestamps: boolean;
  /** Phone only: this message keeps its time; others show it on tap. Undefined on a computer. */
  keepTime?: boolean;
  /** This turn is being written now (a primitive, so the memo holds). */
  streaming?: boolean;
  /** The most recent reply (only its sign-in card is live). */
  latest?: boolean;
  noteOnRow?: boolean;
  archived: boolean;
  archiveKind: 'compact' | 'clear' | null;
  /** Folded height: the wrapper keeps it and the body is omitted. */
  foldHeight: number | undefined;
  attachEntry: (el: HTMLDivElement | null) => (() => void) | void;
  getEntryEl: (key: string) => HTMLElement | undefined;
  actionsRef: React.RefObject<TimelineRowActions>;
}

function renderContent(p: Props): React.ReactNode {
  const { entry, sessionId, showTimestamps } = p;
  switch (entry.kind) {
    case 'user':
      // A host-injected user turn (specialist report) is an event, not anyone's words.
      // MUST mirror useBuddyFeed.ts.
      return entry.injected ? (
        <SpecialistReportCard
          message={entry.message}
          injected={entry.injected}
          meta={entry.injectedMeta}
          sessionId={sessionId}
          showTimestamps={showTimestamps}
        />
      ) : (
        <UserMessage
          message={entry.message}
          sessionId={sessionId}
          showTimestamps={showTimestamps}
          // Built only when a send is in doubt, so ordinary bubbles keep identical props.
          sendNote={entry.sendNote}
          onSendAgain={entry.sendNote && entry.sendId ? (() => {
            const act = p.actionsRef.current;
            // Named providers, so a new one does not take Claude's retry path. Antigravity retries through
            // native:send; never an automatic resend.
            const retryProvider = p.provider === 'native' ? 'native' : p.provider === 'antigravity' ? 'antigravity' : isClaudeCode(p.provider) ? 'claude' : null;
            if (act && retryProvider) sendAgain({ sessionId, sendId: entry.sendId!, provider: retryProvider, content: entry.message.content, attachments: entry.message.attachments, dispatch: act.dispatch });
          }) : undefined}
          // Discard only for a provably undelivered message; Dismiss only for "not sure". Neither sends.
          onDiscard={entry.sendNote === 'not-sent' && entry.sendId ? (() => {
            const act = p.actionsRef.current;
            if (act) discardUnsent({ sessionId, sendId: entry.sendId!, content: entry.message.content, attachments: entry.message.attachments, dispatch: act.dispatch });
          }) : undefined}
          onDismiss={entry.sendNote === 'unsure' && entry.sendId ? (() => {
            p.actionsRef.current?.dispatch({ type: 'SEND_NOTE', sessionId, sendId: entry.sendId!, note: null, dismissed: true });
          }) : undefined}
        />
      );
    case 'assistant-turn':
      return (
        <AssistantTurnBubble
          turn={p.turn!}
          toolGroups={p.toolGroups!}
          toolCalls={p.toolCalls!}
          sessionId={sessionId}
          provider={p.provider}
          showTimestamps={showTimestamps}
          streaming={p.streaming}
          latest={p.latest}
          noteOnRow={p.noteOnRow}
        />
      );
    case 'prompt': {
      const { promptId, title } = entry.prompt;
      return (
        <PromptCard
          prompt={entry.prompt}
          sessionId={sessionId}
          // Reads the live handler through the ref at click time.
          onSelect={(button, label) => p.actionsRef.current?.promptSelect(promptId, button, label, title)}
        />
      );
    }
    case 'usage-card':
      return <UsageCard snapshot={entry.snapshot} />;
    case 'system-marker':
      return <SystemMarker marker={entry.marker} />;
    // A compact card, never the instructions themselves.
    case 'skill-invocation':
      return (
        <SkillInvocationCard
          skillId={entry.skillId}
          displayName={entry.displayName}
          args={entry.args}
          skillPath={entry.skillPath}
          sessionId={sessionId}
        />
      );
    case 'compacting':
      return <CompactingCard startedAt={entry.startedAt} />;
    case 'copy-picker': {
      const pickerId = entry.id;
      const dismiss = () => p.actionsRef.current?.dispatch({ type: 'DISMISS_COPY_PICKER', sessionId, id: pickerId });
      return (
        <CopyPicker
          id={pickerId}
          options={entry.options}
          onCopy={(text, label) => {
            // The picker closes either way; a failed copy shows a toast.
            void copyText(text).then((ok) => { if (!ok) announceFailed('copy'); });
            dismiss();
            void label;
          }}
          onDismiss={dismiss}
        />
      );
    }
    case 'control-failure': {
      const op = entry.op;
      return (
        <ControlFailureCard
          op={op}
          why={entry.why}
          detail={entry.detail}
          onTryAgain={() => {
            const act = p.actionsRef.current;
            return act ? retryControlFailure(sessionId, op, act.dispatch, act.getSession) : Promise.resolve(false);
          }}
        />
      );
    }
    default: {
      // A new timeline kind must be handled above; the compiler fails here until it is.
      const unhandled: never = entry;
      void unhandled;
      return null;
    }
  }
}

function ChatTimelineRow(p: Props) {
  const { entryKey, archived, foldHeight } = p;
  // Folded: the wrapper stays at its last height so scroll height, observers and the
  // `.timeline-entry` anchor query see an unchanged list.
  const folded = !!foldHeight;
  // The hint is a SIBLING on archived entries only (a Tooltip per entry is costly); the entry
  // stays first in the fragment so archiving never rebuilds it (TimelineEntryHint.tsx).
  return (
    <>
      <div
        ref={p.attachEntry}
        data-entry-key={entryKey}
        className={`timeline-entry in-view${archived ? ' opacity-60 transition-opacity' : ''}`}
        style={folded ? { height: foldHeight } : undefined}
        data-time-mark={p.keepTime === undefined ? undefined : p.keepTime ? 'keep' : 'tap'}
        onClick={p.keepTime === false ? toggleTime : undefined}
      >
        {folded ? null : renderContent(p)}
      </div>
      {archived && (
        <TimelineEntryHint entryKey={entryKey} getEntry={p.getEntryEl} text={archivedTooltip(p.archiveKind)} />
      )}
    </>
  );
}

/** Tap a phone message to show or hide its time. Written to the DOM, not React state, to
 *  avoid a re-render. Taps on controls or ending a text selection are ignored. */
function toggleTime(e: React.MouseEvent<HTMLDivElement>) {
  const target = e.target as HTMLElement;
  if (target.closest('a, button, input, textarea, select, summary, [role="button"]')) return;
  if (window.getSelection()?.toString()) return;
  const row = e.currentTarget;
  if (row.dataset.timeShown !== undefined) delete row.dataset.timeShown;
  else row.dataset.timeShown = '';
}

/** Every prop by identity, except the chat-wide tool maps: only this turn's own entries count (none on other rows).
 *  Without this each tool step redraws every reply in the chat's history. */
function rowPropsAreEqual(prev: Props, next: Props): boolean {
  for (const k of Object.keys(next) as (keyof Props)[]) {
    if (k !== 'toolGroups' && k !== 'toolCalls' && prev[k] !== next[k]) return false;
  }
  if (prev.toolGroups === next.toolGroups && prev.toolCalls === next.toolCalls) return true;
  if (!next.turn || !prev.toolGroups || !prev.toolCalls || !next.toolGroups || !next.toolCalls) return false;
  const groupIds = next.turn.segments.flatMap((s) => (s.type === 'tool-group' ? [s.groupId] : []));
  return sameToolEntries(groupIds, prev.toolGroups, prev.toolCalls, next.toolGroups, next.toolCalls);
}

export default React.memo(ChatTimelineRow, rowPropsAreEqual);
