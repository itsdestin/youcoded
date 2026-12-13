// LighterEffectsOffer — the small window that offers Reduce visual effects when the app is drawing without its
// graphics chip (card #351, deck docs/archive/design/2026-12-12-lighter-effects). Destin picked the small-window design
// (D-3); after the build he put the Settings switch row in it (above the buttons), made the button Dismiss and retyped the words
// (deck W-11 / P-15). Built like Close session: ✕ to close, "Don't ask again" at the bottom left balanced by the one
// filled button (design guide principle 6, P-15).
//
// When it shows (deck W-3, all ticked): drawing without the graphics chip (Chromium's own answer, main/
// drawing-status.ts), Reduce visual effects off, Don't ask again never chosen, and not yet shown this launch in any
// window (main hands the claim to the first window that asks). Asked once the first screen has drawn, and again whenever
// drawing moves off the chip mid-run (a graphics reset). Phones and remote browsers always answer "graphics chip".
import { useEffect, useState } from 'react';
import { Button, Dialog, Toggle } from './ui';
import { ReduceEffectsRow } from './appearance/ReduceEffectsRow';
import { useScreenOpen } from '../shoot-mode';
import { useTheme } from '../state/theme-context';

// Words: Destin's, retyped on the real screen (deck W-11, 2026-12-13).
const MESSAGE = 'GPU acceleration is unavailable, so your app may feel slow. You can enable reduced visual effects to keep things responsive. Change this any time in settings.';
/** "Don't ask again", remembered on this computer. WHY localStorage: the same choice the plugin turned-off notice
 *  makes for "once" (PluginTurnedOffNotice.tsx); it survives relaunches and is shared by every window. */
export const LIGHTER_OFFER_OFF_KEY = 'youcoded-reduce-effects-offer-off';

function offerTurnedOff(): boolean {
  try { return localStorage.getItem(LIGHTER_OFFER_OFF_KEY) === '1'; } catch { return false; }
}

export function LighterEffectsOffer() {
  const [open, setOpen] = useState(false);
  const [dontAsk, setDontAsk] = useState(false);
  const { reducedEffects, setReducedEffects } = useTheme();
  // The photo-only build opens the screen by name.
  useScreenOpen('chat/lighter-offer', () => setOpen(true));

  useEffect(() => {
    // Nothing to offer, and no reason to ask main, when it is already on or turned off for good.
    if (reducedEffects || offerTurnedOff()) return;
    const perf = window.claude?.performance;
    if (!perf?.drawing) return;
    let cancelled = false;
    // WHY (pre-merge review #6): a graphics reset in the first seconds must not open the window during start-up
    // either; change signals count only once the first, deferred ask has run.
    let started = false;
    const ask = () => {
      started = true;
      perf.drawing({ claim: true }).then((r) => {
        if (!cancelled && r.claimed) setOpen(true);
      }).catch(() => { /* benign: no answer means "do not show" — the offer must never appear by mistake */ });
    };
    // WHY wait (deck W-4): the window must never delay the app opening. Ask only once the first screen has drawn
    // (the next frame) and the page has a quiet moment (idle, at most 3 s later).
    let idle = 0;
    const frame = requestAnimationFrame(() => {
      const ric = (window as any).requestIdleCallback as ((cb: () => void, o: { timeout: number }) => number) | undefined;
      idle = ric ? ric(ask, { timeout: 3000 }) : window.setTimeout(ask, 500);
    });
    // A graphics reset that ends in processor drawing: ask again (main still hands out only one claim per launch).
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
      // WHY dim only (deck W-4, ticked): this appears exactly when blurring is slow; a blurred background behind it
      // is redone every frame the theme's particles move, so the window itself would lag.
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
      {/* WHY the Settings row itself, under the message just above the buttons (deck P-15, then W-13: "put it on the
          bottom above the dismiss button and dont ask toggle"): the switch acts at once, the window stays open so the
          change can be seen and undone, and Dismiss closes it either way. */}
      <div className="space-y-3">
        <p className="text-sm text-fg-2">{MESSAGE}</p>
        <ReduceEffectsRow checked={reducedEffects} onChange={setReducedEffects} />
      </div>
    </Dialog>
  );
}
