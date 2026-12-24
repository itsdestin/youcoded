// Mounted once in the chat: the first-time card, download progress, a failure notice, and "stop when the
// chat changes". The card reuses the voice-typing download card's frame and words (VoiceButton.tsx).
import React from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel } from '../overlays/Overlay';
import { Button } from '../ui';
import { ProgressBar } from '../ui/ProgressBar';
import { ErrorState } from '../ui/states';
import { readAloud } from './instance';
import { useReadAloud } from './store';
import { ReadAloudDemo } from './ReadAloudChip';
import { BASIC_LANG_NAMES, BASIC_VOICE_DOWNLOAD_MB, basicLangOf, BASIC_VOICES_BY_LANG, type TtsHelp } from '../../../shared/tts-types';
import { useEscClose } from '../../hooks/use-esc-close';
import { useDialogFocus } from '../ui/use-dialog-focus';
import { isTypingTarget } from '../../utils/is-typing-target';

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

/** "Bella" from a voice id, for a button. */
const voiceName = (id: string) => (BASIC_VOICES_BY_LANG[basicLangOf(id)].find((v) => v.id === id)?.label ?? '').split(' ')[0];

function helpActions(help: TtsHelp | null, close: () => void) {
  if (!help) return [];
  if (help === 'providers') return [{ label: 'Open Cloud providers', onClick: () => { close(); window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); } }];
  return [{ label: 'Open billing page', onClick: () => { void (window as any).claude.shell.openExternal(help.billingUrl); } }];
}

export function ReadAloudHost({ sessionId, visible }: { sessionId: string; visible: boolean }) {
  const store = readAloud();
  const s = useReadAloud(store);
  // Every chat stays mounted with its own host, but there is one reading and one card per window. When the chat
  // that started it is hidden or closed, the reading and its card go with it.
  React.useEffect(() => {
    if (!visible) store.onChatHidden(sessionId);
    return () => store.onChatHidden(sessionId);
  }, [visible, sessionId, store]);
  const mine = visible && s.sessionId === sessionId;
  const showing = mine && (s.phase === 'offer' || s.phase === 'downloading' || s.phase === 'failed');
  const pos = useCardPosition(showing ? s.key : null);
  // Escape closes the card like Not now / Close do (every dialog answers Escape).
  const isTop = useEscClose(showing, () => { if (s.phase === 'failed') store.dismissFailure(); else store.dismissOffer(); }, { floating: true });
  // Escape stops the voice. It covers nothing, so chat shortcuts and Enter carry on as before.
  useEscClose(mine && s.phase === 'reading', () => { void store.stop(); }, { notPopup: true });
  // A keyboard or screen-reader user lands in the card, which announces it. Never for a mouse (letters typed
  // next belong to the message box), nor out from under someone typing: a voice can fail long after it was asked.
  const up = showing && !!pos;
  const wasUp = React.useRef(false);
  const typing = React.useRef(false);
  if (up !== wasUp.current) {
    wasUp.current = up;
    typing.current = up && isTypingTarget(document.activeElement);
  }
  const focusRef = useDialogFocus(up && !typing.current, isTop, undefined, true);
  const card = !showing || !pos ? null : createPortal(
    <OverlayPanel ref={focusRef} tabIndex={-1} data-floating-card="" layer={4} role="dialog" aria-label="Read aloud" className="fixed p-3 text-left w-72 focus:outline-none" style={{ left: pos.x, top: pos.y, maxWidth: 'calc(100vw - 1.5rem)' /* WHY style: the design lint ratchet counts arbitrary class values */ }}>
      {s.phase === 'offer' && !s.downloadFailed && (
        <>
          {/* Its own words when another language asked: the person already has a voice, so say why a second. */}
          <p className="text-xs font-semibold text-fg mb-1.5">{s.offer?.instead ? `Get the ${BASIC_LANG_NAMES[s.offer.lang]} voice?` : 'Read messages aloud'}</p>
          <p className="text-2xs text-fg-2 leading-snug">{s.offer?.instead ? `This message looks like ${BASIC_LANG_NAMES[s.offer.lang]}. The voice runs on this computer, so your messages never leave it.` : 'Right-click a message and it is read out loud. The voice runs on this computer, so your messages never leave it.'}</p>
          {/* The size is pinned to the real archive (tests/tts-assets.test.ts). */}
          <p className="text-2xs text-fg-muted mt-2">One-time download, about {s.offer?.sizeMb ?? BASIC_VOICE_DOWNLOAD_MB} MB.</p>
          <div className="flex justify-end gap-2 mt-3">
            <Button variant="secondary" size="sm" onClick={() => store.dismissOffer()}>Not now</Button>
            {s.offer?.instead && <Button variant="secondary" size="sm" onClick={() => { void store.readWithOwnVoice(); }}>Use {voiceName(s.offer.instead)}</Button>}
            <Button variant="primary" size="sm" onClick={() => { void store.download(); }}>Download</Button>
          </div>
        </>
      )}
      {s.phase === 'offer' && s.downloadFailed && (
        <ErrorState message="The voice download didn't finish." onRetry={() => { void store.download(); }} moreActions={[{ label: 'Not now', onClick: () => store.dismissOffer() }, ...(s.offer?.instead ? [{ label: `Use ${voiceName(s.offer.instead)}`, onClick: () => { void store.readWithOwnVoice(); } }] : [])]} details={s.error ?? undefined} />
      )}
      {s.phase === 'downloading' && (
        <>
          <p className="text-xs font-semibold text-fg mb-1.5">Getting the voice ready</p>
          <ProgressBar percent={s.percent} showLabel aria-label="Voice download" />
          <p className="text-2xs text-fg-muted mt-2">Once only. It starts reading when it is done.</p>
          <div className="flex justify-end mt-3">
            <Button variant="secondary" size="sm" onClick={() => store.cancelDownload()}>Cancel</Button>
          </div>
        </>
      )}
      {s.phase === 'failed' && (
        <ErrorState message={s.error ?? 'Reading aloud stopped.'} onRetry={() => { void store.retry(); }} moreActions={[...helpActions(s.help, store.dismissFailure), { label: 'Close', onClick: () => store.dismissFailure() }]} />
      )}
    </OverlayPanel>,
    document.body,
  );
  return <>{card}{visible && <ReadAloudDemo sessionId={sessionId} />}</>;
}
