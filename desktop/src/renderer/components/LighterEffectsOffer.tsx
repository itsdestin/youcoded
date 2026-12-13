// LighterEffectsOffer — the small window that offers Reduced effects when the app is drawing without its graphics chip
// (card #351, deck docs/active/design/2026-12-12-lighter-effects). Destin picked the small-window design (D-3) and its
// words: title "Reduce visual effects", button "Enable reduced effects". Built like Close session: ✕ to close, "Don't ask
// again" at the bottom left balanced by the one filled button (design guide principle 6, P-15).
// WHY still behind the workbench switch: the detection (no graphics chip) is built after the before-build walkthrough.
import { useState } from 'react';
import { Button, Dialog, Toggle } from './ui';
import { useScreenOpen } from '../shoot-mode';
import { useTheme } from '../state/theme-context';
import { workbenchLighterOffer } from '../workbench-mode';

const MESSAGE = 'YouCoded is drawing without your graphics chip, so it may feel slow. Reduced effects keep it responsive.';

export function LighterEffectsOffer() {
  const [open, setOpen] = useState(() => workbenchLighterOffer());
  const [dontAsk, setDontAsk] = useState(false);
  const { setReducedEffects } = useTheme();
  // The photo-only build opens the screen by name; the window already opens from its ?lighterOffer=1 switch.
  useScreenOpen('chat/lighter-offer', () => setOpen(true));
  if (!open) return null;
  const enable = () => { setReducedEffects(true); setOpen(false); };
  return (
    <Dialog
      screen="chat/lighter-offer"
      open
      onClose={() => setOpen(false)}
      size="panel"
      title="Reduce visual effects"
      footer={
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-2xs text-fg-muted whitespace-nowrap cursor-pointer">
            <Toggle checked={dontAsk} onChange={setDontAsk} aria-label="Don't ask again" />
            Don't ask again
          </label>
          <Button size="sm" className="whitespace-nowrap" onClick={enable}>Enable reduced effects</Button>
        </div>
      }
    >
      <p className="text-sm text-fg-2">{MESSAGE}</p>
    </Dialog>
  );
}
