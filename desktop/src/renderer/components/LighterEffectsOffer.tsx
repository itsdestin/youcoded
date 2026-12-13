// LighterEffectsOffer — "this computer is drawing without its graphics chip; turn on lighter effects?" (card: lighter effects,
// deck docs/active/design/2026-12-12-lighter-effects). Three DESIGNS for Destin to pick from, each built from a notice the app
// already has, so nothing new is learned:
//   floating — the floating notice above the message box that waits until closed (FloatingNotices' needs-you slot, K-7 buttons)
//   band     — the thin strip above the message box (NoticeBand, as "Connecting tools…" and a held-back send)
//   dialog   — a small window like "Close session" (✕ to close, "Don't show again" beside the one filled button)
// WHY only behind the workbench switch for now: the detection (no graphics chip) is not built yet; this is the design round.
import { useState } from 'react';
import { Toast } from './ui/Toast';
import { Button, Dialog, Toggle } from './ui';
import { NoticeBand } from './NoticeBand';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import { useTheme } from '../state/theme-context';
import { workbenchLighterOffer } from '../workbench-mode';

const MESSAGE = 'YouCoded is drawing without your graphics chip, so it may feel slow. Lighter effects keep it responsive.';

function useOffer(design: 'floating' | 'band' | 'dialog') {
  const [open, setOpen] = useState(() => workbenchLighterOffer() === design);
  const { setReducedEffects } = useTheme();
  return {
    open,
    close: () => setOpen(false),
    turnOn: () => { setReducedEffects(true); setOpen(false); },
  };
}

/** The floating and dialog designs; mounted with the start-up notices. */
export function LighterEffectsOffer() {
  const floating = useOffer('floating');
  const dialog = useOffer('dialog');
  const [dontAsk, setDontAsk] = useState(false);
  // The photo-only build opens the screen by name; each design already opens from its ?lighterOffer= switch, so nothing to do here.
  useScreenOpen('chat/lighter-offer', () => {}, ['band', 'dialog']);
  return (
    <>
      {floating.open && (
        <>
          <ScreenMark name="chat/lighter-offer" />
          <Toast
            variant="global"
            message={MESSAGE}
            durationMs={null}
            dismissible
            onDismiss={floating.close}
            actions={[
              { label: "Don't ask again", onClick: floating.close },
              { label: 'Turn on lighter effects', onClick: floating.turnOn, primary: true },
            ]}
          />
        </>
      )}
      {dialog.open && (
        <Dialog
          screen="chat/lighter-offer"
          open
          onClose={dialog.close}
          size="panel"
          title="Make YouCoded lighter?"
          footer={
            // Same footer as Close session (P-15): "Don't show again" at the left, balanced by the one filled button.
            <div className="flex items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-2xs text-fg-muted whitespace-nowrap cursor-pointer">
                <Toggle checked={dontAsk} onChange={setDontAsk} aria-label="Don't ask again" />
                Don't ask again
              </label>
              <Button size="sm" className="whitespace-nowrap" onClick={dialog.turnOn}>Turn on lighter effects</Button>
            </div>
          }
        >
          <p className="text-sm text-fg-2">{MESSAGE}</p>
        </Dialog>
      )}
    </>
  );
}

/** The band design; drawn by the message box with its other strips. */
export function LighterEffectsBand() {
  const band = useOffer('band');
  if (!band.open) return null;
  return (
    <NoticeBand
      className="px-2 sm:px-3 pb-1.5"
      mark={<ScreenMark name="chat/lighter-offer" />}
      tone="warn"
      text={MESSAGE}
      onDismiss={band.close}
      actions={[
        { label: "Don't ask again", onClick: band.close },
        { label: 'Turn on lighter effects', onClick: band.turnOn, primary: true },
      ]}
    />
  );
}
