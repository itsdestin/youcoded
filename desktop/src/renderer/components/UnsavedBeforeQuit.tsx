// Shown when a quit or window close is refused over unsaved edits: an open editor, a parked draft
// (state/unsaved-editors.ts, draft-store.ts) or a not-yet-autosaved Office document. Parked drafts have no editor,
// so each can be saved or discarded here. An empty list lets the held quit through.
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, SettingRow } from './ui';
import { useScreenOpen } from '../shoot-mode';
import { clearQuitRefused, confirmDiscardForQuit, previewQuitRefused, useOfficeAlerts } from './office/office-store';
import { DRAFT_READ_FAILED } from './artifact-views/edit-permission';
import { reportFailure } from '../utils/report-failure';
import {
  discardUnsaved, holdUnsavedEditor, unsavedEditsNow as previewEdits, useUnsavedEdits,
  type DraftFileStatus, type UnsavedEdit,
} from '../state/unsaved-editors';

// Main forgets the held quit/close.
const dismiss = () => { clearQuitRefused(); window.claude?.office?.dismissPrompt?.(); };
const noHint = () => () => {};

// memo: the shell re-renders on every session switch and would rebuild this closed dialog.
export const UnsavedBeforeQuit = React.memo(function UnsavedBeforeQuit() {
  const { quitRefused: r } = useOfficeAlerts();
  const edits = useUnsavedEdits();
  useScreenOpen('app/unsaved-before-quit', () => { previewFiles(); previewQuitRefused(); });
  // Each state places its own files so a direct capture is not empty.
  useScreenOpen('app/unsaved-before-quit/after-restart', () => { previewFiles(); previewQuitRefused({ afterTeardown: true, restartDropped: true }); });
  useScreenOpen('app/unsaved-before-quit/discard', () => { previewFiles(); previewQuitRefused({ confirming: true }); });
  // Only what was listed when the person chose to discard goes.
  const [listed, setListed] = useState<readonly UnsavedEdit[]>([]);
  const [status, setStatus] = useState<ReadonlyMap<UnsavedEdit, DraftFileStatus>>(new Map());
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    if (!r) return;
    let live = true;
    // A raw error can name folders: log it and offer Retry.
    void Promise.all(edits.filter((e) => e.parked).map(async (e) => [e, await e.parked!.available()
      .catch((err: unknown) => { console.error('[UnsavedBeforeQuit] checking a parked draft failed', err); return { error: DRAFT_READ_FAILED }; })] as const))
      .then((pairs) => { if (live) setStatus(new Map(pairs)); });
    return () => { live = false; };
  }, [r, edits, recheck]);
  useRowVersion();
  const anySaving = edits.some((e) => rowStates.get(e)?.kind === 'saving');

  const n = edits.length;
  const pages = edits.filter((e) => e.copyData).length;
  const noun = pages === 0 ? 'file' : pages === n ? 'page' : 'item';
  const files = n === 1 ? `1 ${noun}` : `${n} ${noun}s`;
  const goOn = r?.mode === 'close' ? 'close' : 'quit';
  const proceed = () => { clearQuitRefused(); window.claude?.office?.proceedClose?.(); };
  // Discarding empties the list at once, but an Office journal is gone only when discardUnsaved resolves: the
  // empty-list effect must not quit before that.
  const discarding = useRef(false);
  const discard = () => { discarding.current = true; void discardUnsaved(listed).then(() => { discarding.current = false; proceed(); }); };
  // A save still running keeps its file listed, so n is not 0 then.
  const allSaved = r !== null && n === 0;
  useEffect(() => { if (allSaved && !discarding.current) proceed(); }, [allSaved]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = n > 1 ? `${n} ${noun}s have unsaved changes.` : `A ${noun === 'item' ? 'file' : noun} has unsaved changes.`;
  const stopped = r?.afterTeardown ? ' Your chats have stopped.' : '';
  const again = goOn === 'close' ? 'close the window' : 'quit';
  // A page's data has nowhere to be saved, so "save, then quit again" would be a dead end for it.
  // Every file can be saved from this list, and saving the last one goes through with the close.
  const saveHere = n > 0 && edits.every((e) => !!e.save);
  const intro = pages === n && n > 0
    ? `${count}${stopped} Copy ${n > 1 ? 'their' : 'its'} data to keep it.`
    : saveHere && !r?.afterTeardown
      ? `${count} Save ${n > 1 ? 'them' : 'it'} to ${again}.`
    : r?.afterTeardown
      ? `${count}${stopped} Save ${n > 1 ? `the ${noun}s` : 'the file'}, then quit again.`
      : `${count} ${pages ? 'Save or copy' : 'Save'} ${n > 1 ? 'them' : 'it'}, then ${again} again.`;
  const restartNote = r?.restartDropped ? ' YouCoded will quit instead of restarting.' : '';
  return (
    <Dialog
      open={r !== null && !allSaved}
      onClose={dismiss}
      title="Unsaved changes"
      // Same width as Close session, so a row fits on one line.
      size="panel"
      layer={3}
      screen={r?.confirming ? 'app/unsaved-before-quit/discard' : r?.afterTeardown ? 'app/unsaved-before-quit/after-restart' : 'app/unsaved-before-quit'}
      // The footer slot pins the buttons under the scrolling list.
      footer={r?.confirming ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-fg-2 pb-1">Discard unsaved changes to {files}?</p>
          <Button variant="danger" className="w-full" onClick={discard} disabled={anySaving}>Discard and {goOn}</Button>
          <Button variant="secondary" className="w-full" onClick={() => confirmDiscardForQuit(false)}>Cancel</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" onClick={dismiss}>{pages === n && n > 0 ? 'Cancel' : 'Keep editing'}</Button>
          <Button variant="secondary" className="w-full" disabled={anySaving} onClick={() => { setListed(edits); confirmDiscardForQuit(true); }}>Discard and {goOn}</Button>
        </div>
      )}
    >
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
        <p className="text-sm text-fg-2">{`${intro}${restartNote}`}</p>
        <ul className="flex flex-col gap-2">
          {edits.map((e, i) => <UnsavedRow key={`${e.name}-${i}`} edit={e} status={status.get(e)} onRetry={() => setRecheck((x) => x + 1)} />)}
        </ul>
      </div>
    </Dialog>
  );
});

// A parked draft is saved right here through the editor's own save path (saveParkedDraft).
type RowState =
  | { kind: 'saving' }
  // `confirmed`: the settings-file question was answered, so Replace does not ask again.
  | { kind: 'conflict'; unknown?: boolean; confirmed?: boolean }
  | { kind: 'confirm-overwrite'; unknown?: boolean; confirmed?: boolean }
  | { kind: 'confirm-settings' }
  | { kind: 'confirm-discard'; back: RowState | null }
  | { kind: 'error'; message: string }
  | { kind: 'protected' };
// WeakMap: a row's state goes with its edit.
const rowStates = new WeakMap<UnsavedEdit, RowState>();
let rowVersion = 0;
const rowListeners = new Set<() => void>();
function setRow(e: UnsavedEdit, st: RowState | null): void {
  if (st) rowStates.set(e, st); else rowStates.delete(e);
  rowVersion += 1;
  rowListeners.forEach((l) => l());
}
function useRowVersion(): number {
  return useSyncExternalStore((l) => { rowListeners.add(l); return () => { rowListeners.delete(l); }; }, () => rowVersion, () => rowVersion);
}

async function saveRow(e: UnsavedEdit, o: { force?: boolean; confirmed?: boolean } = {}): Promise<void> {
  setRow(e, { kind: 'saving' });
  const r = await e.parked!.save(o).catch((err: unknown) => ({ error: `Save failed: ${String(err)}` }));
  if ('ok' in r) { setRow(e, null); return; } // saved: the draft and its row are gone
  if ('needsConfirm' in r) { setRow(e, { kind: 'confirm-settings' }); return; }
  if ('protected' in r) { setRow(e, { kind: 'protected' }); return; }
  if ('conflict' in r) { setRow(e, { kind: 'conflict', unknown: r.unknown, confirmed: o.confirmed }); return; }
  setRow(e, { kind: 'error', message: r.error });
}

// An editor still on screen saves itself. When it cannot without an answer (the file changed on disk, a failed
// write), the prompt closes: the editor behind it is showing why.
async function saveOpen(e: UnsavedEdit): Promise<void> {
  setRow(e, { kind: 'saving' });
  const saved = await e.save!().catch((cause: unknown) => { reportFailure({ what: 'save a file before closing', cause, where: 'UnsavedBeforeQuit', show: 'log-only' }); return false; });
  setRow(e, null);
  if (!saved) dismiss();
}

// One file in its own box: a setting row, plus a notice box inside it when something is wrong or needs a yes.
function UnsavedRow({ edit: e, status, onRetry }: { edit: UnsavedEdit; status: DraftFileStatus | undefined; onRetry: () => void }) {
  useRowVersion();
  const st = rowStates.get(e) ?? null;
  const why = useSyncExternalStore(e.hint?.subscribe ?? noHint, e.hint?.get ?? (() => undefined));
  const askDiscard = () => setRow(e, { kind: 'confirm-discard', back: st });
  const btn = (label: string, onClick: () => void, variant: 'primary' | 'secondary' | 'danger' = 'secondary', disabled = false) => (
    <Button variant={variant} size="sm" onClick={onClick} disabled={disabled}>{label}</Button>
  );
  let hint: React.ReactNode = null;
  let control: React.ReactNode = null;
  let notice: { tone: 'warning' | 'danger'; text: React.ReactNode; actions: React.ReactNode } | null = null;
  if (e.copyData) {
    hint = 'Page data that could not be saved';
    control = btn('Copy unsaved data', e.copyData);
  } else if (e.save) {
    hint = 'Not saved yet';
    control = btn(st?.kind === 'saving' ? 'Saving…' : 'Save', () => void saveOpen(e), 'primary', st?.kind === 'saving');
  } else if (!e.parked) {
    hint = why ?? 'Open in this window — save it there';
    if (e.review) control = btn('Open', () => { dismiss(); e.review!(); });
  } else if (st?.kind === 'confirm-discard') {
    notice = { tone: 'warning', text: 'Discard your changes to this file?', actions: <>{btn('Cancel', () => setRow(e, st.back))}{btn('Discard', () => { setRow(e, null); e.discard(); }, 'danger')}</> };
  } else if (status === 'protected' || st?.kind === 'protected') {
    hint = 'Can’t be saved here';
    control = btn('Discard', askDiscard);
  } else if (status === 'gone') {
    hint = 'The file is no longer there';
    control = btn('Discard', askDiscard);
  } else if (status && typeof status === 'object') {
    notice = { tone: 'danger', text: status.error, actions: <>{btn('Discard', askDiscard)}{btn('Try again', onRetry, 'primary')}</> };
  } else if (st?.kind === 'conflict') {
    notice = { tone: 'warning', text: st.unknown ? 'YouCoded can’t tell whether this file changed on disk.' : 'Changed on disk since you opened it.',
      actions: <>{btn('Discard', askDiscard)}{btn('Save anyway', () => setRow(e, { kind: 'confirm-overwrite', unknown: st.unknown, confirmed: st.confirmed }), 'primary')}</> };
  } else if (st?.kind === 'confirm-overwrite') {
    notice = { tone: 'warning', text: 'Replace the file on disk with your version?', actions: <>{btn('Cancel', () => setRow(e, { kind: 'conflict', unknown: st.unknown, confirmed: st.confirmed }))}{btn('Replace', () => void saveRow(e, { force: true, ...(st.confirmed ? { confirmed: true } : {}) }), 'danger')}</> };
  } else if (st?.kind === 'confirm-settings') {
    notice = { tone: 'warning', text: 'This is a settings file. Save anyway?', actions: <>{btn('Cancel', () => setRow(e, null))}{btn('Save anyway', () => void saveRow(e, { confirmed: true }), 'danger')}</> };
  } else if (st?.kind === 'error') {
    notice = { tone: 'danger', text: st.message, actions: <>{btn('Discard', askDiscard)}{btn('Try again', () => void saveRow(e), 'primary')}</> };
  } else if (status === 'editable') {
    hint = 'Not saved yet';
    control = btn(st?.kind === 'saving' ? 'Saving…' : 'Save', () => void saveRow(e), 'primary', st?.kind === 'saving');
  }
  return (
    <li className={`${CARD_LEVEL_2} px-3 py-1`}>
      <SettingRow header variant="item" title={e.name} description={hint ?? undefined} control={control ?? undefined} />
      {notice && (
        <Callout compact tone={notice.tone} className="mb-2" actions={notice.actions}>{notice.text}</Callout>
      )}
    </li>
  );
}

/** Photo-only sample rows. */
let previewReleases: Array<() => void> = [];
function previewFiles(): void {
  if (previewReleases.length > 0) return;
  const noSave = async () => ({ error: 'preview' });
  const parked = (s: DraftFileStatus) => ({ available: async () => s, save: noSave });
  previewReleases = [
    holdUnsavedEditor({ name: 'notes.md', save: async () => false, discard: () => {} }),
    holdUnsavedEditor({ name: 'plan.txt', parked: parked('editable'), discard: () => {} }),
    holdUnsavedEditor({ name: 'budget.csv', parked: parked('editable'), discard: () => {} }),
    holdUnsavedEditor({ name: 'config.yaml', parked: parked('editable'), discard: () => {} }),
    holdUnsavedEditor({ name: 'old-draft.txt', parked: parked('gone'), discard: () => {} }),
    holdUnsavedEditor({ name: 'shared.md', parked: parked({ error: 'YouCoded couldn’t read this file: permission denied.' }), discard: () => {} }),
  ];
  // Row states are keyed by the listed wrapped copies, so set them from the list.
  queueMicrotask(() => {
    const list = previewEdits();
    const find = (name: string) => list.find((x) => x.name === name);
    const conflict = find('budget.csv');
    const failed = find('config.yaml');
    if (conflict) setRow(conflict, { kind: 'conflict' });
    if (failed) setRow(failed, { kind: 'error', message: "Save failed: this folder can't be written to." });
  });
}
