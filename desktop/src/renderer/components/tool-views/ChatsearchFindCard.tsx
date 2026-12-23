import { useEffect } from 'react';
import { useResolvedConversations } from '../../hooks/useResolvedConversations';
import SessionRefActions, { resumeBlockedReason } from './SessionRefActions';
import { useEditedConversation } from './use-edited-conversation';
import { formatRelativeTime } from '../../utils/format-time';
import { COPY } from '../../../shared/chatsearch-refs';
import { useTagLabelIndex, resolveChatsearchTags } from './chatsearch-tags';
import { ChatsearchMetaLine } from './ChatsearchMetaLine';
import type { TagRecord } from '../../../shared/tags';
import type { ResolvedConversation } from '../../../shared/chatsearch-refs';

// ONLY the rows: ToolCard's header already has the title and chevron.
export function ChatsearchRow({ r: found, tagIndex }: { r: ResolvedConversation; tagIndex: Map<string, TagRecord> }) {
  const { r, onTags } = useEditedConversation(found);
  // Hide a conversation this device never heard of; the header still counts it.
  if (r.status !== 'ok') return null;
  const blocked = resumeBlockedReason(r);
  return (
    <li className="rounded-md bg-inset/50 px-2.5 py-2 flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="text-xs truncate text-fg">
          {r.title || <span className="italic text-fg-muted">{COPY.untitled}</span>}
        </div>
        <ChatsearchMetaLine
          tags={resolveChatsearchTags(r.tags, tagIndex)}
          blocked={blocked}
          project={r.projectName || COPY.noProject}
          date={formatRelativeTime(r.lastActive)}
          className="mt-0.5"
        />
      </div>
      <SessionRefActions conversation={r} onTags={onTags} />
    </li>
  );
}

/** Cap of ten rows, then scroll. */
const VISIBLE_ROWS = 10;
const ROWS_MAX_H = VISIBLE_ROWS * 49 + (VISIBLE_ROWS - 1) * 4;

export default function ChatsearchFindCard({ shortIds, onUnavailable }: { shortIds: string[]; onUnavailable?: () => void }) {
  const { results, loading, unavailable } = useResolvedConversations(shortIds);
  // One registry load shared by the rows.
  const tagIndex = useTagLabelIndex();
  useEffect(() => { if (unavailable) onUnavailable?.(); }, [unavailable, onUnavailable]);
  if (unavailable) return null; // ToolBody falls back to plain Bash
  if (loading) return <div className="px-1 py-2 text-xs text-fg-muted">{COPY.lookingUp(shortIds.length)}</div>;
  // Count hidden rows, never drop silently.
  const hidden = results.filter((r) => r.status !== 'ok').length;
  const scrolls = results.filter((r) => r.status === 'ok').length > VISIBLE_ROWS;
  return (
    <>
      {/* Inline style: Tailwind cannot generate a class built from a constant. */}
      <ul
        className={`space-y-1${scrolls ? ' scroll-mask-y overflow-y-auto pr-1' : ''}`}
        style={scrolls ? { maxHeight: ROWS_MAX_H } : undefined}
      >
        {results.map((r, i) => <ChatsearchRow key={shortIds[i] ?? i} r={r} tagIndex={tagIndex} />)}
      </ul>
      {hidden > 0 && <div className="px-1 pt-1 text-3xs text-fg-muted">{COPY.hiddenNotHere(hidden)}</div>}
    </>
  );
}
