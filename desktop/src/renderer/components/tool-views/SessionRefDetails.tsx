// The Session details popup for a past conversation the assistant found: rename, tags, note, pin and complete,
// with the same editor and writers as the Resume list.
import { useEffect, useState } from 'react';
import { Dialog, ErrorState, LoadingState } from '../ui';
import { SessionDetails } from '../tags/SessionDetails';
import SessionRenameDialog from '../SessionRenameDialog';
import { namingApi } from '../assistant-settings/naming-api';
import { usePreviewMeta } from '../../hooks/usePreviewMeta';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { COPY, type ResolvedConversation } from '../../../shared/chatsearch-refs';

type Ok = Extract<ResolvedConversation, { status: 'ok' }>;

export default function SessionRefDetails({ conversation: c, open, onClose, onTags }: {
  conversation: Ok;
  open: boolean;
  onClose: () => void;
  /** The tag labels as they now stand, so the result row does not show the old ones. */
  onTags?: (labels: string[]) => void;
}) {
  const registry = useTagRegistry();
  const meta = usePreviewMeta(c.id);
  const [renaming, setRenaming] = useState(false);
  const name = c.title || COPY.untitled;

  // Only after an edit: until then the row's own tags are as good.
  const [edited, setEdited] = useState(false);
  useEffect(() => {
    if (!edited || meta.loading || meta.unreadable) return;
    onTags?.(meta.tags.map((id) => registry.byId.get(id)?.label).filter((l): l is string => !!l).sort());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onTags is a state setter; tags and registry are what change.
  }, [edited, meta.tags, meta.loading, meta.unreadable, registry.byId]);

  return (
    <>
      <Dialog noScreen="Session details again, from a search result card; photographed as chat/resume/organize" open={open} onClose={onClose} title="Session details" size="panel">
        {/* An unreadable note is reported, never opened empty: a save writes the whole note. */}
        {meta.unreadable ? (
          <ErrorState variant="inline" message={`Couldn't load this conversation's tags and note: ${meta.unreadable}`} onRetry={meta.reload} />
        ) : meta.loading ? (
          <LoadingState what="tags and note" />
        ) : (
          <SessionDetails
            name={name}
            onRename={namingApi() ? () => setRenaming(true) : undefined}
            lastActive={c.lastActive}
            chat={{ sessionId: c.id, provider: c.provider, projectSlug: c.projectSlug }}
            appliedIds={new Set(meta.tags)}
            onToggleTag={(id, next) => { setEdited(true); void meta.toggleTag(id, next); }}
            registry={registry}
            note={meta.note}
            onNote={(text) => void meta.saveNote(text)}
            pin={{ pinned: !!meta.flags.priority, onPin: (next) => void meta.toggleFlag('priority', next) }}
            complete={{ done: !!meta.flags.complete, onComplete: (next) => void meta.toggleFlag('complete', next) }}
          />
        )}
      </Dialog>
      {renaming && <SessionRenameDialog id={c.id} name={name} onClose={() => setRenaming(false)} />}
    </>
  );
}
