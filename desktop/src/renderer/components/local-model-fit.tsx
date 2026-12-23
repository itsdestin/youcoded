import { Button, ProgressBar, AnchorTip, Pill } from './ui';
import type { PillTone } from './ui/Pill';
import type { QuantOption, FitEstimate, DownloadProgress } from '../../shared/model-manager-types';
import { formatGb, formatMbWhole } from '../../shared/format-bytes';
import { announceFailed } from '../utils/announce';
import { quantOptionKey } from '../../shared/model-manager-types';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';


export type QuantWithFit = QuantOption & { fit: FitEstimate };

// 1000-based so the number matches Hugging Face's.
export function gb(bytes: number): string {
  // A small file in gigabytes reads "0.0 of 0.1 GB".
  return bytes > 0 && bytes < 1_000_000_000 ? formatMbWhole(bytes) : formatGb(bytes);
}

// An assumed 100 Mbit/s line: nothing is measured before a download starts, so the words say "fast internet".
function downloadTime(bytes: number): string {
  const min = Math.round(bytes / 12_500_000 / 60);
  if (min < 1) return 'under 1 min on fast internet';
  return `about ${min < 90 ? `${min} min` : `${Math.round(min / 60)} hr`} on fast internet`;
}

/** Stop a download and wait until it has stopped: events lag, and its files must not be removed under it. */
export function cancelAndWait(downloadId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
      if (p.downloadId === downloadId && p.state === 'cancelled') { off(); resolve(); }
    });
    window.claude.models.downloadCancel(downloadId).catch(() => { off(); resolve(); });
    // In case the event is lost.
    setTimeout(() => { off(); resolve(); }, 5000);
  });
}

// Status colour goes in the pill tint, not the words.
function fitTone(fit: FitEstimate['fit']): PillTone {
  return fit === 'fits' ? 'ok' : fit === 'tight' ? 'warning' : 'danger';
}

export function SizeAndFit({ q, testId, eta }: { q: QuantWithFit; testId?: string; eta?: boolean }) {
  return (
    <p className="text-3xs mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1" data-testid={testId} data-centres-agree="size and fit">
      <span><SizeLine q={q} /></span>
      {eta && <span className="text-fg-muted">{downloadTime(q.totalSizeBytes + (q.fit.breakdown?.visionBytes ?? q.visionBytes ?? 0))}</span>}
      <FitPill fit={q.fit} />
    </p>
  );
}

/** The fit pill; hover or tap shows its numbers. An older main sends no `memory`. */
export function FitPill({ fit }: { fit: FitEstimate }) {
  const pill = <Pill tone={fitTone(fit.fit)} className="cursor-help">{fit.label}</Pill>;
  const m = fit.breakdown?.memory;
  if (!m) return pill;
  const b = fit.breakdown!;
  const upTo = b.contextBytesIsUpperBound ? 'up to ' : '';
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
        {m.gpuIsShared && note('from the same memory the rest of the computer uses')}
        {row('Free right now', gb(m.freeNowBytes), m.gpuBytes === undefined ? 'pt-1' : '')}
        {m.loadedBytes > 0 && row('Held by models already loaded', gb(m.loadedBytes))}
        {m.gpuBytes !== undefined && m.roomBytes < m.gpuBytes && row('Room for this model now', gb(m.roomBytes))}
        {m.totalBytes !== undefined && row('This computer has in all', gb(m.totalBytes))}
        {note(m.why, 'text-fg-2', 'pt-1')}
        {b.advice && note(b.advice, 'text-fg-2', 'pt-1')}
        {note('An estimate. Free memory changes as other apps open and close.', 'text-fg-faint', 'pt-1')}
      </dl>
    </AnchorTip>
  );
}

/** A model's one size (with vision file), breakdown on hover or tap. No compression code here ("UD-Q4_K_XL"
 *  means nothing to most people); the expanded list still names each one. Exported for tests. */
export function SizeLine({ q }: { q: { totalSizeBytes: number; quant: string; fit: FitEstimate; visionBytes?: number | null } }) {
  const b = q.fit.breakdown;
  const vision = b?.visionBytes ?? q.visionBytes ?? 0;
  const download = q.totalSizeBytes + vision;
  const number = <span className="underline decoration-dotted decoration-fg-faint underline-offset-2 cursor-help">{gb(download)}</span>;
  if (!b) return <span className="text-fg-dim">{number}</span>;
  const ctxK = Math.round(b.contextLength / 1024);
  // A ceiling estimate reads "up to", on the total too.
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
          {/* The advice is main's sentence; the renderer never writes it. */}
          {b.advice && <dt className="text-fg-2 col-span-2 pt-1">{b.advice}</dt>}
        </dl>
      </AnchorTip>
    </span>
  );
}


// Matched by quantOptionKey: two options can share a quant name.
export function activeDownload(downloads: Record<string, DownloadProgress>, repo: string, option: { quant: string; variant?: string }): DownloadProgress | undefined {
  const want = quantOptionKey(option);
  return Object.values(downloads).find(
    (d) => d.repo === repo && quantOptionKey(d) === want && (d.state === 'downloading' || d.state === 'verifying'),
  );
}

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
        {/* Pause keeps every byte, so it is not red. */}
        <Button variant="ghost" size="sm" onClick={() => void window.claude.models.downloadCancel(dl.downloadId).catch((e) => announceFailed('pause the download', e))}>
          Pause
        </Button>
      </div>
    </div>
  );
}

export function LocalBrandMark({ id }: { id: string }) {
  const b = resolveModelBrand(id, 'local-engine');
  if (!b?.icon) return null;
  return (
    <span className="shrink-0 self-start mt-[2px] inline-flex items-center justify-center w-4" style={{ color: b.color }}>
      <ProviderIcon icon={b.icon} size={14} />
    </span>
  );
}
