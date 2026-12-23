// A search result row as edited from its own details popup: the answer it was drawn from is from before.
import { useMemo, useState } from 'react';
import { useRenamedSessions } from '../assistant-settings/use-renamed-sessions';
import type { ResolvedConversation } from '../../../shared/chatsearch-refs';

export function useEditedConversation<T extends ResolvedConversation | undefined>(found: T) {
  const [tags, setTags] = useState<string[] | null>(null);
  const id = found?.status === 'ok' ? found.id : '';
  const title = found?.status === 'ok' ? found.title : '';
  const sources = useMemo(() => (id ? { [id]: title } : {}), [id, title]);
  const renamed = useRenamedSessions(sources);
  const r = found?.status === 'ok'
    ? { ...found, title: renamed[found.id] ?? found.title, tags: tags ?? found.tags }
    : found;
  return { r: r as T, onTags: setTags };
}
