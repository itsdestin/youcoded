// Offers Reduce visual effects when the app draws without the graphics chip (main/drawing-status.ts). Shown if the
// setting is off, "Don't ask again" was never chosen, and no window has claimed it this launch. Phones and remote
// browsers always report a graphics chip.
import { useEffect, useState } from 'react';
import { Button, Dialog, Toggle } from './ui';
import { ReduceEffectsRow } from './appearance/ReduceEffectsRow';
import { useHoldGuide } from './guide/guide-hold';
import { useScreenOpen } from '../shoot-mode';
import { useTheme } from '../state/theme-context';

const MESSAGE = 'GPU acceleration is unavailable, so your app may feel slow. You can enable reduced visual effects to keep things responsive. Change this any time in settings.';
/** Survives relaunches, shared by every window. */
export const LIGHTER_OFFER_OFF_KEY = 'youcoded-reduce-effects-offer-off';

function offerTurnedOff(): boolean {
  try { return localStorage.getItem(LIGHTER_OFFER_OFF_KEY) === '1'; } catch { return false; }
}

export function LighterEffectsOffer() {
  const [open, setOpen] = useState(false);
  const [dontAsk, setDontAsk] = useState(false);
  const { reducedEffects, setReducedEffects } = useTheme();
  useScreenOpen('chat/lighter-offer', () => setOpen(true));
  // One thing to answer at a time: the tour and tips wait until this is closed.
  useHoldGuide(open, 'all');

  useEffect(() => {
    if (reducedEffects || offerTurnedOff()) return;
    const perf = window.claude?.performance;
    if (!perf?.drawing) return;
    let cancelled = false;
    // A graphics reset during start-up must not open it either: changes count only after the first ask.
    let started = false;
    const ask = () => {
      started = true;
      perf.drawing({ claim: true }).then((r) => {
        if (!cancelled && r.claimed) setOpen(true);
      }).catch(() => { /* benign: no answer means "do not show" — the offer must never appear by mistake */ });
    };
    // Asked after the first screen has drawn and the page is idle, so it never delays opening.
    let idle = 0;
    const frame = requestAnimationFrame(() => {
      const ric = (window as any).requestIdleCallback as ((cb: () => void, o: { timeout: number }) => number) | undefined;
      idle = ric ? ric(ask, { timeout: 3000 }) : window.setTimeout(ask, 500);
    });
    const off = perf.onDrawingChanged?.((s) => { if (s.withoutGpu && started) ask(); });
    return () => {
      cancelled = true; off?.(); cancelAnimationFrame(frame);
      const cic = (window as any).cancelIdleCallback as ((id: number) => void) | undefined;
      if (idle) (cic ?? window.clearTimeout)(idle);
    };
  }, [reducedEffects]);

  if (!open) return null;
  const close = () => {
    if (dontAsk) { try { localStorage.setItem(LIGHTER_OFFER_OFF_KEY, '1'); } catch { /* benign: storage refused, so it asks again next launch — the worst case is one more offer */ } }
    setOpen(false);
  };
  return (
    <Dialog
      screen="chat/lighter-offer"
      open
      onClose={close}
      size="panel"
      // Dim only: a background blur is exactly what is slow here.
      dimOnly
      title="Reduce visual effects?"
      footer={
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-2xs text-fg-muted whitespace-nowrap cursor-pointer">
            <Toggle checked={dontAsk} onChange={setDontAsk} aria-label="Don't ask again" />
            Don't ask again
          </label>
          <Button size="sm" className="whitespace-nowrap" onClick={close}>Dismiss</Button>
        </div>
      }
    >
      {/* The switch acts at once and the window stays open so it can be undone. */}
      <div className="space-y-3">
        <p className="text-sm text-fg-2">{MESSAGE}</p>
        <ReduceEffectsRow checked={reducedEffects} onChange={setReducedEffects} />
      </div>
    </Dialog>
  );
}
