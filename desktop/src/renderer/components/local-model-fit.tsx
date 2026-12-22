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

// Bytes to GB, 1000-based so the number matches Hugging Face's.
export function gb(bytes: number): string {
  return formatGb(bytes);
}

// The number alone, for "74.2 of 113.0 GB" — one unit at the end of the phrase.
export function gbNum(bytes: number): string {
  return formatGbNumber(bytes);
}

// Fit is a status colour, drawn as a pill tint; the words stay in the normal text colour.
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

/** The fit verdict pill; hover or tap shows the numbers it was decided from. An older main sends no `memory`, so
 * the pill stands alone. Exported for tests. */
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
        {/* Say where shared memory comes from. */}
        {m.gpuIsShared && note('from the same memory the rest of the computer uses')}
        {row('Free right now', gb(m.freeNowBytes), m.gpuBytes === undefined ? 'pt-1' : '')}
        {m.loadedBytes > 0 && row('Held by models already loaded', gb(m.loadedBytes))}
        {/* On shared memory the room is the smaller of the chip's allowance and what is free; shown only when it
            differs. */}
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

/** A downloadable model's one size (model plus vision file), with a breakdown on hover or tap. Exported for tests. */
export function SizeLine({ q }: { q: { totalSizeBytes: number; quant: string; fit: FitEstimate; visionBytes?: number | null } }) {
  const b = q.fit.breakdown;
  const vision = b?.visionBytes ?? q.visionBytes ?? 0;
  const download = q.totalSizeBytes + vision;
  const number = <span className="underline decoration-dotted decoration-fg-faint underline-offset-2 cursor-help">{gb(download)}</span>;
  if (!b) return <span className="text-fg-dim">{number} · {q.quant}</span>;
  const ctxK = Math.round(b.contextLength / 1024);
  // A ceiling estimate reads "up to", on the total as well: printing it as exact would be false precision.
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
          {/* The estimator's own advice for a tight or too-large verdict; the renderer never writes it. */}
          {b.advice && <dt className="text-fg-2 col-span-2 pt-1">{b.advice}</dt>}
        </dl>
      </AnchorTip>
      {' · '}{q.quant}
    </span>
  );
}

// ── Shared download helpers ──────────────────────────────────────────────────

// The live download for this repo and quant, matched by quantOptionKey since two options can share a quant name.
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
      <ProgressBar percent={pct} aria-label="Download progress" />
      <div className="flex items-center justify-between">
        <p className="text-3xs text-fg-muted">
          {dl.state === 'verifying' ? 'Verifying…' : `${gb(dl.receivedBytes)} of ${gb(dl.totalBytes)}`}
          {dl.parts > 1 ? ` · part ${dl.currentPart} of ${dl.parts}` : ''}
        </p>
        {/* "Pause": stopping keeps every downloaded byte, so it is not red. */}
        <Button variant="ghost" size="sm" onClick={() => void window.claude.models.downloadCancel(dl.downloadId)}>
          Pause
        </Button>
      </div>
    </div>
  );
}

/** The company mark matched from the repo or file name; unrecognised names get none. */
export function LocalBrandMark({ id }: { id: string }) {
  const b = resolveModelBrand(id, 'local-engine');
  if (!b?.icon) return null;
  return (
    // `self-start` and a 2px nudge put the mark beside the name rather than mid-row.
    <span className="shrink-0 self-start mt-[2px] inline-flex items-center justify-center w-4" style={{ color: b.color }}>
      <ProviderIcon icon={b.icon} size={14} />
    </span>
  );
}
