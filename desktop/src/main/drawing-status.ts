// drawing-status.ts — is this window drawn with the graphics chip, or on the processor? (card #351, lighter-effects
// deck, 2026-12-12.) The renderer offers "Reduce visual effects" once when the answer is "processor": frosted glass
// drawn on the processor costs ~80 ms a frame, which made clicks and scrolling lag (measured on the desktop PC).
//
// WHY Chromium's own answer (gpu_compositing): it is certain. "disabled_software" / "unavailable_software" mean the
// page is composited in software; anything "enabled" means the graphics chip draws. Guessing from timings would
// sometimes offer the window on a busy but healthy computer.
//
// WHY re-checked after a graphics reset: the chip can reset mid-session (21 resets on the laptop on 2026-12-11), and
// after too many Chromium gives up on it and draws on the processor for the rest of the run, with no other sign.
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
  // WHY one late look (code review F7): Chromium may settle on processor drawing shortly after start-up without either
  // signal above; a single check once the app has settled catches that. One timer, once.
  setTimeout(recheck, 15000);
}

// The offer is shown once per launch across every window: the first window to claim it while drawing without the
// graphics chip gets it. A launch-long flag, not saved: next launch asks again (Destin, lighter-effects deck D-4).
let offerClaimed = false;
export function claimDrawingOffer(): boolean {
  if (offerClaimed || !drawingWithoutGpu()) return false;
  offerClaimed = true;
  return true;
}
