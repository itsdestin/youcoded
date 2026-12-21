// One entry of ChatView's timeline: its `.timeline-entry` wrapper, the entry's
// body, and (for an archived entry) its hint sibling.
//
// WHY a memoised component of its own (perf, 2026-09-24): ChatView re-renders
// once per streamed word in the chat on screen — it must, the live reply is
// growing. It used to build every row inline in its own render, so each word
// re-rendered every card that is not itself memoised (markers, prompt / usage /
// skill / copy cards, and the archived-entry hints) and re-reconciled every
// wrapper, in a conversation of any length. Measured with 24 entries and 40
// words: 40 renders of each of those, where only the live reply changed.
// As a memoised row with stable props, a word re-renders only the row whose
// entry actually changed — the reply being written.
// Guard: tests/ChatView-render-cost.test.tsx ("a streamed word re-renders…").
//
// Stable props are the whole trick (renderer-lists.md → "A memoised row gets
// stable props"): the reducer keeps every unchanged entry, turn, toolCalls and
// toolGroups by reference; callbacks arrive as ChatView's stable callbacks or
// through `actionsRef` (latest-handlers ref), and nothing here receives a fresh
// object from ChatView's render. The markup is exactly what ChatView rendered
// inline before, so the DOM is unchanged.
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

/** What a row may call back into ChatView. Read through a ref at call time so
 *  a row that skipped rendering never holds a stale handler. */
export interface TimelineRowActions {
  // WHY it returns the answer's promise (merge with master 2026-09-24): PromptCard
  // shows "Claude Code didn't take that" from it; dropping it here would hide failures.
  promptSelect: (promptId: string, button: PromptCardButton, label: string, promptTitle?: string) => void | Promise<PromptAnswerResult> | undefined;
  dispatch: (action: ChatAction) => void;
  /** This chat's live state, for notices that leave when their reason is gone (review F9). */
  getSession?: (id: string) => SessionChatState | undefined;
}

interface Props {
  entry: TimelineEntry;
  /** The `data-entry-key` (and React key) ChatView resolved for this entry. */
  entryKey: string;
  /** Assistant-turn rows only — undefined for every other kind, so a tool
   *  event (a new toolCalls Map) does not re-render marker/card rows. */
  turn?: AssistantTurn;
  toolGroups?: Map<string, ToolGroupState>;
  toolCalls?: Map<string, ToolCallState>;
  sessionId: string;
  provider?: SessionProvider;
  showTimestamps: boolean;
  /** Phone only (state/message-time-marks.ts): this message keeps its time; the others show it when tapped.
   *  Undefined on a computer, where every time shows. */
  keepTime?: boolean;
  /** Assistant-turn rows: this turn is the one being written right now (a primitive, so the row's memo holds). */
  streaming?: boolean;
  /** Assistant-turn rows: the conversation's most recent reply (card #236 — only its sign-in card is live). */
  latest?: boolean;
  /** Above the last /compact or /clear: faded, with a hint beside it. */
  archived: boolean;
  archiveKind: 'compact' | 'clear' | null;
  /** Folded (use-entry-folding): the wrapper keeps this height, body omitted.
   *  Undefined when the entry is not folded. */
  foldHeight: number | undefined;
  attachEntry: (el: HTMLDivElement | null) => (() => void) | void;
  getEntryEl: (key: string) => HTMLElement | undefined;
  actionsRef: React.RefObject<TimelineRowActions>;
}

function renderContent(p: Props): React.ReactNode {
  const { entry, sessionId, showTimestamps } = p;
  switch (entry.kind) {
    case 'user':
      // A host-injected user-role turn (a delivered specialist report) is an
      // EVENT for the assistant, not anyone's words — a compact collapsed card,
      // see SpecialistReportCard. MUST mirror useBuddyFeed.ts.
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
          // A note only while the computer's record leaves a doubt about this message (one-core R5-4b). The handler is built only then, so an
          // ordinary row keeps the memoised bubble's props identical across renders.
          sendNote={entry.sendNote}
          onSendAgain={entry.sendNote && entry.sendId ? (() => {
            const act = p.actionsRef.current;
            // WHY named providers: a shell has no sends to retry, and a provider added later falls out here instead of taking Claude's retry path.
            // Antigravity retries through native:send like native (a new send; never an automatic resend - sendAgain is the person's own button).
            const retryProvider = p.provider === 'native' ? 'native' : p.provider === 'antigravity' ? 'antigravity' : isClaudeCode(p.provider) ? 'claude' : null;
            if (act && retryProvider) sendAgain({ sessionId, sendId: entry.sendId!, provider: retryProvider, content: entry.message.content, attachments: entry.message.attachments, dispatch: act.dispatch });
          }) : undefined}
          // Discard only for a message the computer provably never got; Dismiss only for "not sure". Both are the person's own press, neither sends.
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
      // ChatView only builds this row after shouldRenderAssistantTurn(turn).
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
        />
      );
    case 'prompt': {
      const { promptId, title } = entry.prompt;
      return (
        <PromptCard
          prompt={entry.prompt}
          sessionId={sessionId}
          // Built once per row render (not per ChatView render), and reads the
          // live handler through the ref when clicked.
          onSelect={(button, label) => p.actionsRef.current?.promptSelect(promptId, button, label, title)}
        />
      );
    }
    // /cost and /usage snapshot.
    case 'usage-card':
      return <UsageCard snapshot={entry.snapshot} />;
    // /clear and /compact dividers
    case 'system-marker':
      return <SystemMarker marker={entry.marker} />;
    // /skill-name — a compact card, never the instructions themselves.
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
    // /compact spinner (and resume-from-summary)
    case 'compacting':
      return <CompactingCard startedAt={entry.startedAt} />;
    // /copy multi-block picker
    case 'copy-picker': {
      const pickerId = entry.id;
      const dismiss = () => p.actionsRef.current?.dispatch({ type: 'DISMISS_COPY_PICKER', sessionId, id: pickerId });
      return (
        <CopyPicker
          id={pickerId}
          options={entry.options}
          onCopy={(text, label) => {
            // The picker closes either way; a failed copy is said in the toast (announce needs no prop path).
            void copyText(text).then((ok) => { if (!ok) announceFailed('copy'); });
            dismiss();
            void label;
          }}
          onDismiss={dismiss}
        />
      );
    }
    // "Couldn't compact / clear" — on screen only; Try again is wired here from the entry's `op`.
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
      // WHY: a new timeline kind must be drawn (or deliberately skipped) above; the compiler fails here until it is.
      const unhandled: never = entry;
      void unhandled;
      return null;
    }
  }
}

function ChatTimelineRow(p: Props) {
  const { entryKey, archived, foldHeight } = p;
  // Folded: render the wrapper at exactly the height its body last occupied
  // and omit the body. The wrapper stays in the DOM so the scroll height, the
  // observers and captureScrollAnchor's `.timeline-entry` query all see an
  // unchanged list.
  const folded = !!foldHeight;
  // WHY the hint is a SIBLING, and only for archived entries: a wrapping
  // <Tooltip> per entry ran its state and effects for every message on every
  // streamed word, with empty text almost always. The entry element stays first
  // in the fragment either way, so archiving it never rebuilds it — see
  // TimelineEntryHint.tsx.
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

/**
 * A tap on a phone message whose time is hidden shows it; another tap hides it again (density-review D-5). Written
 * straight onto the row's element as `data-time-shown` rather than React state: it is a look, not data, and a
 * re-render of the row must not be spent on it. A tap that lands on something with its own action (a link, a button,
 * a field) or that ends a text selection is left alone.
 */
function toggleTime(e: React.MouseEvent<HTMLDivElement>) {
  const target = e.target as HTMLElement;
  if (target.closest('a, button, input, textarea, select, summary, [role="button"]')) return;
  if (window.getSelection()?.toString()) return;
  const row = e.currentTarget;
  if (row.dataset.timeShown !== undefined) delete row.dataset.timeShown;
  else row.dataset.timeShown = '';
}

export default React.memo(ChatTimelineRow);
