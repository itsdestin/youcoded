// Local models: a download's size, how well it fits this computer, its progress line and its maker's mark.
import { Button, ProgressBar, AnchorTip, Pill } from './ui';
import type { PillTone } from './ui/Pill';
import type { QuantOption, FitEstimate, DownloadProgress } from '../../shared/model-manager-types';
import { formatGb, formatGbNumber } from '../../shared/format-bytes';
import { quantOptionKey } from '../../shared/model-manager-types';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';


// quants() decorates every option with a GPU-aware fit label.
export type QuantWithFit = QuantOption & { fit: FitEstimate };

// Bytes → GB with one decimal. WHY 1000-based (card #143, Destin 2026-11-12): the same number Hugging Face shows
// (it was binary GiB, so a model read 74.2 GB here and 79.7 GB on its page). Shared with EngineCard.
export function gb(bytes: number): string {
  return formatGb(bytes);
}

// The number alone, for "74.2 of 113.0 GB" — one unit at the end of the phrase.
export function gbNum(bytes: number): string {
  return formatGbNumber(bytes);
}

// Fit → a status color. These are theme-independent status colors (the app's
// standing rule keeps green/amber/red hardcoded); the label text is plain words
// straight from the estimator.
// WHY a pill, not coloured words (small-fixes-2, Destin "yes, proceed"): "Runs fast — fits on
// your GPU" was green TEXT (amber / red for the others), and the guide keeps status colours out of
// text — "a status label is a small tinted pill in its status colour" (guide "Status and
// notices"; the Local engine's Running / Stopped pill on this same screen). Same words, same
// colours, now in the pill's tint with the words in the normal text colour.
function fitTone(fit: FitEstimate['fit']): PillTone {
  return fit === 'fits' ? 'ok' : fit === 'tight' ? 'warning' : 'danger';
}

/** A model's size and how well it fits, on one centred line: the size, then the fit pill. */
export function SizeAndFit({ q, testId }: { q: QuantWithFit; testId?: string }) {
  return (
    <p className="text-3xs mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1" data-testid={testId} data-centres-agree="size and fit">
      <span><SizeLine q={q} /></span>
      <FitPill fit={q.fit} />
    </p>
  );
}

/** The fit verdict pill. Hover (or tap) opens the numbers it was decided from:
 *  what the model needs against what this computer has, then main's one-line reason.
 *  WHY (Destin 2026-12-10): "Runs, but splits across your GPU and memory" on a
 *  machine he knew had ~110 GB of graphics memory was a verdict with no way to check
 *  it. An older main sends no `memory`: the pill stands alone, as before.
 *  Exported so a test can pin every row without booting the section. */
export function FitPill({ fit }: { fit: FitEstimate }) {
  const pill = <Pill tone={fitTone(fit.fit)} className="cursor-help">{fit.label}</Pill>;
  const m = fit.breakdown?.memory;
  if (!m) return pill;
  const b = fit.breakdown!;
  const upTo = b.contextBytesIsUpperBound ? 'up to ' : '';
  // WHY flex rows, not the size bubble's `grid-cols-[1fr_auto]`: same look, but
  // on the design scale (the design lint ratchets arbitrary values down).
  const row = (label: string, value: string, extra = '') => (
    <div className={`flex justify-between gap-3 ${extra}`}><dt className="text-fg-muted">{label}</dt><dd className="text-fg text-right">{value}</dd></div>
  );
  const note = (text: string, cls = 'text-fg-faint', extra = '') => <div className={extra}><dt className={cls}>{text}</dt></div>;
  return (
    <AnchorTip label={`Why: ${fit.label}`} title="How this was estimated" trigger="hover" placement="bottom" align="start" widthClass="w-72" anchor={pill}>
      <dl className="flex flex-col gap-y-0.5 text-2xs" data-testid="fit-memory">
        {row('This model needs', `${upTo}${gb(m.needBytes)}`)}
        {note('model, its conversation memory and a little working room')}
        {m.gpuBytes !== undefined && row(m.gpuIsShared ? 'Graphics chip can borrow' : 'Graphics chip memory', gb(m.gpuBytes), 'pt-1')}
        {/* WHY (review F8): "shared" was jargon; say where the memory comes from. */}
        {m.gpuIsShared && note('from the same memory the rest of the computer uses')}
        {row('Free right now', gb(m.freeNowBytes), m.gpuBytes === undefined ? 'pt-1' : '')}
        {m.loadedBytes > 0 && row('Held by models already loaded', gb(m.loadedBytes))}
        {/* WHY (review F4): on shared memory the room is the smaller of the chip's
            allowance and what is free, so neither row above is the figure the
            sentence below quotes. Shown only when it differs from the chip's figure. */}
        {m.gpuBytes !== undefined && m.roomBytes < m.gpuBytes && row('Room for this model now', gb(m.roomBytes))}
        {m.totalBytes !== undefined && row('This computer has in all', gb(m.totalBytes))}
        {note(m.why, 'text-fg-2', 'pt-1')}
        {/* R8: the advice is main's sentence, same as the size bubble's. */}
        {b.advice && note(b.advice, 'text-fg-2', 'pt-1')}
        {note('An estimate. Free memory changes as other apps open and close.', 'text-fg-faint', 'pt-1')}
      </dl>
    </AnchorTip>
  );
}

/** The size under a downloadable model (deck S-2, Q-3 pick c; round 2 P-5): ONE
 *  number — what the download takes on disk, model plus vision file — drawn with a
 *  dotted underline. Hover (or tap) breaks it down: model, vision file, and the memory
 *  the context adds while it runs, so "tight" is never a mystery but the row stays a
 *  single line. An older main sends no breakdown: the number stands alone.
 *
 *  Exported (named) for the same reason LocalModelRow is: a test can pin every
 *  state of the bubble without booting the whole section and its models API. */
export function SizeLine({ q }: { q: { totalSizeBytes: number; quant: string; fit: FitEstimate; visionBytes?: number | null } }) {
  const b = q.fit.breakdown;
  const vision = b?.visionBytes ?? q.visionBytes ?? 0;
  const download = q.totalSizeBytes + vision;
  const number = <span className="underline decoration-dotted decoration-fg-faint underline-offset-2 cursor-help">{gb(download)}</span>;
  if (!b) return <span className="text-fg-dim">{number} · {q.quant}</span>;
  const ctxK = Math.round(b.contextLength / 1024);
  // R1-25: when the estimator could not fully read this model's header it
  // returns a CEILING for the context memory, not a reading. Printing a ceiling
  // as an exact figure is fake precision, so the line reads "up to 1.6 GB".
  //
  // It hedges the TOTAL too, and that is the more important half: "Memory while
  // running" is model + context, so a ceiling in one term makes the whole sum a
  // ceiling — and that is the bigger, bolder number, and the one a user decides
  // on. Hedging only the small print underneath would state the estimate as a
  // reading in exactly the place it gets read.
  const upTo = b.contextBytesIsUpperBound ? 'up to ' : '';
  return (
    <span className="text-fg-dim">
      <AnchorTip label={`What ${gb(download)} is made of`} title="What this needs" trigger="hover" placement="bottom" align="start" widthClass="w-64" anchor={number}>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-2xs">
          <dt className="text-fg-muted">Model file</dt><dd className="text-fg text-right">{gb(b.modelBytes)}</dd>
          {vision > 0 && <><dt className="text-fg-muted">Vision file (sees images)</dt><dd className="text-fg text-right">{gb(vision)}</dd></>}
          <dt className="text-fg-muted">Download</dt><dd className="text-fg text-right font-medium">{gb(download)}</dd>
          <dt className="text-fg-muted pt-1">Memory while running</dt><dd className="text-fg text-right pt-1">{upTo}{gb(download + b.contextBytes)}</dd>
          <dt className="text-fg-faint col-span-2">includes {upTo}{gb(b.contextBytes)} for a {ctxK}k context</dt>
          {/* R8: the ONE thing the user can do about a tight or too-large
              verdict, in the estimator's words — the renderer never composes
              this sentence, so the advice a user reads and the verdict main
              reached can never drift apart. Absent on a model that fits. */}
          {b.advice && <dt className="text-fg-2 col-span-2 pt-1">{b.advice}</dt>}
        </dl>
      </AnchorTip>
      {' · '}{q.quant}
    </span>
  );
}

// ── Shared download helpers ──────────────────────────────────────────────────

// The active (in-flight) download for a repo+quant, if any.
// WHY by quantOptionKey, not the quant name: two options can share a quant
// name (QuantOption.variant), and matching by name alone drew one download's
// progress on both rows.
export function activeDownload(downloads: Record<string, DownloadProgress>, repo: string, option: { quant: string; variant?: string }): DownloadProgress | undefined {
  const want = quantOptionKey(option);
  return Object.values(downloads).find(
    (d) => d.repo === repo && quantOptionKey(d) === want && (d.state === 'downloading' || d.state === 'verifying'),
  );
}

// A small progress line + Cancel, shared by cards and rows.
export function DownloadProgressRow({ dl }: { dl: DownloadProgress }) {
  const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100)) : 0;
  return (
    <div className="mt-2 space-y-1">
      {/* Change 46: the fill here was the odd one out — every other bar in the
          app rounds it, this one left it square, so a part-downloaded model had
          a visibly different bar shape from a part-loaded one. */}
      <ProgressBar percent={pct} aria-label="Download progress" />
      <div className="flex items-center justify-between">
        <p className="text-3xs text-fg-muted">
          {dl.state === 'verifying' ? 'Verifying…' : `${gb(dl.receivedBytes)} of ${gb(dl.totalBytes)}`}
          {dl.parts > 1 ? ` · part ${dl.currentPart} of ${dl.parts}` : ''}
        </p>
        {/* "Pause", not "Cancel": stopping keeps every downloaded byte, and the
            row below uses the same word for the same action (Destin, 2026-08-27).
            No longer red — pausing destroys nothing.
            WHY a real Button, not the old underlined text link (fix batch 1
            addendum, 2026-09-24): a paused/resumed download's own action is
            never bare text — matches LocalModelRow's installed-row Pause,
            which already used a proper Button. */}
        <Button variant="ghost" size="sm" onClick={() => void window.claude.models.downloadCancel(dl.downloadId)}>
          Pause
        </Button>
      </div>
    </div>
  );
}

/** The company mark for a local model row or search result, matched off the repo/file name
 *  ("Qwen/Qwen3-30B…", "google/gemma-3…"). Local weights are published under the
 *  lab that trained them, so the name is a reliable signal; anything
 *  unrecognised renders no mark rather than a wrong one. */
export function LocalBrandMark({ id }: { id: string }) {
  const b = resolveModelBrand(id, 'local-engine');
  if (!b?.icon) return null;
  return (
    // `self-start` + a 2px nudge, NOT the row's own alignment: the installed row
    // is a `items-center` flex, so without this the mark floated to the vertical
    // middle of a three-line block instead of sitting beside the name. Destin,
    // review deck 2026-08-31 (MB-6): "top left in-line with the name please, not
    // just on the left side generally". The 2px drops the 14px glyph onto the
    // optical centre of the 16px line box the name renders in.
    <span className="shrink-0 self-start mt-[2px] inline-flex items-center justify-center w-4" style={{ color: b.color }}>
      <ProviderIcon icon={b.icon} size={14} />
    </span>
  );
}
