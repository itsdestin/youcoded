// Renders the active tip on the buddy's bubble. Never while the tour is up. Holds a NEW tip
// while busy, but leaves a visible one until dismissed. Steps aside while the guide is held (guide-hold.ts).
import { useEffect, useState } from 'react';
import GuideBubble from './GuideBubble';
import { ScreenMark } from '../../shoot-mode';
import { dismissTip, stopAllTips, useActiveTip } from './tips';
import { useTipsHeld } from './guide-hold';

interface Props {
  busy: boolean;
}

export default function GuideTipHost({ busy }: Props) {
  const tip = useActiveTip();
  const held = useTipsHeld();
  // isThinking flips between queued turns; retracting on each flip made a tip blink.
  const [shownTip, setShownTip] = useState<typeof tip>(null);
  useEffect(() => {
    if (!tip || !busy) setShownTip(tip);
  }, [tip, busy]);

  if (held || !tip || (busy && shownTip !== tip)) return null;
  return (
    <GuideBubble
      eyebrow="Tip"
      label="Tip"
      pose="inquisitive"
      // WHY: the notes tip is raised BY the Close session popup, right where its confirm button is.
      underPopups={tip.id === 'notes'}
      buttons={[
        { label: 'Got it', role: 'next', onClick: dismissTip },
        { label: 'Stop showing tips', onClick: stopAllTips },
      ]}
    >
      {tip.text}
      {/* shoot's `tip/<id>` screens prove which tip is showing (renders nothing outside the photo-only build). */}
      <ScreenMark name={`tip/${tip.id}`} />
    </GuideBubble>
  );
}
