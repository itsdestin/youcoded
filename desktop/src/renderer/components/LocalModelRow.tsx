// Local models → one downloaded (or downloading) model: its state, its buttons and deleting it.
import { useState } from 'react';
import { Button, CARD_LEVEL_2, ProgressBar, Callout, ErrorState, AnchorTip, Dialog, Pill } from './ui';
import type { DownloadProgress, InstalledLocalModel } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { stripSplitSuffix } from '../../shared/gguf-split';
import { useScreenOpen } from '../shoot-mode';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import { Tooltip } from './ui';

import { gb, gbNum, LocalBrandMark } from './local-model-fit';
import { ModelSettingsDialog } from './LocalModelSettingsDialog';

// ── Local model rows ─────────────────────────────────────────────────────────

/** Percent of a download that is on disk. Returns null when the total is
 *  unknown (a damaged row) — the caller then shows NO percentage rather than
 *  inventing a denominator. */
function percentOf(onDisk: number, total: number | null): number | null {
  if (total == null || total <= 0) return null;
  return Math.min(100, Math.round((onDisk / total) * 100));
}

/** The model's name without the quality tag and the -00001-of-00004 split marker: a split model is one model, and
 * quality shows on the detail line. */
function displayName(model: InstalledLocalModel): string {
  let name = stripSplitSuffix(model.id);
  if (model.quant) {
    const at = name.toLowerCase().lastIndexOf(`-${model.quant.toLowerCase()}`);
    if (at > 0) name = name.slice(0, at);
  }
  // Never return an empty title: a model whose whole id IS its quant keeps the id.
  return name || model.id;
}

/* A problem shows as a notice box inside the row's card, with its options inside it. */

// Exported (named) so tests can pin each row state without booting the whole
// LocalModelsSection (which needs the full models API mocked).
export function LocalModelRow({
  model, progress, onRefresh,
}: {
  model: InstalledLocalModel;
  /** The newest download event for this model this session, in any state. Undefined when nothing was downloaded. */
  progress?: DownloadProgress;
  onRefresh: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  // A model in a folder the user added is deleted through a popup naming the drive and files; the app's own folder
  // asks in the row.
  const [popupOpen, setPopupOpen] = useState(false);
  const inAddedFolder = !!model.folder;
  const away = !!model.folder && !model.folder.connected;
  const askDelete = () => (inAddedFolder ? setPopupOpen(true) : setConfirming(true));
  const [busy, setBusy] = useState(false);
  // Failures of the buttons on this row (resume refused, delete failed).
  const [actionError, setActionError] = useState<string | null>(null);
  // Which button failed, so its notice can offer Try again for that.
  const [failedAction, setFailedAction] = useState<'vision' | 'delete' | 'resume' | null>(null);
  // A download failure with no button to retry it opens the bug report (never a guessed fix).
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // Per-model Settings, closed by default; only a complete model has any.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Photo-only build: one row (the fixture with a load-failure state, the
  // richest Settings dialog) opens by name — every row registers the same
  // name, so only that one is `enabled`.
  useScreenOpen('settings/assistant/local/model-settings', () => setSettingsOpen(true), undefined, model.id === 'Qwen3.5-9B-Q8_0');

  // Fetches the vision file; progress arrives on the usual download stream.
  const addVision = async () => {
    setBusy(true);
    setActionError(null);
    // plainMessage, not e.message: Electron wraps the reason, which is often the operating system's own words.
    try { await window.claude.models.addVision(model.id); await onRefresh(); }
    catch (e) { setActionError(plainMessage(e, 'Could not add vision to this model.')); setFailedAction('vision'); }
    finally { setBusy(false); }
  };

  const live = progress && (progress.state === 'downloading' || progress.state === 'verifying')
    ? progress : undefined;
  const onDisk = live ? live.receivedBytes : model.sizeBytes;
  const total = live ? live.totalBytes : model.totalSizeBytes;
  const pct = percentOf(onDisk, total);

  // A stopped download is a problem: shown in a notice with its options. Not while live again or while the delete
  // confirmation is up.
  const problem: 'interrupted' | 'damaged' | null = live ? null
    : model.status === 'unfinished' ? 'interrupted'
    : model.status === 'untraceable' ? 'damaged'
    : null;

  // resume() returns when the download starts, so a later failure only arrives on the progress stream.
  const downloadError = progress?.state === 'error' ? (progress.message ?? 'Download failed') : null;
  const error = actionError ?? downloadError;

  // Every catch here uses plainMessage: these lines are the only place the real reason reaches the user.
  const resume = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await window.claude.models.resume(model.id);
      await onRefresh();
    } catch (e) {
      // Surface the real refusal (disk guard, already downloading, no manifest).
      setActionError(plainMessage(e, 'Could not resume the download.'));
      setFailedAction('resume');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setActionError(null);
    try {
      // Progress events lag, so a download may still be live: cancel it and await 'cancelled' before removing the
      // .partial, or it races the open write stream.
      if (live) {
        await new Promise<void>((resolve) => {
          const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
            if (p.downloadId === live.downloadId && p.state === 'cancelled') { off(); resolve(); }
          });
          window.claude.models.downloadCancel(live.downloadId).catch(() => { off(); resolve(); });
          // Safety net so a lost cancelled event can't hang the button forever.
          setTimeout(() => { off(); resolve(); }, 5000);
        });
      }
      // Send the file names the popup showed; main refuses if its fresh list differs.
      await window.claude.models.delete(model.id, model.folder && model.files ? model.files.map((f) => f.name) : undefined);
      setConfirming(false);
      setPopupOpen(false);
      await onRefresh();
    } catch (e) {
      setActionError(plainMessage(e, 'Could not delete the model.'));
      setFailedAction('delete');
      // The list may have changed under the popup: re-read it, so the popup shows what a retry would remove.
      if (model.folder) void onRefresh();
    } finally {
      setBusy(false);
    }
  };

  // The quality tag and its plain gloss, shown for every state.
  const quality = [model.quant, model.quantDescription].filter(Boolean).join(' · ');

  // A bar whenever a download is short of its total, moving or paused.
  const showBar = Boolean(live) || (model.status === 'unfinished' && pct != null);

  // The progress line sits above the bar it describes and leads with the state word. A row with no bar shows its size
  // under the name.
  const liveWord = live ? (live.state === 'verifying' ? 'Verifying' : 'Downloading') : null;
  const progressText = showBar
    ? (liveWord ? `${liveWord} · ` : '')
      + `${pct ?? 0}% — ${gbNum(onDisk)} of ${gb(total ?? 0)}`
      + (live && live.parts > 1 ? ` · part ${live.currentPart} of ${live.parts}` : '')
    : null;

  const subtitle = showBar ? null
    : model.status === 'complete' ? gb(model.sizeBytes)
    : `${gb(model.sizeBytes)} downloaded`;

  return (
    // Every row is the same plain level-2 card. A model on an unplugged drive stays, dimmed, with no buttons, until
    // the drive returns.
    <div className={`${CARD_LEVEL_2}${away ? ' opacity-60' : ''}`} data-away={away ? 'true' : undefined}>
      <div className="px-3 pt-2 pb-2">
        <div className="flex items-center justify-between gap-3">
          <LocalBrandMark id={model.id} />
          <div className="min-w-0 flex-1">
            {/* title= gives the full id: the name is truncated, and its tail tells builds apart. */}
            <Tooltip text={model.id}>
              <p className="text-xs text-fg font-medium truncate flex items-center gap-1.5">
                <span className="truncate">{displayName(model)}</span>
                {/* An eye for vision, a page for text only; the words are in the hover bubble. */}
                {model.status === 'complete' && <ModalityMark vision={model.vision ?? 'none'} />}
              </p>
            </Tooltip>
            {subtitle && <p className="text-3xs text-fg-muted">{subtitle}</p>}
            {/* Its own line, free to wrap. */}
            {quality && <p className="text-3xs text-fg-muted">{quality}</p>}
            {/* "Add vision" downloads the missing file and moves the model into its own folder. A line under the
                name, as a third button would squeeze the name. */}
            {/* An action is a small outlined button, never underlined text. */}
            {model.status === 'complete' && model.vision === 'available' && !live && !confirming && !(failedAction === 'vision' && actionError) && (
              <Button variant="secondary" size="sm" onClick={() => void addVision()} disabled={busy} className="mt-1">
                {busy ? 'Adding vision…' : `Add vision${model.visionBytes ? ` (${gb(model.visionBytes)})` : ''}`}
              </Button>
            )}
          </div>
          {/* A stopped download has no buttons here; they are inside its notice. */}
          {/* The "not connected" pill sits where the buttons normally do, and truncates before it squeezes the
              name. */}
          {away && (
            <div className="flex items-center shrink min-w-0 max-w-[45%]" data-testid="away-pill">
              <Pill tone="warning" dot className="min-w-0 !shrink"><span className="truncate">{model.folder!.name} not connected</span></Pill>
            </div>
          )}
          {!confirming && !problem && !away && (
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Outlined: never bare text beside another button. */}
              {model.status === 'complete' && !live && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSettingsOpen((o) => !o)}
                  aria-expanded={settingsOpen}
                  aria-label={`Settings for ${displayName(model)}`}
                >
                  Settings
                </Button>
              )}
              {live ? (
                // The only control while downloading. "Pause" because every byte is kept; no Delete, which looks
                // alike but loses them.
                <Button variant="secondary" size="sm" onClick={() => void window.claude.models.downloadCancel(live.downloadId)}>
                  Pause
                </Button>
              ) : (
                <Button variant="danger-outline" size="sm" onClick={askDelete} disabled={busy} className="shrink-0">
                  Delete
                </Button>
              )}
            </div>
          )}
        </div>

        {showBar && (
          <div className="mt-1.5">
            {/* Centred directly over the bar it describes. */}
            <p className="text-3xs text-fg-muted text-center mb-0.5">{progressText}</p>
            <ProgressBar percent={pct ?? 0} aria-label="Download progress" />
          </div>
        )}

        {/* The notice holds the row's options, outlined Delete then filled Resume, and any failure of theirs. */}
        {problem && !confirming && (
          <Callout
            tone={problem === 'damaged' ? 'danger' : 'warning'}
            className="mt-2"
            title={problem === 'damaged' ? 'Damaged download' : 'Download interrupted'}
            actions={(
              <>
                <Button variant="danger-outline" size="sm" onClick={askDelete} disabled={busy}>
                  Delete
                </Button>
                {problem === 'interrupted' && (
                  <Button size="sm" onClick={() => void resume()} disabled={busy}>
                    Resume
                  </Button>
                )}
              </>
            )}
          >
            {problem === 'damaged' && (
              <>
                This download started before the app kept track of where downloads come from,
                so it can&rsquo;t be resumed automatically. Find the model in search and download
                it again — it will continue from where it stopped.
              </>
            )}
            {error && <div className={problem === 'damaged' ? 'mt-1.5' : ''}>{error}</div>}
          </Callout>
        )}

        {/* Consequence-gated removal — plain-language warning naming the real size. */}
        {confirming && (
          <div className="mt-2 space-y-2">
            <Callout tone="danger">
              {model.status === 'complete'
                ? `This removes the model file (${gb(model.sizeBytes)}) from this computer. Re-downloading it later will take a while.`
                : `Delete ${gb(model.sizeBytes)}? This removes every downloaded piece of this model.`}
            </Callout>
            {/* A failed delete's notice takes these buttons' place, Keep and Try again inside it
                (guide "A failed action replaces the buttons it came from"; small-fixes-1). */}
            {!(failedAction === 'delete' && actionError) && <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setConfirming(false)} className="flex-1">
                Keep
              </Button>
              <Button variant="danger" onClick={() => void remove()} disabled={busy} className="flex-1">
                {busy ? 'Removing…' : model.status === 'complete' ? 'Delete model' : 'Delete download'}
              </Button>
            </div>}
          </div>
        )}
        {/* Each failure offers Try again for its button (hidden meanwhile); one with no button to repeat offers
            Report bug. A stopped download's error is in its notice instead. */}
        {error && !popupOpen && !(problem && !confirming) && (() => {
          const retry = actionError && failedAction === 'vision' ? () => void addVision()
            : actionError && failedAction === 'delete' ? () => void remove()
            : actionError && failedAction === 'resume' ? () => void resume()
            // Which download failed is not known here, so offer Report bug rather than guess a retry.
            : null;
          const keep = actionError && failedAction === 'delete' && confirming
            ? [{ label: 'Keep', onClick: () => { setConfirming(false); setActionError(null); setFailedAction(null); } }]
            : undefined;
          return retry
            ? <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={error} onRetry={retry} moreActions={keep} />
            : <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={error}
                onReportBug={() => setReportContext({ surface: 'Local models' })} />;
        })()}
        {popupOpen && model.folder && (
          <DeleteFromFolderDialog model={model} busy={busy} error={failedAction === 'delete' ? actionError : null}
            onKeep={() => { setPopupOpen(false); setActionError(null); setFailedAction(null); }} onDelete={() => void remove()} />
        )}
        <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />

        {/* Settings open in a dialog on its own layer. */}
        {settingsOpen && (
          <ModelSettingsDialog open modelId={model.id} name={displayName(model)} onClose={() => setSettingsOpen(false)} />
        )}
      </div>
    </div>
  );
}

/** Delete for a model in an added folder: names drive, folder and every file with its size. The list is the one
 * main computed and removes exactly. */
function DeleteFromFolderDialog({ model, busy, error, onKeep, onDelete }: {
  model: InstalledLocalModel; busy: boolean; error: string | null; onKeep: () => void; onDelete: () => void;
}) {
  const files = model.files ?? [];
  const total = files.length > 0 ? files.reduce((n, f) => n + f.sizeBytes, 0) : model.sizeBytes;
  return (
    <Dialog open onClose={onKeep} title={`Delete this model from ${model.folder!.name}?`} destructive
      noScreen="opens over the Local models list from a model's Delete in an added folder"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="md" onClick={onKeep} disabled={busy}>Keep</Button>
          <Button variant="danger" size="md" onClick={onDelete} disabled={busy}>{busy ? 'Removing…' : `Delete ${gb(total)}`}</Button>
        </div>
      )}>
      <p className="text-xs text-fg-2">These files will be removed from the drive, in {model.folder!.path}:</p>
      <ul className="mt-2 text-xs text-fg-2 list-disc pl-4">
        {files.map((f) => <li key={f.name}>{f.name} · {gb(f.sizeBytes)}</li>)}
      </ul>
      {error && <ErrorState mode="recoverable" variant="inline" className="mt-2" message={error} onRetry={onDelete} />}
    </Dialog>
  );
}

/** The mark beside a model's name: an eye for vision, a page for text only, with a hover bubble. */
function ModalityMark({ vision }: { vision: 'ready' | 'available' | 'none' }) {
  const sees = vision === 'ready';
  const icon = sees ? (
    <svg className="w-3.5 h-3.5 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  ) : (
    <svg className="w-3.5 h-3.5 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3h7l5 5v13H7z M14 3v5h5 M9.5 13h5 M9.5 16.5h5" />
    </svg>
  );
  return (
    <AnchorTip label={sees ? 'Sees images' : 'Text only'} title={sees ? 'Sees images' : 'Text only'} trigger="hover" widthClass="w-56" anchor={icon}>
      {sees
        ? 'You can attach pictures and screenshots; the model reads them.'
        : vision === 'available'
          ? 'Reads text only for now. Add its vision file below to let it see images.'
          : 'Reads text only. This model family has no vision file.'}
    </AnchorTip>
  );
}
