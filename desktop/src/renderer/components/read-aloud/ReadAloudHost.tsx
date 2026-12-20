// Mounted once in the chat (card 267 task 9): the first-time card, the download progress, a failure notice, and "stop when the chat changes".
// The card is the voice-typing download card's own frame and words (components/VoiceButton.tsx), placed under the message being read as in
// the approved picture (pictures/design5-media-read-aloud-first-time.png).
import React from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel } from '../overlays/Overlay';
import { Button } from '../ui';
import { ProgressBar } from '../ui/ProgressBar';
import { ErrorState } from '../ui/states';
import { readAloud } from './instance';
import { useReadAloud } from './store';
import { ReadAloudDemo } from './ReadAloudChip';
import { READ_ALOUD_VOICE_DOWNLOAD_MB } from '../../../shared/tts-types';
import { useEscClose } from '../../hooks/use-esc-close';

/** Where to draw the card: just under the message it was asked for, clamped into the window. */
function useCardPosition(key: string | null) {
  const [pos, setPos] = React.useState<{ x: number; y: number } | null>(null);
  React.useLayoutEffect(() => {
    if (!key) { setPos(null); return; }
    const el = [...document.querySelectorAll<HTMLElement>('[data-read-key]')].find((e) => e.dataset.readKey === key);
    const r = el?.getBoundingClientRect();
    const x = Math.max(12, Math.min(r?.left ?? 24, window.innerWidth - 300));
    const y = Math.max(12, Math.min((r?.bottom ?? window.innerHeight / 2) + 6, window.innerHeight - 220));
    setPos({ x, y });
  }, [key]);
  return pos;
}

export function ReadAloudHost({ sessionId, visible }: { sessionId: string; visible: boolean }) {
  const store = readAloud();
  const s = useReadAloud(store);
  // WHY: every chat stays mounted with its own host, but there is one reading, one voice and one card for the whole window. A reading belongs to the chat it
  // was started in: when that chat is hidden or closed, the reading (and its first-time or failure card) goes with it, so a voice never talks about
  // something that is not on screen, and a hidden chat never draws a card over the one you are looking at.
  React.useEffect(() => {
    if (!visible) store.onChatHidden(sessionId);
    return () => store.onChatHidden(sessionId);
  }, [visible, sessionId, store]);
  const mine = visible && s.sessionId === sessionId;
  const showing = mine && (s.phase === 'offer' || s.phase === 'downloading' || s.phase === 'failed');
  const pos = useCardPosition(showing ? s.key : null);
  // Escape closes the card like Not now / Close do (every dialog answers Escape).
  useEscClose(showing, () => { if (s.phase === 'failed') store.dismissFailure(); else store.dismissOffer(); });
  const card = !showing || !pos ? null : createPortal(
    <OverlayPanel layer={4} role="dialog" aria-label="Read aloud" className="fixed p-3 text-left w-72 max-w-[calc(100vw-1.5rem)]" style={{ left: pos.x, top: pos.y }}>
      {s.phase === 'offer' && !s.downloadFailed && (
        <>
          <p className="text-xs font-semibold text-fg mb-1.5">Read messages aloud</p>
          <p className="text-2xs text-fg-2 leading-snug">Right-click a message and it is read out loud. The voice runs on this computer, so your messages never leave it.</p>
          {/* WHY the size now: the voice changed to Kokoro (2026-12-13) and is about 104 MB, over the old unstated "under 100 MB"; the number is pinned to the real archive (tests/tts-assets.test.ts). */}
          <p className="text-2xs text-fg-muted mt-2">One-time download, about {s.offer?.sizeMb ?? READ_ALOUD_VOICE_DOWNLOAD_MB} MB.</p>
          <div className="flex justify-end gap-2 mt-3">
            <Button variant="secondary" size="sm" onClick={() => store.dismissOffer()}>Not now</Button>
            <Button variant="primary" size="sm" onClick={() => { void store.download(); }}>Download</Button>
          </div>
        </>
      )}
      {s.phase === 'offer' && s.downloadFailed && (
        <ErrorState message="The voice download didn't finish." onRetry={() => { void store.download(); }} moreActions={[{ label: 'Not now', onClick: () => store.dismissOffer() }]} details={s.error ?? undefined} />
      )}
      {s.phase === 'downloading' && (
        <>
          <p className="text-xs font-semibold text-fg mb-1.5">Getting the voice ready</p>
          <ProgressBar percent={s.percent} showLabel aria-label="Voice download" />
          <p className="text-2xs text-fg-muted mt-2">Once only. It starts reading when it is done.</p>
        </>
      )}
      {s.phase === 'failed' && (
        <ErrorState message={s.error ?? 'Reading aloud stopped.'} onRetry={() => { void store.retry(); }} moreActions={[{ label: 'Close', onClick: () => store.dismissFailure() }]} />
      )}
    </OverlayPanel>,
    document.body,
  );
  return <>{card}{visible && <ReadAloudDemo sessionId={sessionId} />}</>;
}
