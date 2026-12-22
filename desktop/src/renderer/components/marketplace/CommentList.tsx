// The comment thread under a marketplace item. No Report button: reports cannot key to a
// comment id; takedown is DELETE /admin/comments/:id. React escapes the text.

import React, { useEffect, useMemo, useState } from 'react';
import {
  createMarketplaceApiClient,
  MARKETPLACE_API_HOST,
  type CommentEntry,
} from '../../state/marketplace-api-client';
import { CARD_LEVEL_2, LoadingState, EmptyState, FieldError } from '../ui';
import { Tooltip } from '../ui';

// Public endpoint.
const apiClient = createMarketplaceApiClient({
  host: MARKETPLACE_API_HOST,
  getToken: () => null,
});

function relativeDate(unixSec: number): { text: string; title: string } {
  const d = new Date(unixSec * 1000);
  const days = Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
  const text = days === 0 ? 'today' : days === 1 ? 'yesterday' : days < 14 ? `${days} days ago` : days < 60 ? `${Math.floor(days / 7)} weeks ago` : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return { text, title: d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) };
}

function CommentRow({ c, pluginId, held = false }: { c: CommentEntry; pluginId: string; held?: boolean }) {
  const [avatarFailed, setAvatarFailed] = React.useState(false);
  const when = relativeDate(c.created_at);
  return (
    <div className={`flex flex-col gap-1${held ? ' opacity-80' : ''}`} data-comment data-held={held || undefined}>
      <div className="flex items-center gap-2">
        {c.user_avatar_url && !avatarFailed ? (
          <img src={c.user_avatar_url} alt={c.user_login} onError={() => setAvatarFailed(true)} className="w-6 h-6 rounded-full shrink-0 object-cover" />
        ) : (
          <span className="w-6 h-6 rounded-full bg-accent/20 shrink-0 flex items-center justify-center text-2xs font-bold text-accent">
            {c.user_login.charAt(0).toUpperCase()}
          </span>
        )}
        <span className="text-xs font-medium text-fg">{c.user_login}</span>
        {/* Said in the row: a held comment that just vanishes reads as deleted. */}
        {held && <span className="text-2xs text-fg-muted">Held for review · only you can see it</span>}
        <Tooltip text={when.title}>
          <span className="ml-auto text-2xs text-fg-muted shrink-0">{when.text}</span>
        </Tooltip>
      </div>
      <p className="text-sm text-fg-2 leading-relaxed whitespace-pre-wrap pl-8">{c.text}</p>
    </div>
  );
}

interface CommentListProps {
  pluginId: string;
  refreshKey?: number;
  /** The caller's OWN held comments, never in the public list (state/held-comments.ts). */
  held?: CommentEntry[];
  /** Held ids the public list now contains, so the caller forgets them. */
  onHeldListed?: (ids: string[]) => void;
}

type FetchState =
  | { status: 'loading' }
  | { status: 'empty' }
  | { status: 'loaded'; comments: CommentEntry[]; total?: number }
  | { status: 'error' };

export default function CommentList({ pluginId, refreshKey = 0, held = [], onHeldListed }: CommentListProps) {
  const [state, setState] = useState<FetchState>({ status: 'loading' });

  // Show each once.
  const listedIds = useMemo(
    () => new Set(state.status === 'loaded' ? state.comments.map((c) => c.id) : []),
    [state],
  );
  const heldToShow = held.filter((c) => !listedIds.has(c.id));
  useEffect(() => {
    if (!onHeldListed) return;
    const dup = held.filter((c) => listedIds.has(c.id)).map((c) => c.id);
    if (dup.length > 0) onHeldListed(dup);
  }, [held, listedIds, onHeldListed]);
  const heldRows = heldToShow.map((c) => <CommentRow key={c.id} c={c} pluginId={pluginId} held />);

  useEffect(() => {
    setState({ status: 'loading' });
    const controller = new AbortController();
    let cancelled = false;
    apiClient.listComments(pluginId, controller.signal)
      .then(({ comments, total }) => {
        if (cancelled) return;
        setState(comments.length === 0 ? { status: 'empty' } : { status: 'loaded', comments, total });
      })
      .catch((err: unknown) => {
        if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
        setState({ status: 'error' });
      });
    return () => { cancelled = true; controller.abort(); };
  }, [pluginId, refreshKey]);

  return (
    <div>
      {state.status === 'loading' && <LoadingState variant="inline" what="comments" />}
      {state.status === 'empty' && heldRows.length === 0 && <EmptyState variant="inline" message="No comments yet — ask a question or say how it went." />}
      {state.status === 'empty' && heldRows.length > 0 && <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-4`}>{heldRows}</div>}
      {state.status === 'error' && <FieldError as="p">Couldn't load comments.</FieldError>}
      {state.status === 'loaded' && (
        <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-4`}>
          {heldRows}
          {state.comments.map((c) => <CommentRow key={c.id} c={c} pluginId={pluginId} />)}
          {/* The list is capped at 50; show the cut when `total` is larger (older Workers send none). */}
          {typeof state.total === 'number' && state.total > state.comments.length && (
            <p className="pt-1 text-xs text-fg-muted" data-comments-cut>
              Showing the {state.comments.length} most recent of {state.total.toLocaleString()} comments.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
