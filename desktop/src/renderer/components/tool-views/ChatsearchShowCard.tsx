import { useEffect } from 'react';
import { useResolvedConversations } from '../../hooks/useResolvedConversations';
import SessionRefActions, { resumeBlockedReason } from './SessionRefActions';
import { useEditedConversation } from './use-edited-conversation';
import { formatRelativeTime } from '../../utils/format-time';
import { COPY } from '../../../shared/chatsearch-refs';
import { useTagLabelIndex, resolveChatsearchTags } from './chatsearch-tags';
import { ChatsearchMetaLine } from './ChatsearchMetaLine';

// ONLY the body (ToolCard draws the header): one conversation, like a find row with a larger
// title.
export default function ChatsearchShowCard({ id, provider: _provider, onUnavailable }: { id: string; provider: string; onUnavailable?: () => void }) {
  const { results, loading, unavailable } = useResolvedConversations([id]);
  const tagIndex = useTagLabelIndex();
  const { r, onTags } = useEditedConversation(results[0]);
  useEffect(() => { if (unavailable) onUnavailable?.(); }, [unavailable, onUnavailable]);
  if (unavailable) return null;
  if (loading) return <div className="px-1 py-2 text-xs text-fg-muted">{COPY.lookingUp(1)}</div>;
  if (!r || r.status !== 'ok') return <div className="px-1 py-2 text-xs text-fg-muted"><span className="font-mono">{id.slice(0, 8)}</span> — {COPY.unknownId}</div>;
  const blocked = resumeBlockedReason(r);
  return (
    <div>
      <h4 className="text-base font-medium text-fg">
        {r.title || <span className="italic text-fg-muted">{COPY.untitled}</span>}
      </h4>
      <ChatsearchMetaLine
        tags={resolveChatsearchTags(r.tags, tagIndex)}
        blocked={blocked}
        project={r.projectName || COPY.noProject}
        date={formatRelativeTime(r.lastActive)}
        className="mt-1"
      />
      <div className="mt-3">
        <SessionRefActions conversation={r} size="md" onTags={onTags} />
      </div>
    </div>
  );
}
