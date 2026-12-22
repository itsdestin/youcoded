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

/** The name a person recognises, with the two machine suffixes stripped:
 *  the quality tag (now shown on its own line below) and the -00001-of-00004
 *  split marker (a split model is ONE model; its part count already appears in
 *  the progress line while it downloads). "Qwen3.5-9B-Q8_0" → "Qwen3.5-9B".
 *  Destin, 2026-08-27: quality belongs on the detail line, not in the title. */
function displayName(model: InstalledLocalModel): string {
  let name = stripSplitSuffix(model.id);
  if (model.quant) {
    const at = name.toLowerCase().lastIndexOf(`-${model.quant.toLowerCase()}`);
    if (at > 0) name = name.slice(0, at);
  }
  // Never return an empty title: a model whose whole id IS its quant keeps the id.
  return name || model.id;
}

/* The coloured banner strip that used to run across the top of a row that was
 * not simply "finished" (green Downloading/Verifying, amber "Download
 * interrupted", red "Damaged") — and the mask geometry that curved it into the
 * card's corners — is GONE (fix batch 2, 2026-09-26). Destin: "these top
 * banners are still unlike anything else in the app. it should match other
 * existing warning/error styles" (fix batch 1, B1-3); decisions.md "Problem on
 * a list item" (settings-pieces#P-4): the shared warning/error box INSIDE the
 * item's card, the item's options inside that box, no coloured strips. A live
 * download now says "Downloading"/"Verifying" in its progress line instead. */

// Exported (named) so tests can pin each row state without booting the whole
// LocalModelsSection (which needs the full models API mocked).
export function LocalModelRow({
  model, progress, onRefresh,
}: {
  model: InstalledLocalModel;
  /** The NEWEST download-progress event for this model this session, in ANY
   *  state — matched on repo + quant by the parent (spec §3.5a). Undefined
   *  when nothing has been downloaded this session. */
  progress?: DownloadProgress;
  onRefresh: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  // Card #333: a model in a folder the user ADDED asks in a popup that names the drive and lists the files
  // (approved). The app's own folder keeps the in-row ask.
  const [popupOpen, setPopupOpen] = useState(false);
  const inAddedFolder = !!model.folder;
  const away = !!model.folder && !model.folder.connected;
  const askDelete = () => (inAddedFolder ? setPopupOpen(true) : setConfirming(true));
  const [busy, setBusy] = useState(false);
  // Failures of the buttons on this row (resume refused, delete failed).
  const [actionError, setActionError] = useState<string | null>(null);
  // Which button failed, so its notice can carry Try again for that same thing (small-fixes-1:
  // the box used to have nothing to press). Resume's failure already sits in the interrupted
  // notice, beside its own Resume button.
  const [failedAction, setFailedAction] = useState<'vision' | 'delete' | 'resume' | null>(null);
  // A download failure with no button to retry it opens the bug report (never a guessed fix).
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // Per-model Settings disclosure (deck Q-2 pick a) — collapsed by default so a
  // non-developer sees the row exactly as before; the controls inside each carry
  // an (i). Only a complete model has settings to offer.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Photo-only build: one row (the fixture with a load-failure state, the
  // richest Settings dialog) opens by name — every row registers the same
  // name, so only that one is `enabled`.
  useScreenOpen('settings/assistant/local/model-settings', () => setSettingsOpen(true), undefined, model.id === 'Qwen3.5-9B-Q8_0');

  // S-3: fetch the vision file for a model whose family has one. Progress then
  // arrives on the same download stream as any other download for this row.
  const addVision = async () => {
    setBusy(true);
    setActionError(null);
    // plainMessage, not e.message: Electron wraps the reason in "Error invoking
    // remote method 'models:add-vision': …", and the reason here is often the
    // operating system's own words about a file it could not move — which the
    // user needs, and cannot find behind the prefix.
    try { await window.claude.models.addVision(model.id); await onRefresh(); }
    catch (e) { setActionError(plainMessage(e, 'Could not add vision to this model.')); setFailedAction('vision'); }
    finally { setBusy(false); }
  };

  const live = progress && (progress.state === 'downloading' || progress.state === 'verifying')
    ? progress : undefined;
  const onDisk = live ? live.receivedBytes : model.sizeBytes;
  const total = live ? live.totalBytes : model.totalSizeBytes;
  const pct = percentOf(onDisk, total);

  // A stopped download is a PROBLEM on this item, shown as the shared notice box
  // inside the card with the item's options in it (fix batch 2 — decisions.md
  // P-4). Not while a download is live (it is moving again) or while the
  // delete confirmation is up (that has its own box).
  const problem: 'interrupted' | 'damaged' | null = live ? null
    : model.status === 'unfinished' ? 'interrupted'
    : model.status === 'untraceable' ? 'damaged'
    : null;

  // WHY a download's own failure is read from the progress stream: resume()
  // returns the moment the download STARTS, so a click handler never sees an
  // HTTP error or an integrity failure — those arrive later as an 'error'
  // event, and this line is the only place that message reaches the user.
  const downloadError = progress?.state === 'error' ? (progress.message ?? 'Download failed') : null;
  const error = actionError ?? downloadError;

  // Every catch in this file goes through plainMessage, not e.message: Electron
  // wraps the real reason in "Error invoking remote method '<channel>': Error: …",
  // and these lines are the ONLY place the real reason (the disk guard's number,
  // Hugging Face's status, the OS's word about a file) reaches the user.
  const resume = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await window.claude.models.resume(model.id);
      await onRefresh();
    } catch (e) {
      // Surface the real refusal (disk guard, already downloading, no manifest).
      // A resume that silently did nothing was the original PartialRow bug.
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
      // If the event stream still shows this download running, stop it and AWAIT
      // the 'cancelled' event FIRST — removing the .partial out from under an
      // open write stream races. The row hides Delete while a download is live
      // (Destin, 2026-08-27), so this is the guard for a STALE stream: progress
      // events lag the real download, and a click can land inside that window.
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
      // A model in an added folder sends the names the popup SHOWED; main refuses if the fresh list differs,
      // so nothing is removed that the user was not shown (code review F8).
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

  // Quality tag + its plain-language gloss, now a line of its own for EVERY
  // state — an interrupted download used to be the only row that never said
  // which version of the model it was (Destin, 2026-08-27).
  const quality = [model.quant, model.quantDescription].filter(Boolean).join(' · ');

  // A bar is drawn whenever a download is short of its total — at rest as well
  // as in flight. A paused download used to render its progress as grey text
  // while the same row mid-download got a bar, which made the state hardest to
  // see exactly when it mattered most.
  const showBar = Boolean(live) || (model.status === 'unfinished' && pct != null);

  // The progress numbers ride ABOVE the bar, centred on it, rather than sitting
  // under the model name (Destin, 2026-08-27): they describe the bar, so they
  // belong with it. A row with no bar has nothing to caption, and shows its size
  // under the name as before.
  // WHY the state word leads the line (fix batch 2): the banner that used to
  // name a live download ("Downloading" / "Verifying") is gone, so the line
  // over the bar says it instead — same word, normal grey text.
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
    // No coloured border or strip any more (fix batch 2): every row is the same
    // plain card; a problem shows as the notice box inside it, below.
    // Card-levels sweep: nested inside the "Models" level-1 card, so LEVEL-2.
    // A model on a drive that is not plugged in stays in its place, dimmed, saying so, with no buttons
    // (approved); it returns to normal by itself when the drive is back.
    <div className={`${CARD_LEVEL_2}${away ? ' opacity-60' : ''}`} data-away={away ? 'true' : undefined}>
      <div className="px-3 pt-2 pb-2">
        <div className="flex items-center justify-between gap-3">
          <LocalBrandMark id={model.id} />
          <div className="min-w-0 flex-1">
            {/* title= carries the full id on hover: the name is truncated by the
                buttons beside it, and the tail is what tells two builds apart.
                Native title is the app's documented tool for a plain hover hint
                (ui/AnchorTip.tsx header). */}
            <Tooltip text={model.id}>
              <p className="text-xs text-fg font-medium truncate flex items-center gap-1.5">
                <span className="truncate">{displayName(model)}</span>
                {/* S-3 / round-2 P-6: an eye for a model that sees images, a page for
                    text-only; the words live in the hover bubble. */}
                {model.status === 'complete' && <ModalityMark vision={model.vision ?? 'none'} />}
              </p>
            </Tooltip>
            {subtitle && <p className="text-3xs text-fg-muted">{subtitle}</p>}
            {/* Its own line, in full — Destin, 2026-08-27 (A3). It is free to wrap;
                the room came from the detail line above, which handed its state
                word ("Downloading…") to the progress line over the bar. */}
            {quality && <p className="text-3xs text-fg-muted">{quality}</p>}
            {/* S-3: "Add vision (0.9 GB)" — the projector this download never fetched.
                One step: download it and move the model into its own folder so the
                engine pairs the two. A text line under the name rather than a third
                button: three buttons beside the name squeezed it to one letter at
                the dialog's width (seen in the first workbench capture). */}
            {/* WHY a small outlined Button (fix batch 2 — decisions.md "Follow-up
                actions"): underlined text is only for a link inside a sentence,
                never for an action. Still under the name, for the same reason. */}
            {model.status === 'complete' && model.vision === 'available' && !live && !confirming && !(failedAction === 'vision' && actionError) && (
              <Button variant="secondary" size="sm" onClick={() => void addVision()} disabled={busy} className="mt-1">
                {busy ? 'Adding vision…' : `Add vision${model.visionBytes ? ` (${gb(model.visionBytes)})` : ''}`}
              </Button>
            )}
          </div>
          {/* The row's own buttons at the right. A stopped download has none
              here: its Resume/Delete moved INTO its notice box below. */}
          {/* WHY at the right (Destin, after-build walkthrough): the "<drive> not connected" pill sits where
              Settings/Delete sit on a normal row, vertically centred like them, so the name line stays clean.
              It may shrink (and truncate) before it squeezes the name on a narrow screen. */}
          {away && (
            <div className="flex items-center shrink min-w-0 max-w-[45%]" data-testid="away-pill">
              <Pill tone="warning" dot className="min-w-0 !shrink"><span className="truncate">{model.folder!.name} not connected</span></Pill>
            </div>
          )}
          {!confirming && !problem && !away && (
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Outlined, not bare text (fix batch 2 — decisions.md "Secondary
                  buttons", final#F-2: never bare text beside another button). */}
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
                // The ONLY control while bytes are moving. "Pause" rather than
                // "Cancel" because every downloaded byte is kept — that is the
                // whole point of this feature (Destin, 2026-08-27). Delete is
                // deliberately absent here: two stop-shaped buttons differing
                // only in whether you lose 74 GB is a mistake waiting to happen.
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

        {/* WHY a notice box with the options inside it (fix batch 2, 2026-09-26
            — decisions.md "Problem on a list item", settings-pieces#P-4): the
            shared warning/error box sits INSIDE the item's card, its text grey,
            and the item's own options (Resume, Delete) sit inside it at the
            right — outlined Delete first, the filled Resume last. It replaces the
            amber "Download interrupted" / red "Damaged" strips across the top of
            the card. Delete stays danger-outline: it throws away downloaded
            bytes. A failed Resume/Delete shows its reason in the same box.
            The damaged explanation used to hide behind an (i) and a "Why can't
            this be resumed?" line; it is the box's text now, so there is no
            separate explanation link. */}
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
        {/* WHY ErrorState (small-fixes-1): this was a red box with nothing to press — a dead end
            (error-message-standards "Every error state offers an action"). Each failure carries
            Try again for the button it came from, which hides meanwhile (the plugin page's failed
            install is the same shape). A download that failed later, with no button to repeat
            it, offers Report bug. A stopped download's error is shown inside its own notice box
            above instead (fix batch 2), not twice. */}
        {error && !popupOpen && !(problem && !confirming) && (() => {
          const retry = actionError && failedAction === 'vision' ? () => void addVision()
            : actionError && failedAction === 'delete' ? () => void remove()
            : actionError && failedAction === 'resume' ? () => void resume()
            // A download that failed after it started: which download it was is not known here,
            // so no Try again is guessed — the row's own buttons stay, plus Report bug.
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

        {/* Round 2 P-14 (Destin): the settings open in a small dialog on its own layer,
            not inline under the row. */}
        {settingsOpen && (
          <ModelSettingsDialog open modelId={model.id} name={displayName(model)} onClose={() => setSettingsOpen(false)} />
        )}
      </div>
    </div>
  );
}

/** The delete ask for a model in a folder the user added (card #333, popup chosen in the design deck): names
 *  the drive, the folder, and EVERY file that will be removed with its size, then Keep or a red button that
 *  carries the total. The list is the one main computed with the model and removes exactly - nothing else on
 *  the drive is touched. */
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

/** P-6: the modality mark beside an installed model's name — an eye when it sees
 *  images, a page when it is text-only — with the words in a hover bubble. */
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
