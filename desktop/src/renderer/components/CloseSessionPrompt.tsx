import { useCallback, useEffect, useState } from 'react';
import { shareSetting } from '../state/shared-settings';
import { memoWhileClosed } from './memo-while-closed';
import { triggerTip } from './guide/tips';
import { useTagRegistry } from '../hooks/useTagRegistry';
import { SessionHeaderCard, SessionListsCard, SessionTagsCard } from './tags/SessionDetails';
import SessionRenameDialog from './SessionRenameDialog';
import { Button, Callout, Dialog, Toggle } from './ui';
import { META_UNSUPPORTED_FALLBACK, type SessionMetaResult } from '../../shared/types';
import { plainMessage } from '../utils/ipc-error';
import type { SessionStatusColor } from './StatusDot';

// The two reserved flags, in buildResult's order. Priority shows as "Pin to top".
type FlagName = 'priority' | 'complete';
const FLAG_ORDER: FlagName[] = ['priority', 'complete'];

interface Props {
  open: boolean;
  sessionName?: string;
  sessionId?: string | null;
  /** Messages queued behind the running reply: closing drops them. */
  waitingMessages?: number;
  /** What closing would cut off (closeStops). */
  stops?: CloseStops;
  onCancel: () => void;
  // Close WITHOUT writing; offered only after a save failed, so a failing save can't trap the chat.
  onCloseAnyway: () => void;
  // A DELTA against what was loaded: `flags` only those that moved (so they can be cleared),
  // add/removeTagIds, and noteChanged gating the note write.
  onConfirm: (result: {
    flags: Partial<Record<FlagName, boolean>>;
    addTagIds: string[]; removeTagIds: string[]; note: string; noteChanged: boolean;
  }) => void | string[] | Promise<void | string[]>;
  // May return the parts that failed ("lists", "tags", "note"); the prompt stays open.
}

// localStorage key that suppresses the prompt; App.tsx checks it.
export const CLOSE_PROMPT_SUPPRESS_KEY = 'youcoded-close-prompt-disabled';
const SUPPRESS_KEY = CLOSE_PROMPT_SUPPRESS_KEY;

export type CloseStops = 'working' | 'waiting' | undefined;
/** Read off the chat's status dot: green is working, red is stopped until the person acts. Either way the prompt
 *  shows even after "Don't show again", which was an answer about tags and notes, not about losing work. */
export function closeStops(status: SessionStatusColor | undefined, thinking?: boolean): CloseStops {
  if (status === 'red') return 'waiting';
  return status === 'green' || thinking ? 'working' : undefined;
}

// Same cards as Session details, but nothing is written until Close session: they edit local
// state and the caller writes the delta (tag renames/colours still write at once).
function CloseSessionPrompt({ open, sessionName, sessionId, waitingMessages = 0, stops, onCancel, onCloseAnyway, onConfirm }: Props) {
  const [sel, setSel] = useState<Record<FlagName, boolean>>({ priority: false, complete: false });
  // Persisted so the caller can skip the prompt.
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const registry = useTagRegistry();
  const [tagIds, setTagIds] = useState<Set<string>>(new Set());
  // First showing triggers the notes tip.
  useEffect(() => { if (open) { triggerTip('notes'); setFailedParts(null); } }, [open]);
  // Rename opens the shared popup and writes at once.
  const [renaming, setRenaming] = useState(false);
  // Try again re-runs the load.
  const [attempt, setAttempt] = useState(0);
  // A failed read's own words, shown only under Details.
  const [readError, setReadError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  // Writes in flight / parts that did not save.
  const [saving, setSaving] = useState(false);
  const [failedParts, setFailedParts] = useState<string[] | null>(null);
  // Loaded tags/note/flags: the delta's baseline.
  const [original, setOriginal] = useState<{ tags: Set<string>; note: string; flags: Record<FlagName, boolean> }>(
    { tags: new Set(), note: '', flags: { priority: false, complete: false } },
  );
  // False where meta can't be stored (Android). The session is destroyed right after writing, so
  // a refused write would never show: don't offer the controls.
  const [metaSupported, setMetaSupported] = useState(true);
  // Host-supplied wording.
  const [metaReason, setMetaReason] = useState(META_UNSUPPORTED_FALLBACK);
  // A terminal keeps its rename though nothing else of it is stored.
  const [renamable, setRenamable] = useState(false);
  // Wait for getMeta: an early NoteEditor would commit typed text on unmount and be refused.
  const [metaLoaded, setMetaLoaded] = useState(false);

  // Preload current flags, tags and note so applied ones show and can be cleared.
  const EMPTY_FLAGS: Record<FlagName, boolean> = { priority: false, complete: false };
  useEffect(() => {
    if (!open) return;
    setSel({ ...EMPTY_FLAGS });
    setRenaming(false);
    setDontShowAgain(false);
    setReadError(null);
    setMetaSupported(true);
    setRenamable(false);
    setMetaLoaded(false);
    const blank = { tags: new Set<string>(), note: '', flags: { ...EMPTY_FLAGS } };
    if (!sessionId) { setTagIds(new Set()); setNote(''); setOriginal(blank); setMetaLoaded(true); return; }
    let cancelled = false;
    // A failed read must not look blank: typing a note would REPLACE an unseen one. Disable the
    // controls so nothing is written.
    const unreadable = (reason: string) => {
      setTagIds(new Set()); setNote(''); setOriginal(blank);
      setMetaSupported(false);
      setReadError(reason);
      setMetaLoaded(true);
    };
    Promise.resolve(window.claude.session.getMeta(sessionId))
      .then((m: SessionMetaResult) => {
        if (cancelled) return;
        if (m?.unreadable) { unreadable(m.unreadable); return; }
        const tags = new Set(m?.tags ?? []);
        // No `flags` (Android, older peer): none set.
        const flags: Record<FlagName, boolean> = {
          priority: !!m?.flags?.priority,
          complete: !!m?.flags?.complete,
        };
        setTagIds(new Set(tags));
        setNote(m?.note ?? '');
        setSel({ ...flags });
        setOriginal({ tags, note: m?.note ?? '', flags });
        // Missing = older backend: assume supported.
        setMetaSupported(m?.supported !== false);
        setMetaReason(m?.unsupportedReason || META_UNSUPPORTED_FALLBACK);
        setRenamable(!!m?.renamable);
        setMetaLoaded(true);
      })
      .catch((err: unknown) => { if (!cancelled) unreadable(plainMessage(err)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId, attempt]);

  // Flags and tag delta vs. baseline. Stable for the Enter effect.
  const buildResult = useCallback(() => ({
    flags: Object.fromEntries(
      FLAG_ORDER.filter((f) => sel[f] !== original.flags[f]).map((f) => [f, sel[f]]),
    ) as Partial<Record<FlagName, boolean>>,
    addTagIds: [...tagIds].filter((id) => !original.tags.has(id)),
    removeTagIds: [...original.tags].filter((id) => !tagIds.has(id)),
    note,
    noteChanged: note !== original.note,
  }), [sel, tagIds, note, original]);

  // Shared by button and Enter so "Don't show again" is never skipped.
  const confirm = async () => {
    if (saving) return; // a second Enter / click while writing
    // Persist suppression first.
    if (dontShowAgain) { localStorage.setItem(SUPPRESS_KEY, '1'); shareSetting(SUPPRESS_KEY); }
    setSaving(true);
    try {
      const failed = await onConfirm(buildResult());
      setFailedParts(Array.isArray(failed) && failed.length > 0 ? failed : null);
    } catch (e) {
      // Say so; don't guess a cause.
      console.warn('[CloseSessionPrompt] closing failed', e);
      setFailedParts([]);
    } finally { setSaving(false); }
  };

  if (!open) return null;

  // Names what the caller reported failed.
  const failedText = failedParts === null ? '' : failedParts.length === 0 ? 'your choices' : failedParts.length === 1 ? failedParts[0] : `${failedParts.slice(0, -1).join(', ')} and ${failedParts[failedParts.length - 1]}`;

  const toggleTag = (id: string, next: boolean) =>
    setTagIds((prev) => { const s = new Set(prev); if (next) s.add(id); else s.delete(id); return s; });
  const name = sessionName || 'Untitled session';
  const tagsProps = { registry, appliedIds: tagIds, onToggleTag: toggleTag };
  const rename = sessionId ? () => setRenaming(true) : undefined;

  return (
    <>
      {/* The Dialog owns the scroll, footer and Enter (only when top popup and no control has the
          keyboard), so no useEscClose here: its entry must stay the top one. */}
      <Dialog screen="chat/close-session" open onClose={onCancel} size="panel" title="Close session"
        onEnter={confirm}
        footer={
          // Dialog has a ✕, so no Cancel.
          <div className="flex items-center justify-between gap-3">
            {/* Suppresses the prompt on future closes. */}
            <label className="flex items-center gap-2 text-2xs text-fg-muted whitespace-nowrap cursor-pointer">
              <Toggle checked={dontShowAgain} onChange={setDontShowAgain} aria-label="Don't show again" />
              Don't show again
            </label>
            <Button size="sm" className="whitespace-nowrap" onClick={confirm} disabled={saving}>Close session</Button>
          </div>
        }>
            {stops && (
              <Callout tone="warning">{stops === 'working' ? 'Still working.' : 'Waiting for you.'} Closing stops it.</Callout>
            )}
            {waitingMessages > 0 && (
              <Callout tone="warning">{waitingMessages === 1 ? '1 waiting message' : `${waitingMessages} waiting messages`} won’t be sent.</Callout>
            )}
            {failedParts !== null && (
              // The chat is still open: Try again rewrites; Close anyway drops only what won't save.
              <Callout tone="danger" role="alert" actionsPlacement="below"
                actions={<>
                  <Button size="sm" onClick={confirm} disabled={saving}>Try again</Button>
                  <Button size="sm" variant="secondary" onClick={onCloseAnyway} disabled={saving}>Close anyway</Button>
                </>}>
                {`Couldn’t save ${failedText}. This chat is still open.`}
              </Callout>
            )}
            {!metaLoaded ? null : !metaSupported ? (
              <>
                {/* The notice sits inside the name card. Read failure: what still works, Try again,
                    Details. Unsupported host: information only. No note shown, so nothing suggests it
                    is empty or editable. */}
                <SessionHeaderCard name={name} note="" onRename={renamable ? rename : undefined}>
                  {readError !== null ? (
                    <>
                      {/* Details folds inside the error box. */}
                      <Callout tone="danger" actionsPlacement="below" details={readError}
                        actions={<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}>
                        Couldn’t load this conversation’s tags and note, so they can’t be changed here. Closing it still works.
                      </Callout>
                    </>
                  ) : (
                    <Callout tone="info">{metaReason}</Callout>
                  )}
                </SessionHeaderCard>
              </>
            ) : (
              <>
                {/* Local edits; Close session commits. */}
                <SessionHeaderCard name={name} onRename={rename} note={note} onNote={setNote} />
                <SessionTagsCard {...tagsProps} />
                {/* Same card as Session details; switches are local until Close session. */}
                <SessionListsCard
                  pin={{ pinned: sel.priority, onPin: (next) => setSel((prev) => ({ ...prev, priority: next })) }}
                  complete={{ done: sel.complete, onComplete: (next) => setSel((prev) => ({ ...prev, complete: next })) }} />
              </>
            )}
      </Dialog>
      {renaming && sessionId && <SessionRenameDialog id={sessionId} name={name} onClose={() => setRenaming(false)} />}
    </>
  );
}

// Always mounted, so memoWhileClosed skips re-renders while closed.
export default memoWhileClosed(CloseSessionPrompt);
