// Renders the active tip on the buddy's bubble. Never while the tour is up. Holds a NEW tip
// while busy, but leaves a visible one until dismissed.
import React, { useEffect, useState } from 'react';
import GuideBubble from './GuideBubble';
import { dismissTip, stopAllTips, useActiveTip } from './tips';

interface Props {
  busy: boolean;
}

export default function GuideTipHost({ busy }: Props) {
  const tip = useActiveTip();
  // isThinking flips between queued turns; retracting on each flip made a tip blink.
  const [shownTip, setShownTip] = useState<typeof tip>(null);
  useEffect(() => {
    if (!tip || !busy) setShownTip(tip);
  }, [tip, busy]);

  if (!tip || (busy && shownTip !== tip)) return null;
  return (
    <GuideBubble
      eyebrow="Tip"
      label="Tip"
      pose="inquisitive"
      buttons={[
        { label: 'Got it', role: 'next', onClick: dismissTip },
        { label: 'Stop showing tips', onClick: stopAllTips },
      ]}
    >
      {tip.text}
    </GuideBubble>
  );
}
