// The metadata line shared by chatsearch rows: tags (kept even when blocked), then project and
// date, or the blocked-resume sentence.
import { TagChip } from '../tags/TagChip';
import type { ChipTag } from './chatsearch-tags';

export function ChatsearchMetaLine({ tags, blocked, project, date, className = '' }: {
  tags: ChipTag[];
  blocked: string | null;
  project: string;
  date: string;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-center gap-1 text-3xs text-fg-muted min-w-0 ${className}`}>
      {tags.map((t, i) => <TagChip key={`${t.label}-${i}`} tag={t} />)}
      {blocked ? (
        <span className="truncate">{blocked}</span>
      ) : (
        <>
          <span className="truncate">{project}</span>
          <span className="shrink-0 ml-auto">{date}</span>
        </>
      )}
    </div>
  );
}
