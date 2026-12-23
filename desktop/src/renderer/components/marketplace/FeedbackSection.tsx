// Feedback: 👍/👎 (needs install + sign-in, as the server enforces) plus comments (sign-in
// only). Copy rule: "Helpful 92%" then a muted "402 votes".
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAccount } from '../../state/account-context';
import { useMarketplaceStats } from '../../state/marketplace-stats-context';
import { forgetHeldComments, readHeldComments, rememberHeldComment, type HeldComment } from '../../state/held-comments';
import type { CommentEntry } from '../../state/marketplace-api-client';
import { Button, ErrorState, FieldError, InputGroup } from '../ui';
import { plainMessage } from '../../utils/ipc-error';
import CommentList from './CommentList';
import SignInPromptModal from './SignInPromptModal';
import { Tooltip } from '../ui';

/** Null where localStorage is unavailable (some WebViews throw on the accessor). */
function heldStorage(): Storage | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export function ThumbIcon({ down = false }: { down?: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={down ? { transform: 'scaleY(-1)' } : undefined} aria-hidden>
      <path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" />
      <path d="M7 10l4-7a2 2 0 0 1 2 2v4h5.5a2 2 0 0 1 2 2.3l-1.2 7a2 2 0 0 1-2 1.7H7" />
    </svg>
  );
}

/** Null with no votes, so nothing renders instead of "0%". */
export function thumbsSummary(up?: number, down?: number): { pct: number; total: number; up: number } | null {
  const u = up ?? 0; const d = down ?? 0;
  const total = u + d;
  if (total === 0) return null;
  return { pct: Math.round((u / total) * 100), total, up: u };
}

/** Below this a percentage misleads. */
export const MIN_VOTES_FOR_PCT = 5;

/** Cards show the percentage only; below MIN_VOTES_FOR_PCT the raw count ("1", not "100%"). */
export function ThumbsSummary({ up, down, size = 'sm', showTotal = false }: { up?: number; down?: number; size?: 'sm' | 'md'; showTotal?: boolean }) {
  const s = thumbsSummary(up, down);
  if (!s) return null;
  const cls = size === 'md' ? 'text-sm' : 'text-xs';
  const low = s.total < MIN_VOTES_FOR_PCT;
  const title = low
    ? `${s.up} of ${s.total} ${s.total === 1 ? 'person' : 'people'} who installed this found it helpful`
    : `${s.pct}% of ${s.total.toLocaleString()} people who installed this found it helpful`;
  return (
    <Tooltip text={title}>
      <span className={`inline-flex items-center gap-1 ${cls} text-fg-dim whitespace-nowrap`} data-thumbs>
        <span className="inline-flex text-fg-dim"><ThumbIcon /></span>
        <span className="text-fg-2">{low ? s.up : `${s.pct}%`}</span>
        {showTotal && !low && <span className="text-fg-muted ml-1">{s.total.toLocaleString()}</span>}
      </span>
    </Tooltip>
  );
}

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** Low-count words only: null at or above MIN_VOTES_FOR_PCT and with no votes. */
export function thumbsLabel(up?: number, down?: number): string | null {
  const u = up ?? 0, d = down ?? 0, total = u + d;
  if (total === 0 || total >= MIN_VOTES_FOR_PCT) return null;
  return d === 0 ? `${people(u)} found this helpful` : `${u} of ${people(total)} found this helpful`;
}

type FeedbackPart = 'all' | 'votes' | 'comments';

type FeedbackProps = {
  pluginId: string;
  installed: boolean;
  /** The detail page draws votes and comments as two instances. */
  part?: FeedbackPart;
};

// WHY keyed by plugin: navigating pack <-> member without a remount would leak drafts and
// in-flight replies onto the new plugin.
export default function KeyedFeedbackSection(props: FeedbackProps) {
  return <FeedbackSection key={props.pluginId} {...props} />;
}

function FeedbackSection({ pluginId, installed, part = 'all' }: FeedbackProps) {
  const stats = useMarketplaceStats();
  const auth = useAccount();

  const [vote, setVote] = useState<'up' | 'down' | null>(null);
  const [saving, setSaving] = useState(false);
  const [voteError, setVoteError] = useState<string | null>(null);
  // POST /thumbs returns totals, so the number moves at once; /stats until you vote.
  const [localTotals, setLocalTotals] = useState<{ up: number; down: number } | null>(null);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const [commentNote, setCommentNote] = useState<{ kind: 'held' | 'error'; text: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [signIn, setSignIn] = useState<null | 'vote' | 'comment'>(null);
  // This account's held-for-review comments: the public list omits them, so they come from this device's record.
  const [held, setHeld] = useState<HeldComment[]>([]);
  const userId = auth.signedIn ? auth.user?.id ?? null : null;

  const s = stats.plugins[pluginId];
  const up = localTotals?.up ?? s?.thumbs_up ?? 0;
  const down = localTotals?.down ?? s?.thumbs_down ?? 0;
  const summary = thumbsSummary(up, down);
  const lowCountLabel = thumbsLabel(up, down);

  // Load the vote already cast, or the buttons read as "didn't save". No vote without install.
  useEffect(() => {
    if (!auth.signedIn || !installed || part === 'comments') { setVote(null); return; }
    let live = true;
    void window.claude.marketplaceApi
      .myThumb(pluginId)
      .then((r) => {
        if (!live || !r.ok) return;
        setVote(r.value.vote);
        // Push into the stats context too, so the card behind updates.
        stats.applyThumbs(pluginId, r.value.thumbs_up, r.value.thumbs_down);
        // Take the totals too: /stats (max-age=300) predates the vote, giving a lit thumb beside
        // "No votes yet".
        setLocalTotals({ up: r.value.thumbs_up, down: r.value.thumbs_down });
      })
      .catch(() => undefined);   // a failed read leaves the buttons unlit
    return () => { live = false; };
  }, [pluginId, auth.signedIn, installed, part]);

  useEffect(() => { setLocalTotals(null); setVoteError(null); setCommentNote(null); }, [pluginId]);

  // Held comments belong to (account, plugin).
  useEffect(() => {
    const storage = heldStorage();
    setHeld(userId && storage ? readHeldComments(storage, userId, pluginId) : []);
  }, [userId, pluginId]);

  // The Worker never returned these rows, so fill in the author.
  const heldRows = useMemo<CommentEntry[]>(() => held.map((c) => ({
    id: c.id,
    user_id: userId ?? '',
    user_login: auth.user?.display_name || auth.user?.login || 'You',
    user_avatar_url: auth.user?.avatar_url ?? '',
    text: c.text,
    created_at: c.created_at,
  })), [held, userId, auth.user]);

  // Now approved and listed: drop the local copy.
  const onHeldListed = useCallback((ids: string[]) => {
    const storage = heldStorage();
    setHeld((prev) => userId && storage ? forgetHeldComments(storage, userId, pluginId, ids) : prev.filter((c) => !ids.includes(c.id)));
  }, [userId, pluginId]);

  // Through marketplaceApi: the token lives in main. `saving` stops overlapping writes, where
  // the last RESPONSE would win instead of the last click.
  const castVote = (v: 'up' | 'down') => {
    if (saving) return;
    if (!auth.signedIn) { setSignIn('vote'); return; }
    const previous = vote;
    const next = vote === v ? null : v;
    setVote(next); setSaving(true); setVoteError(null);
    const failed = (msg: string) => { setVote(previous); setVoteError(msg); };
    window.claude.marketplaceApi
      .thumb({ plugin_id: pluginId, value: next })
      .then((r) => {
        if (r.ok) {
          // Use this response. No stats.refresh(): /stats is max-age=300, and refresh raises a global
          // loading flag.
          setLocalTotals({ up: r.value.thumbs_up, down: r.value.thumbs_down });
          // Push to shared stats so the card matches.
          stats.applyThumbs(pluginId, r.value.thumbs_up, r.value.thumbs_down);
          return;
        }
        // A vote that did not save must not look saved.
        failed(r.status === 403
          ? 'Install it first — only people who have used it can vote.'
          : "Couldn't save your vote. Try again.");
      })
      .catch(() => failed("Couldn't save your vote. Try again."))
      .finally(() => setSaving(false));
  };

  const post = () => {
    const text = draft.trim();
    if (!text) return;
    if (!auth.signedIn) { setSignIn('comment'); return; }
    setPosting(true);
    setCommentNote(null);
    window.claude.marketplaceApi
      .comment({ plugin_id: pluginId, text })
      .then((r) => {
        if (!r.ok) {
          // Keep the draft.
          setCommentNote({ kind: 'error', text: "Couldn't post your comment. Try again." });
          return;
        }
        setDraft('');
        setRefresh((n) => n + 1);
        // A held comment is never listed: say so, or it looks like a bug.
        if (r.value.hidden) {
          setCommentNote({ kind: 'held', text: "Posted. It's held for review." });
          // Keep it in the thread as held; the response has no timestamp.
          const entry: HeldComment = { id: r.value.id, text, created_at: Math.floor(Date.now() / 1000) };
          const storage = heldStorage();
          setHeld((prev) => userId && storage
            ? rememberHeldComment(storage, userId, pluginId, entry)
            : [entry, ...prev.filter((c) => c.id !== entry.id)]);
        }
      })
      .catch(() => setCommentNote({ kind: 'error', text: "Couldn't post your comment. Try again." }))
      .finally(() => setPosting(false));
  };

  const voteReason = !installed
    ? 'Install it first — only people who have used it can vote'
    : !auth.signedIn ? 'Sign in to vote' : undefined;

  // Percentage and count, or plain words under the minimum. If totals failed to load, claim
  // nothing: "No votes yet" would be false.
  const statsFailed = !!stats.error && !s && !localTotals;
  const voteSummary = lowCountLabel
    ? <span className="text-fg-2">{lowCountLabel}</span>
    : summary
      ? <span className="text-fg-2"><span className="font-medium text-fg">{summary.pct}%</span> found it helpful <span className="text-fg-muted">· {summary.total.toLocaleString()} votes</span></span>
      : statsFailed ? null : <span className="text-fg-dim">No votes yet</span>;

  const voteButtons = (
    <div className="flex items-center gap-1.5 shrink-0" role="group" aria-label="Was this helpful?">
      <Button variant="secondary" size="sm" onClick={() => castVote('up')} disabled={!installed || saving} title={voteReason ?? 'Helpful'} aria-pressed={vote === 'up'} className={vote === 'up' ? 'ring-1 ring-accent' : ''}>
        <ThumbIcon /> Helpful
      </Button>
      <Button variant="secondary" size="sm" onClick={() => castVote('down')} disabled={!installed || saving} title={voteReason ?? 'Not for me'} aria-pressed={vote === 'down'} className={vote === 'down' ? 'ring-1 ring-accent' : ''}>
        <ThumbIcon down /> Not for me
      </Button>
    </div>
  );

  // The reason sits under the words and is visible: Android has no hover.
  const reasonLine = voteError
    ? <FieldError as="p" className="mt-1">{voteError}</FieldError>
    : voteReason ? <p className="text-xs text-fg-muted mt-0.5">{voteReason}</p> : null;

  const votes = (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-x-3 gap-y-2 flex-wrap">
        <div className="min-w-0 text-sm">
          {voteSummary}
          {reasonLine}
        </div>
        {voteButtons}
      </div>
      {statsFailed && (
        <ErrorState variant="inline" message={`Couldn't load the votes: ${plainMessage(stats.error)}`} onRetry={() => { void stats.refresh(); }} />
      )}
    </div>
  );

  const comments = (
    <div className="flex flex-col gap-3">
      <CommentList pluginId={pluginId} refreshKey={refresh} held={heldRows} onHeldListed={onHeldListed} />
      {/* The box's action sits inside it. Enter posts. */}
      <InputGroup>
        <InputGroup.Field
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          // isComposing: Enter that confirms an IME word must not post.
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); post(); } }}
          placeholder={auth.signedIn ? 'Ask a question or say how it went…' : 'Sign in to comment'}
          aria-label="Write a comment"
        />
        <Button size="sm" aria-label="Post comment" onClick={post} disabled={posting || draft.trim().length === 0} title={!auth.signedIn ? 'Sign in to comment' : undefined}>
          {posting ? 'Posting…' : 'Post'}
        </Button>
      </InputGroup>
      <p className="text-2xs text-fg-muted">Comments are public under your name and can’t be removed one by one.</p>
      {commentNote && (
        commentNote.kind === 'error'
          ? <FieldError as="p">{commentNote.text}</FieldError>
          : <p className="text-xs text-fg-muted" role="status">{commentNote.text}</p>
      )}
    </div>
  );

  return (
    // No label or card: the detail page already supplies both.
    <div data-feedback={part} className="flex flex-col gap-4">
      {part !== 'comments' && votes}
      {part !== 'votes' && comments}
      <SignInPromptModal
        open={signIn !== null}
        onClose={() => setSignIn(null)}
        title={signIn === 'vote' ? 'Sign in to vote' : 'Sign in to comment'}
        message={signIn === 'vote' ? 'Votes are tied to your account so each person counts once.' : 'Comments show your marketplace handle.'}
      />
    </div>
  );
}
