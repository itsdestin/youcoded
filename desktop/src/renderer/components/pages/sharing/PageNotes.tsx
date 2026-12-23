// The notes for the assistant that came with someone else's page (page.md): the slim strip above the page
// chat's message box, the Read popup, and the line in Page settings. Drawn as ShareDesignsR3 (strip and popup)
// and ShareDesignsR4 (settings line); approved in words 2026-12-08 ("shown once: Allow, or Don't use. You can
// change that any time in Page settings"). Main decides whether the assistant gets them (share-record.ts).
import { useCallback, useEffect, useState } from 'react';
import { Button, Callout, CARD_LEVEL_1, Dialog, ErrorState, SectionLabel, SettingRow, Toggle } from '../../ui';
import type { PageNotes } from '../../../../shared/page-share-types';
import { isRemoteMode } from '../../../platform';
import { pageShareBridge, pageShareChanged, usePageShareSignal } from './use-page-share';

interface NotesControl {
  notes: PageNotes | null;
  error: string | null;
  busy: boolean;
  answer: (allow: boolean) => Promise<void>;
  retry: () => void;
}

/** `refreshKey` changes when the page's files may have changed (an update, an edit), so the notes are read again. */
export function usePageNotes(pageId: string | null, refreshKey?: unknown): NotesControl {
  const [state, setState] = useState<{ pageId: string; notes: PageNotes } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const retry = useCallback(() => { setError(null); setTick((t) => t + 1); }, []);
  usePageShareSignal(pageId, retry);
  useEffect(() => { setError(null); }, [pageId]);
  useEffect(() => {
    if (pageId === null) return;
    let live = true;
    // benign: a host with no notes channel, or a read that fails, shows nothing; the notes stay unread by the assistant.
    void pageShareBridge()?.notes?.(pageId).then((a) => { if (live && a.ok) setState({ pageId, notes: a }); }).catch(() => {});
    return () => { live = false; };
  }, [pageId, tick, refreshKey]);
  const notes = state && state.pageId === pageId ? state.notes : null;
  const answer = useCallback(async (allow: boolean) => {
    const b = pageShareBridge();
    if (!b || pageId === null || !notes) return;
    setBusy(true); setError(null);
    try {
      const r = await b.answerNotes(pageId, allow, notes.hash);
      if (r.ok) pageShareChanged(pageId);
      else { setError(r.message); setTick((t) => t + 1); }
    } catch { setError('Your answer was not saved.'); }
    finally { setBusy(false); }
  }, [pageId, notes]);
  return { notes, error, busy, answer, retry };
}

/** Stands where an Allow would be on a paired phone or browser: the computer refuses it there (ipc/page-sharing.ts). */
const FinishOnComputer = ({ size }: { size?: 'sm' }) => <Button size={size} disabled data-finish-on-computer>Finish on your computer</Button>;

/** What "Read" opens: the notes as written (plain text, so nothing in them is hidden by formatting), and the two answers. */
function NotesDialog({ control, open, onClose }: { control: NotesControl; open: boolean; onClose: () => void }) {
  const press = (allow: boolean) => { onClose(); void control.answer(allow); };
  return (
    <Dialog open={open} onClose={onClose} size="panel" layer={3} noScreen="only for someone else's page that carries notes; drawn as pages/page/page-money/r3-notes-b-read"
      title="Notes for the assistant" subtitle="Written by the page’s author"
      footer={<div className="flex items-center justify-end gap-2">
        <Button variant="secondary" disabled={control.busy} onClick={() => press(false)}>Don’t use</Button>
        {isRemoteMode() ? <FinishOnComputer /> : <Button disabled={control.busy} onClick={() => press(true)}>Allow</Button>}
      </div>}>
      <div className={`${CARD_LEVEL_1} p-3 text-sm text-fg-2 leading-relaxed whitespace-pre-wrap break-words select-text`}>{control.notes?.text}</div>
    </Dialog>
  );
}

/** What each running chat was started with: the answer as it stood when the chat was first shown. WHY outside the
 *  strip: hiding the chat unmounts it, and the chat is still running on what it was started with. */
const startedWith = new Map<string, boolean>();

/** The strip above the page chat's message box. A chat is given its instructions when it starts, so an answer
 *  given while one is open applies to the next one; the strip says so and offers it. */
export function PageNotesStrip({ control, sessionId, onNewChat }: { control: NotesControl; sessionId: string | null; onNewChat: () => void }) {
  const [reading, setReading] = useState(false);
  const { notes } = control;
  const used = notes?.state === 'allowed';
  useEffect(() => {
    if (sessionId && notes && !startedWith.has(sessionId)) startedWith.set(sessionId, used);
  }, [sessionId, notes, used]);
  if (!notes || notes.state === 'none' || !sessionId) return null;
  const stale = (startedWith.get(sessionId) ?? used) !== used;
  if (notes.state === 'allowed' && !stale) return null;
  const words = notes.state === 'waiting'
    ? (notes.changed ? 'The notes for the assistant changed.' : 'This page came with notes for the assistant.')
    : notes.state === 'declined'
      ? (stale ? 'The assistant stops using this page’s notes in your next new chat.' : 'The assistant is not using this page’s notes.')
      : 'The assistant reads this page’s notes in your next new chat.';
  const newChat = <Button size="sm" variant="secondary" onClick={onNewChat}>New chat</Button>;
  return (
    // WHY an opaque backing (bg-canvas): the notice is tinted, and the chat's words would show through it.
    <div className="flex flex-col gap-2 rounded-lg bg-canvas" data-notes-strip>
      {control.error && <ErrorState variant="inline" message={control.error} onRetry={control.retry} />}
      <Callout tone="info" compact
        actions={notes.state === 'waiting' ? <>
          <Button variant="secondary" size="sm" onClick={() => setReading(true)}>Read</Button>
          <Button variant="secondary" size="sm" disabled={control.busy} onClick={() => { void control.answer(false); }}>Don’t use</Button>
          {isRemoteMode() ? <FinishOnComputer size="sm" /> : <Button size="sm" disabled={control.busy} onClick={() => { void control.answer(true); }}>Allow</Button>}
        </> : notes.state === 'declined' ? <>
          {isRemoteMode() ? <FinishOnComputer size="sm" /> : <Button variant="secondary" size="sm" disabled={control.busy} onClick={() => { void control.answer(true); }}>Use them</Button>}
          {stale && newChat}
        </> : newChat}>
        {words}
      </Callout>
      <NotesDialog control={control} open={reading} onClose={() => setReading(false)} />
    </div>
  );
}

/** Page settings' line, only for a page that came with notes. */
export function PageNotesSetting({ pageId }: { pageId: string }) {
  const control = usePageNotes(pageId);
  const [reading, setReading] = useState(false);
  const { notes } = control;
  if (!notes || notes.state === 'none') return null;
  const on = notes.state === 'allowed';
  return (
    <section className="flex flex-col gap-2" data-page-notes>
      <SectionLabel>Notes for the assistant</SectionLabel>
      {control.error && <ErrorState variant="inline" message={control.error} onRetry={control.retry} />}
      <div className={`${CARD_LEVEL_1} p-3`}>
        <SettingRow variant="item" title="Use the page’s notes"
          description={on ? 'Allowed. The assistant reads them in this page’s chat.' : 'Not used. The assistant does not read them.'}
          control={<div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => setReading(true)}>Read</Button>
            {(on || !isRemoteMode()) && <Toggle checked={on} onChange={(v) => { void control.answer(v); }} aria-label="Use the page’s notes" />}
          </div>} />
        {/* Under the row, not in it: beside Read it squeezed the words into a narrow column on a phone. */}
        {!on && isRemoteMode() && <div className="mt-2 flex flex-col"><FinishOnComputer size="sm" /></div>}
      </div>
      <NotesDialog control={control} open={reading} onClose={() => setReading(false)} />
    </section>
  );
}
