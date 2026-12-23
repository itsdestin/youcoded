// Local models → one downloaded (or downloading) model: its state, its buttons and deleting it.
import { useEffect, useRef, useState } from 'react';
import { Button, CARD_LEVEL_2, ProgressBar, Callout, ErrorState, AnchorTip, Dialog, Pill } from './ui';
import type { DownloadProgress, InstalledLocalModel } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { announceFailed } from '../utils/announce';
import { stripSplitSuffix } from '../../shared/gguf-split';
import { nativeModelLabel } from '../../shared/native-model-label';
import { LOCAL_MODELS_CHANGED_EVENT } from '../../shared/model-manager-types';
import { useScreenOpen } from '../shoot-mode';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import { Tooltip } from './ui';

import { gb, LocalBrandMark } from './local-model-fit';
import { formatGbNumber } from '../../shared/format-bytes';
import { ModelSettingsDialog } from './LocalModelSettingsDialog';

// ── Local model rows ─────────────────────────────────────────────────────────

/** null when the total is unknown: show no percentage. */
function percentOf(onDisk: number, total: number | null): number | null {
  if (total == null || total <= 0) return null;
  return Math.min(100, Math.round((onDisk / total) * 100));
}

/** Name without the quality tag and split marker (-00001-of-00004). */
export function displayName(model: InstalledLocalModel): string {
  let name = stripSplitSuffix(model.id);
  if (model.quant) {
    const at = name.toLowerCase().lastIndexOf(`-${model.quant.toLowerCase()}`);
    if (at > 0) name = name.slice(0, at);
  }
  // A model whose whole id is its quant keeps the id.
  return nativeModelLabel(name) || model.id;
}

/* A problem is a notice box inside the row's card, with its options. */

// Exported so tests can render each row state.
export function LocalModelRow({
  model, progress, onRefresh,
}: {
  model: InstalledLocalModel;
  /** Newest download event for this model this session. */
  progress?: DownloadProgress;
  onRefresh: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  // Models in an added folder are deleted via a popup naming the files; the app's own folder
  // confirms in the row.
  const [popupOpen, setPopupOpen] = useState(false);
  const inAddedFolder = !!model.folder;
  const away = !!model.folder && !model.folder.connected;
  const askDelete = () => (inAddedFolder ? setPopupOpen(true) : setConfirming(true));
  const [busy, setBusy] = useState(false);
  // Resume/delete failures.
  const [actionError, setActionError] = useState<string | null>(null);
  // For that button's Try again.
  const [failedAction, setFailedAction] = useState<'vision' | 'delete' | 'resume' | null>(null);
  // A download failure with no retry button opens a bug report.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // The confirm buttons open under the row, which can be past the bottom of the panel.
  const confirmRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirming) confirmRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [confirming]);
  // Only complete models have settings.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Photo-only build: every row registers this name, so only one is `enabled`.
  useScreenOpen('settings/assistant/local/model-settings', () => setSettingsOpen(true), undefined, model.id === 'Qwen3.5-9B-Q8_0');

  // Progress arrives on the usual download stream.
  const addVision = async () => {
    setBusy(true);
    setActionError(null);
    // plainMessage: Electron wraps the reason.
    try { await window.claude.models.addVision(model.id); await onRefresh(); }
    catch (e) { setActionError(plainMessage(e, 'Could not add vision to this model.')); setFailedAction('vision'); }
    finally { setBusy(false); }
  };

  const live = progress && (progress.state === 'downloading' || progress.state === 'verifying')
    ? progress : undefined;
  const onDisk = live ? live.receivedBytes : model.sizeBytes;
  const total = live ? live.totalBytes : model.totalSizeBytes;
  const pct = percentOf(onDisk, total);

  // Not while live or confirming delete.
  const problem: 'interrupted' | 'damaged' | null = live ? null
    : model.status === 'unfinished' ? 'interrupted'
    : model.status === 'untraceable' ? 'damaged'
    : null;

  // resume() returns at start; later failures arrive on the progress stream.
  const downloadError = progress?.state === 'error' ? (progress.message ?? 'Download failed') : null;
  const error = actionError ?? downloadError;

  // plainMessage: these lines are the only place the reason shows.
  const resume = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await window.claude.models.resume(model.id);
      await onRefresh();
    } catch (e) {
      // The real refusal (disk, already downloading, no manifest).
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
      // Events lag: cancel a live download and await 'cancelled' before removing .partial.
      if (live) {
        await new Promise<void>((resolve) => {
          const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
            if (p.downloadId === live.downloadId && p.state === 'cancelled') { off(); resolve(); }
          });
          window.claude.models.downloadCancel(live.downloadId).catch(() => { off(); resolve(); });
          // In case the event is lost.
          setTimeout(() => { off(); resolve(); }, 5000);
        });
      }
      // main refuses if its fresh file list differs from the one shown.
      await window.claude.models.delete(model.id, model.folder && model.files ? model.files.map((f) => f.name) : undefined);
      window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
      setConfirming(false);
      setPopupOpen(false);
      await onRefresh();
    } catch (e) {
      setActionError(plainMessage(e, 'Could not delete the model.'));
      setFailedAction('delete');
      // Re-read so the popup shows what a retry would remove.
      if (model.folder) void onRefresh();
    } finally {
      setBusy(false);
    }
  };


  // A bar whenever a download is short of its total.
  const showBar = Boolean(live) || (model.status === 'unfinished' && pct != null);

  // The progress line sits above its bar; a row with no bar shows size under the name.
  const liveWord = live ? (live.state === 'verifying' ? 'Verifying' : 'Downloading') : null;
  const progressText = showBar
    ? (liveWord ? `${liveWord} · ` : '')
      + `${pct ?? 0}% — ${formatGbNumber(onDisk)} of ${gb(total ?? 0)}`
      + (live && live.parts > 1 ? ` · part ${live.currentPart} of ${live.parts}` : '')
    : null;

  const subtitle = showBar ? null
    : model.status === 'complete' ? gb(model.sizeBytes)
    : `${gb(model.sizeBytes)} downloaded`;

  return (
    // A model on an unplugged drive stays, dimmed, with no buttons.
    <div className={`${CARD_LEVEL_2}${away ? ' opacity-60' : ''}`} data-away={away ? 'true' : undefined}>
      <div className="px-3 pt-2 pb-2">
        <div className="flex items-center justify-between gap-3">
          <LocalBrandMark id={model.id} />
          <div className="min-w-0 flex-1">
            {/* title= gives the full id; the name is truncated. */}
            <Tooltip text={model.id}>
              <p className="text-xs text-fg font-medium truncate flex items-center gap-1.5">
                <span className="truncate">{displayName(model)}</span>
                {/* Eye = vision, page = text only. */}
                {model.status === 'complete' && <ModalityMark vision={model.vision ?? 'none'} />}
              </p>
            </Tooltip>
            {subtitle && <p className="text-3xs text-fg-muted">{subtitle}</p>}
            {/* Free to wrap. */}
            {/* The plain words only: the quality code is in the name's tooltip, with the full id. */}
            {model.quantDescription && <p className="text-3xs text-fg-muted">{model.quantDescription}</p>}
            {/* A line under the name (a third button would squeeze it); outlined, never underlined. */}
            {model.status === 'complete' && model.vision === 'available' && !live && !confirming && !(failedAction === 'vision' && actionError) && (
              <Button variant="secondary" size="sm" onClick={() => void addVision()} disabled={busy} className="mt-1">
                {busy ? 'Adding vision…' : `Add vision${model.visionBytes ? ` (${gb(model.visionBytes)})` : ''}`}
              </Button>
            )}
          </div>
          {/* A stopped download's buttons are in its notice. */}
          {away && (
            <div className="flex items-center shrink min-w-0 max-w-[45%]" data-testid="away-pill">
              <Pill tone="warning" dot className="min-w-0 !shrink"><span className="truncate">{model.folder!.name} not connected</span></Pill>
            </div>
          )}
          {!confirming && !problem && !away && (
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Outlined beside another button. */}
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
                // "Pause" because every byte is kept; no Delete, which looks alike but loses them.
                <Button variant="secondary" size="sm" onClick={() => void window.claude.models.downloadCancel(live.downloadId).catch((e) => announceFailed('pause the download', e))}>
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
            {/* Centred over its bar. */}
            <p className="text-3xs text-fg-muted text-center mb-0.5">{progressText}</p>
            <ProgressBar percent={pct ?? 0} aria-label="Download progress" />
          </div>
        )}

        {/* The notice holds Delete and Resume and their failures. */}
        {problem && !confirming && (
          <Callout
            tone={problem === 'damaged' ? 'danger' : 'warning'}
            className="mt-2"
            // The person's own Pause is not something that went wrong.
            title={problem === 'damaged' ? 'Damaged download' : model.paused || progress?.state === 'cancelled' ? 'Paused' : 'Download interrupted'}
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

        {/* The warning names the real size. */}
        {confirming && (
          <div ref={confirmRef} className="mt-2 space-y-2">
            <Callout tone="danger">
              {model.status === 'complete'
                ? `This removes the model file (${gb(model.sizeBytes)}) from this computer. Re-downloading it later will take a while.`
                : `Delete ${gb(model.sizeBytes)}? This removes every downloaded piece of this model.`}
            </Callout>
            {/* A failed delete's notice replaces these buttons. */}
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
        {/* Try again per button; with none to repeat, Report bug. */}
        {error && !popupOpen && !(problem && !confirming) && (() => {
          const retry = actionError && failedAction === 'vision' ? () => void addVision()
            : actionError && failedAction === 'delete' ? () => void remove()
            : actionError && failedAction === 'resume' ? () => void resume()
            // Which download failed is unknown, so Report bug rather than a guessed retry.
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

        {/* Own dialog layer. */}
        {settingsOpen && (
          <ModelSettingsDialog open modelId={model.id} name={displayName(model)} onClose={() => setSettingsOpen(false)} />
        )}
      </div>
    </div>
  );
}

/** Names drive, folder and every file with size: the list main computed and removes exactly. */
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

/** Eye = vision, page = text only. */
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
          : 'Reads text only. No vision file was found for this model.'}
    </AnchorTip>
  );
}
