// Past conversations the assistant names: it writes a fenced `conversations` block and this
// draws the search card's rows there. Not a tool, so both lanes work.
import { useResolvedConversations } from '../../hooks/useResolvedConversations';
import { useTagLabelIndex } from './chatsearch-tags';
import { ChatsearchRow } from './ChatsearchFindCard';
import { COPY } from '../../../shared/chatsearch-refs';

export default function ChatsearchRefBlock({ shortIds }: { shortIds: string[] }) {
  const { results, loading, unavailable } = useResolvedConversations(shortIds);
  const tagIndex = useTagLabelIndex();

  // Nothing to resolve (or Android): render nothing, not an empty box.
  if (!shortIds.length || unavailable) return null;
  if (loading) return <div className="my-2 text-xs text-fg-muted">{COPY.lookingUp(shortIds.length)}</div>;

  const rows = results.filter((r) => r.status === 'ok');
  if (!rows.length) return null;

  return (
    // `conv-refs`: buddy.css drops the frame.
    <div className="conv-refs my-2 rounded-lg border border-edge bg-well overflow-hidden">
      <ul className="flex flex-col gap-1.5 p-2">
        {rows.map((r, i) => <ChatsearchRow key={r.status === 'ok' ? r.id : i} r={r} tagIndex={tagIndex} />)}
      </ul>
    </div>
  );
}
