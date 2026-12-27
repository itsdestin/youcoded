// ConversationsTab — past conversations for one project, drawn like Resume browser cards
// (SessionCardDetails.tsx), with no first-message line. The list is fetched and cached by
// ProjectView and passed in.
import React, { useRef } from 'react';
import type { PastSession } from '../../../../shared/types';
import type { TagRecord } from '../../../../shared/tags';
import { SessionCardTags, SessionCardMeta, SessionCardTitle, SESSION_CARD_SURFACE } from '../../SessionCardDetails';
import { useTagRegistry } from '../../../hooks/useTagRegistry';
import { useChunkedReveal } from '../../../hooks/use-chunked-reveal';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';

import { EmptyState, ErrorState } from '../../ui';
import { TabHeading } from '../TabHeading';
import { useScrollFade } from '../../../hooks/useScrollFade';
import { useScreenOpen } from '../../../shoot-mode';
import { DeviceChip } from '../../MeshChatBits';
import { Tooltip } from '../../ui';

interface ConversationsTabProps {
  // Cached by ProjectView. null = still loading.
  conversations: PastSession[] | null;
  onOpenPreview: (session: PastSession) => void;
  /** Why the list could not be read, or null. An empty list with this set is NOT "no conversations". */
  loadError?: string | null;
  onRetry?: () => void;
  /** Chats brought in from another assistant are files here, not conversations. */
  importedChats?: number;
  onShowFiles?: () => void;
}

// Memoised and revealed in chunks: a project can hold 800+ conversations.
const ConversationRow = React.memo(function ConversationRow({ session: c, tagsById, onOpenPreview }: {
  session: PastSession;
  tagsById: ReadonlyMap<string, TagRecord>;
  onOpenPreview: (s: PastSession) => void;
}) {
  const title = c.name?.trim() ? c.name : 'Untitled';
  return (
    // The Resume card's surface; shrink-0 so the scroll box does not clip rows.
    <Tooltip text={title}>
      <button
        type="button"
        onClick={() => onOpenPreview(c)}
        className={`w-full text-left shrink-0 ${SESSION_CARD_SURFACE} px-3 pt-2 pb-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
      >
        <SessionCardTitle title={title} />
        <SessionCardTags session={c} tagsById={tagsById} />
        {/* No project in the trail: the page is one project. */}
        <SessionCardMeta session={c} showProject={false} device={c.mesh ? <DeviceChip fact={c.mesh} /> : undefined} />
      </button>
    </Tooltip>
  );
}, (a, b) => a.session === b.session && a.onOpenPreview === b.onOpenPreview
    // Only this row's own tags matter; other registry changes must not redraw it.
  && (a.session.tags ?? []).every((id) => a.tagsById.get(id) === b.tagsById.get(id)));

function ConversationsTabImpl({ conversations, onOpenPreview, loadError, onRetry, importedChats, onShowFiles }: ConversationsTabProps) {
  const loading = conversations === null;
  const rows = conversations ?? [];
  // Photo-only: `shoot` opens the first preview.
  useScreenOpen('projects/conversations/preview', () => { if (rows[0]) onOpenPreview(rows[0]); });
  // One shared store. refreshOnMount picks up tags made on another device (a sync pull sends no push).
  const registry = useTagRegistry({ refreshOnMount: true });

  // The reveal watches this box, which scrolls at 640px and up. Below that the page's <main>
  // scrolls, so the ref points at nothing (= viewport); the next chunk then arrives when the
  // sentinel is visible rather than 400px early.
  const scrollRef = useRef<HTMLDivElement>(null);
  // Drives the .scroll-mask edge fade.
  useScrollFade(scrollRef);
  const noRoot = useRef<HTMLElement | null>(null);
  const narrow = useNarrowViewport();
  // Constant: no search here, and a project switch remounts the tab.
  const { visible, hasMore, sentinelRef } = useChunkedReveal(rows, {
    resetKey: '',
    rootRef: narrow ? noRoot : scrollRef,
  });

  return (
    <div className="flex flex-col h-full overflow-hidden px-2 sm:px-4 pt-4 pb-4 gap-3 min-w-0 max-sm:h-auto max-sm:overflow-visible">
      {/* Same heading row as the other tabs. */}
      <TabHeading>Recent conversations</TabHeading>
      {loading ? (
        <p className="text-sm text-fg-muted">Loading…</p>
      ) : rows.length === 0 && loadError && onRetry ? (
        // A failed read is not "no conversations".
        <ErrorState variant="inline" message={`Couldn't load this project's conversations: ${loadError}`} onRetry={onRetry} />
      ) : rows.length === 0 && importedChats && onShowFiles ? (
        <EmptyState
          message={importedChats === 1 ? 'Your imported chat is under Files.' : `Your ${importedChats.toLocaleString()} imported chats are under Files.`}
          action={{ label: 'Open Files', onClick: onShowFiles }}
        />
      ) : rows.length === 0 ? (
        <EmptyState message="No conversations in this project yet." />
      ) : (
        <div
          ref={scrollRef}
          // p-2 -m-2 matches FilesTab's scroll box, so all three tabs' scrollbars line up.
          className="scroll-mask scroll-mask--wide flex-1 overflow-auto scrollbar-none max-sm:overflow-visible flex flex-col gap-2 content-start p-2 -m-2"
        >
          {visible.map((c) => (
            <ConversationRow key={c.sessionId} session={c} tagsById={registry.byId} onOpenPreview={onOpenPreview} />
          ))}
          {/* Draws the next chunk. */}
          {hasMore && <div ref={sentinelRef} aria-hidden className="h-px shrink-0" />}
        </div>
      )}
    </div>
  );
}

// memo: ProjectView re-renders on every file change, and both props are stable.
export const ConversationsTab = React.memo(ConversationsTabImpl);
