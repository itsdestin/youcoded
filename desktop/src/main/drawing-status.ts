// drawing-status.ts — is this window drawn with the graphics chip, or on the processor? The renderer offers
// "Reduce visual effects" for the latter (frosted glass on the processor costs ~80 ms a frame).
//
// Chromium's gpu_compositing word is certain; timing guesses would misfire on a busy computer. Re-checked after a
// graphics reset: after too many Chromium silently draws on the processor for the rest of the run.
import { app } from 'electron';

/** Chromium's compositing status words that mean "drawn on the processor". */
export function isSoftwareCompositing(status: string | undefined): boolean {
  return typeof status === 'string' && (status.startsWith('disabled') || status.startsWith('unavailable'));
}

export function drawingWithoutGpu(): boolean {
  try {
    const status = app.getGPUFeatureStatus() as unknown as Record<string, string>;
    return isSoftwareCompositing(status.gpu_compositing);
  } catch {
    // Before ready, or an Electron that refuses: say "graphics chip" so the window never appears by mistake.
    return false;
  }
}

/** Calls onChange(withoutGpu) whenever the answer changes: after a graphics process ends, and on Chromium's own
 *  "graphics information changed" signal. The re-check waits a moment, because Chromium decides whether to restart
 *  the graphics process or fall back to the processor only after the old one is gone. */
export function watchDrawingStatus(onChange: (withoutGpu: boolean) => void): void {
  let last = drawingWithoutGpu();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const recheck = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const now = drawingWithoutGpu();
      if (now !== last) { last = now; onChange(now); }
    }, 2000);
  };
  app.on('child-process-gone', (_event, details) => { if (details.type === 'GPU') recheck(); });
  app.on('gpu-info-update', recheck);
  // One late look: Chromium may settle on processor drawing after start-up with neither signal above.
  setTimeout(recheck, 15000);
}

// Offered once per launch across every window (first claim wins). Not saved, so the next launch asks again.
let offerClaimed = false;
export function claimDrawingOffer(): boolean {
  if (offerClaimed || !drawingWithoutGpu()) return false;
  offerClaimed = true;
  return true;
}
