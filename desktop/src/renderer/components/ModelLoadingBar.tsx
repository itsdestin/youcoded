import React, { useEffect, useRef, useState } from 'react';
import type { EngineModelState } from '../../shared/engine-types';
import { Button, ProgressBar, Tooltip } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';
import { useSecondsTick } from '../hooks/useSecondsTick';
import { formatEta } from './ThinkingIndicator';
import { formatGbNumber } from '../../shared/format-bytes';

// Status strip above the input for a native (local-model) session: loading (bytes bar, then
// "Preparing…", or a sweep without byte counts), or "unloaded · Reload" once the model has
// been resident. Nothing when loaded. Placed outside chat-pane so it is not clipped.

interface Props {
  modelState: EngineModelState | null;
  modelInfo: { modelId: string; sizeBytes: number | null } | null;
  loadedBytes: number | null;
  /** No byte measurement here (Windows, macOS): past load time on this machine; fills by time. */
  loadExpectedMs?: number | null;
  /** Why it is not loaded, when that was not to save memory (the engine died, a load failed). */
  unloadReason?: string | null;
  /** Loaded at least once this session; gates Reload so a first load never flashes it. */
  everResident: boolean;
  isThinking: boolean;
  onReload: (modelId: string) => void;
}

function friendlyName(modelId: string): string {
  return modelId
    .replace(/-\d{5}-of-\d{5}$/i, '')
    .replace(/-(UD-)?[QIF]\d[^-]*(_[A-Z0-9]+)*$/i, '')
    .replace(/-(UD-)?(BF16|F16|F32|MXFP4(_MOE)?)$/i, '');
}

function gbNum(bytes: number | null | undefined): string {
  return formatGbNumber(bytes ?? 0); // 1000-based like Hugging Face
}

// Below 100: on Vulkan the process RSS can peak under the file size.
const FINALIZE_PCT = 99;
// No growth this long while 'loading' also counts as finalizing...
const PLATEAU_MS = 2500;
// ...but only once most of the file is in: an early pause is a pause, not the end.
const PLATEAU_MIN_PCT = 90;
// A time-left needs a steady speed first: the first seconds are engine startup.
const ETA_MIN_ELAPSED_S = 3;
const ETA_MIN_PCT = 5;

// forwardRef: ChatView measures this strip to lift .jump-to-bottom above it. The ref is on the
// absolutely positioned root: a static wrapper would measure 0.
const ModelLoadingBar = React.forwardRef<HTMLDivElement, Props>(function ModelLoadingBar(
  { modelState, modelInfo, loadedBytes, loadExpectedMs, unloadReason, everResident, isThinking, onReload },
  ref,
) {
  const notResident = modelState === 'sleeping' || modelState === 'unloaded';
  // Loading, or a turn is waking it. Not "never resident": that also matches a failed load or a
  // stopped engine, which showed "Loading…" forever.
  const loading =
    modelState === 'loading' ||
    (isThinking && notResident);
  const showReload = !isThinking && notResident && everResident;

  // Elapsed ticker; also the 1s heartbeat that re-checks the plateau when byte updates stop.
  const [loadStartedAt, setLoadStartedAt] = useState<number | null>(null);
  useEffect(() => {
    setLoadStartedAt(loading ? Date.now() : null);
  }, [loading, modelInfo?.modelId]);
  // The fill never goes backwards within one load: the reading drops to zero between retries.
  const peakBytesRef = useRef<number>(0);
  const peakModelRef = useRef<string | undefined>(undefined);
  if (peakModelRef.current !== modelInfo?.modelId || (!loading && !isThinking)) { peakBytesRef.current = 0; peakModelRef.current = modelInfo?.modelId; }
  if (loading && loadedBytes != null && loadedBytes > peakBytesRef.current) peakBytesRef.current = loadedBytes;
  const shownBytes = loading && peakBytesRef.current > 0 ? peakBytesRef.current : loadedBytes;
  const now = useSecondsTick(loading);
  const elapsed = loadStartedAt == null ? 0 : Math.max(0, Math.floor((now - loadStartedAt) / 1000));

  // Last time bytes grew, to detect a plateau.
  const lastBytesRef = useRef<number | null>(null);
  const lastGrowthAtRef = useRef<number>(0);
  useEffect(() => {
    if (!loading) { lastBytesRef.current = null; lastGrowthAtRef.current = 0; return; }
    if (loadedBytes != null && (lastBytesRef.current == null || loadedBytes > lastBytesRef.current)) {
      lastBytesRef.current = loadedBytes;
      lastGrowthAtRef.current = Date.now();
    }
  }, [loading, loadedBytes]);

  if (!modelInfo || (!loading && !showReload)) return null;

  const name = friendlyName(modelInfo.modelId);
  // GGUF filenames name their company, so the mark resolves from the id (else none).
  const brand = resolveModelBrand(modelInfo.modelId, 'local-engine');
  const size = modelInfo.sizeBytes;
  const hasProgress = loading && shownBytes != null && shownBytes > 0 && size != null && size > 0;
  const pct = hasProgress ? Math.min(100, Math.round((shownBytes! / size!) * 100)) : 0;
  const plateaued =
    hasProgress && pct >= PLATEAU_MIN_PCT && lastGrowthAtRef.current > 0 && Date.now() - lastGrowthAtRef.current > PLATEAU_MS;
  const finalizing = hasProgress && (pct >= FINALIZE_PCT || plateaued);
  // Time left to finish READING the file; it omits the finishing-up step, so errs early.
  const elapsedMs = loadStartedAt == null ? 0 : now - loadStartedAt;
  const readEta = hasProgress && !finalizing && elapsed >= ETA_MIN_ELAPSED_S && pct >= ETA_MIN_PCT
    ? formatEta(((size! - shownBytes!) / shownBytes!) * elapsedMs)
    : null;
  // Time-based fill only within the usual time, capped short of full; past it, back to the sweep.
  const timedLeftMs = !hasProgress && loadExpectedMs ? loadExpectedMs - elapsedMs : null;
  const timed = loading && timedLeftMs != null && timedLeftMs > 0;
  const timedPct = timed ? Math.min(95, Math.round((elapsedMs / loadExpectedMs!) * 100)) : 0;

  return (
    // The chat pane's edges: a max-width centred on the outer shell crosses an open drawer.
    <div ref={ref} className="model-status-strip absolute inset-x-3 z-10">
      <div className="layer-surface px-4 py-3">
        {loading ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-center gap-1.5 text-sm text-fg-2">
              <BrailleSpinner size="sm" />
              {finalizing ? (
                <>
                  <span className="italic">Preparing</span>
                  {brand?.icon && <span className="inline-flex shrink-0" style={{ color: brand.color }}><ProviderIcon icon={brand.icon} size={12} /></span>}
                  <span className="font-medium">{name}</span>
                  <Tooltip text="Weights are loaded — allocating memory and warming up the model">
                  <span
                    className="text-fg-dim text-xs"
                  >
                    · finishing up · {elapsed}s
                  </span>
                  </Tooltip>
                </>
              ) : (
                <>
                  <span className="italic">Loading</span>
                  {brand?.icon && <span className="inline-flex shrink-0" style={{ color: brand.color }}><ProviderIcon icon={brand.icon} size={12} /></span>}
                  <span className="font-medium">{name}</span>
                  {hasProgress ? (
                    <span className="text-fg-dim text-xs tabular-nums">
                      · {gbNum(shownBytes)} / {gbNum(size)} GB · {readEta ?? `${elapsed}s`}
                    </span>
                  ) : timed ? (
                    <span className="text-fg-dim text-xs tabular-nums">
                      {size != null ? `· ${gbNum(size)} GB ` : ''}· {formatEta(timedLeftMs) ?? `${elapsed}s`}
                    </span>
                  ) : size != null ? (
                    <span className="text-fg-dim text-xs">· {gbNum(size)} GB · {elapsed}s</span>
                  ) : (
                    <span className="text-fg-muted text-xs tabular-nums">· {elapsed}s</span>
                  )}
                </>
              )}
            </div>
            {finalizing ? (
              <div className="model-load-finalize h-1.5 rounded-full" />
            ) : timed ? (
              <ProgressBar percent={timedPct} aria-label={`Loading ${name}`} />
            ) : hasProgress ? (
              <ProgressBar percent={pct} aria-label={`Loading ${name}`} />
            ) : (
              <div className="model-load-track h-1.5 rounded-full bg-inset" />
            )}
          </div>
        ) : (
          <div className="flex items-center justify-center gap-3">
            <span className="text-sm text-fg-muted min-w-0">{unloadReason || 'Model unloaded to save memory.'}</span>
            <Button size="sm" onClick={() => onReload(modelInfo.modelId)} className="shrink-0">
              Reload model
            </Button>
          </div>
        )}
      </div>
    </div>
  );
});

export default ModelLoadingBar;
