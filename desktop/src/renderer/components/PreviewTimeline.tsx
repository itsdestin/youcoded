// Read-only timeline for a previewed past conversation, drawn with the chat's own components so
// it looks as it will after resume, minus live-only entries. MUST mirror ChatView.tsx's
// `state.timeline.map` (and useBuddyFeed.ts).
import React from 'react';
import UserMessage from './UserMessage';
import SpecialistReportCard from './SpecialistReportCard';
import AssistantTurnBubble from './AssistantTurnBubble';
import UsageCard from './UsageCard';
import SystemMarker from './SystemMarker';
import SkillInvocationCard from './SkillInvocationCard';
import { shouldRenderAssistantTurn, type SessionChatState } from '../state/chat-types';
import { findArchiveBoundary } from '../state/archive-boundary';
import { projectTimeline } from '../state/timeline-presentation';
import { useTheme } from '../state/theme-context';
import type { SessionProvider } from '../../shared/types';
import type { EntryFolding } from '../hooks/use-entry-folding';

export default function PreviewTimeline({ state, sessionId, provider, folding }: {
  state: SessionChatState;
  /** previewSessionKey, never a live id, so chips and cards look up nothing running. */
  sessionId: string;
  provider: SessionProvider;
  /** Entry folding (use-entry-folding.ts). */
  folding?: EntryFolding;
}) {
  const { showTimestamps } = useTheme();
  // Same boundary rows as the live chat.
  const presentation = React.useMemo(() => projectTimeline(state.timeline, state.assistantTurns), [state.timeline, state.assistantTurns]);
  const { index: lastArchiveIdx } = React.useMemo(() => findArchiveBoundary(presentation.timeline), [presentation.timeline]);
  return (
    <>
      {presentation.timeline.map((entry, idx) => {
        let key: string;
        let content: React.ReactNode;
        switch (entry.kind) {
          case 'user':
            key = entry.message.id;
            content = entry.injected ? (
              <SpecialistReportCard message={entry.message} injected={entry.injected} meta={entry.injectedMeta}
                sessionId={sessionId} showTimestamps={showTimestamps} />
            ) : (
              <UserMessage message={entry.message} sessionId={sessionId} showTimestamps={showTimestamps} />
            );
            break;
          case 'assistant-turn': {
            const turn = presentation.assistantTurns.get(entry.turnId);
            if (!shouldRenderAssistantTurn(turn)) return null;
            key = entry.turnId;
            content = (
              <AssistantTurnBubble turn={turn} toolGroups={state.toolGroups} toolCalls={state.toolCalls}
                sessionId={sessionId} provider={provider} showTimestamps={showTimestamps} />
            );
            break;
          }
          case 'usage-card':
            key = entry.snapshot.entryId;
            content = <UsageCard snapshot={entry.snapshot} />;
            break;
          case 'system-marker':
            key = entry.marker.id;
            content = <SystemMarker marker={entry.marker} />;
            break;
          case 'skill-invocation':
            key = entry.id;
            content = (
              <SkillInvocationCard skillId={entry.skillId} displayName={entry.displayName} args={entry.args}
                skillPath={entry.skillPath} sessionId={sessionId} />
            );
            break;
          // Live-only entries never come from disk, and their buttons would act on nothing.
          default:
            return null;
        }
        // Same fade as ChatView above the last /clear or /compact.
        const archived = lastArchiveIdx >= 0 && idx < lastArchiveIdx;
        // Same fold as ChatView; this has no virtualization. registerEntry is stable as a ref.
        const folded = folding?.isFolded(key) ?? false;
        const foldHeight = folded ? folding!.heightOf(key) : undefined;
        return (
          // ChatView's wrapper classes; theme glass keys on `in-view`.
          <div key={key} ref={folding?.registerEntry} data-entry-key={key}
            className={`timeline-entry in-view${archived ? ' opacity-60' : ''}`}
            style={folded && foldHeight ? { height: foldHeight } : undefined}>
            {folded && foldHeight ? null : content}
          </div>
        );
      })}
    </>
  );
}
