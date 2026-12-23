// The tour: walks GUIDE_STOPS on the buddy's bubble, opens each stop's screen, rings its
// control, offers "Do it now". It owns only the index; App.tsx opens screens via callbacks.
import { useCallback, useEffect, useState } from 'react';
import GuideBubble, { type GuideBubbleButton } from './GuideBubble';
import GuideRing, { findGuideAnchor } from './GuideRing';
import { useGuideAdvance } from './guide-events';
import { useTourHeld, useGuideAtTop } from './guide-hold';
import { GUIDE_STOPS, type GuideAction, type GuideScreen, type GuideStop } from './guide-stops';
import { ScreenMark } from '../../shoot-mode';
import { takeTourStart } from './guide-state';
import { useEscClose } from '../../hooks/use-esc-close';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';

interface Props {
  stops?: readonly GuideStop[];
  /** Also on Back. */
  onOpenScreen: (screen: GuideScreen) => void;
  /** `stay` (Escape): close only the bubble. */
  onExit: (done: boolean, stay?: boolean) => void;
  onMarketplace?: () => void;
}

export default function GuideTour({ stops = GUIDE_STOPS, onOpenScreen, onExit, onMarketplace }: Props) {
  const [index, setIndex] = useState(() => { const at = takeTourStart(); return Math.max(0, at ? stops.findIndex((s) => s.id === at) : 0); });
  const stop = stops[index];
  const narrow = useNarrowViewport();
  const held = useTourHeld();
  const dockTop = useGuideAtTop();
  const last = index === stops.length - 1;

  // `escKey` re-registers Escape in the same update that opens the screen (see TourEscape).
  const [escKey, setEscKey] = useState(0);
  useEffect(() => { if (stop && !held) { onOpenScreen(stop.screen); setEscKey((k) => k + 1); } }, [stop, held, onOpenScreen]);

  // "Do it now" only while its control is on screen. Polled: it arrives with the screen's
  // transition. The same poll picks `text` or `textWhenMissing`.
  const actionAnchor = stop?.action?.kind === 'click-anchor' ? stop.action.anchor : null;
  const [actionAvailable, setActionAvailable] = useState(false);
  const [anchorPresent, setAnchorPresent] = useState(true);
  useEffect(() => {
    const check = () => {
      setActionAvailable(!!actionAnchor && !!findGuideAnchor(actionAnchor));
      setAnchorPresent(!stop?.anchor || !!findGuideAnchor(stop.anchor));
    };
    check();
    const t = setInterval(check, 300);
    return () => clearInterval(t);
  }, [actionAnchor, stop]);

  // Asked on arriving at a stop that words it differently, so a download that has since finished says so.
  const [download, setDownload] = useState<string | null>(null);
  useEffect(() => {
    if (!stop?.textWhileDownloading) return;
    let alive = true;
    void Promise.resolve(window.claude?.firstRun?.localDownload?.())
      .then((s) => { if (alive) setDownload(s?.state ?? null); })
      .catch(() => { /* benign: keeps the usual sentence */ });
    return () => { alive = false; };
  }, [stop]);

  useGuideAdvance(useCallback(() => {
    if (stop?.screen === 'welcome-form' && index < stops.length - 1) setIndex(index + 1);
  }, [stop, index, stops.length]));

  const runAction = useCallback((action: GuideAction) => {
    if (action.kind === 'marketplace') { onMarketplace?.(); return; }
    // Press the very control the ring is around, never a second code path.
    findGuideAnchor(action.anchor)?.click();
  }, [onMarketplace]);

  // Held, not closed: the tour keeps its place and carries on.
  if (!stop || held) return null;

  const buttons: GuideBubbleButton[] = [];
  if (index > 0) buttons.push({ label: 'Back', onClick: () => setIndex(index - 1) });
  if (stop.action && (stop.action.kind !== 'click-anchor' || actionAvailable)) {
    buttons.push({ label: stop.action.label, onClick: () => runAction(stop.action!) });
  }
  if (!last) buttons.push({ label: 'Skip tour', onClick: () => onExit(false) });
  buttons.push({ label: last ? 'Done' : 'Next', role: 'next', onClick: () => (last ? onExit(true) : setIndex(index + 1)) });

  return (
    <>
      <TourEscape key={escKey} onSkip={onExit} />
      {stop.anchor && <GuideRing anchor={stop.anchor} />}
      <GuideBubble eyebrow={`${index + 1} of ${stops.length}`} buttons={buttons} pose={stop.pose} label="Tour" atTop={(narrow && stop.screen === 'welcome-form') || (dockTop && (stop.screen === 'welcome' || stop.screen === 'welcome-form'))} onClose={() => onExit(false, true)}>
        {(download === 'downloading' || download === 'finishing') && stop.textWhileDownloading ? stop.textWhileDownloading
          : download === 'stopped' && stop.textWhenDownloadStopped ? stop.textWhenDownloadStopped
          : !anchorPresent && stop.textWhenMissing ? stop.textWhenMissing : stop.text}
        <ScreenMark name={`tour/${stop.id}`} />
      </GuideBubble>
    </>
  );
}

/**
 * Escape goes to the LAST overlay registered, and a stop's screen registers after the tour:
 * remounting by `key` puts the tour back on top. A dialog that opens late still takes one first.
 */
function TourEscape({ onSkip }: { onSkip: (done: boolean, stay?: boolean) => void }) {
  // Not a popup: Enter keeps working in the message box for "do it now" steps.
  useEscClose(true, useCallback(() => onSkip(false, true), [onSkip]), { notPopup: true });
  return null;
}
