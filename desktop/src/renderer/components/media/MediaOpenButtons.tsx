// Open and View in folder for a made file (picture or video), with a short note when the computer could not do it.
// WHY a shared piece: both file boxes had the same two buttons that failed silently (a click that does nothing looks broken).
import { useState, type ReactNode } from 'react';
import { PanelIconButton } from '../panel-icon-button';
import { canOpenMedia, canRevealMedia, openMedia, revealMedia } from './media-actions';

/** The two buttons (computer only, as before) and the note to draw under the box. MOCKUP wording: "Couldn’t open it." / "Couldn’t show the folder." */
export function useOpenButtons(sessionId: string, mediaId: string): { buttons: ReactNode; note: ReactNode } {
  const [note, setNote] = useState<string | null>(null);
  const buttons = (
    <>
      {canOpenMedia() && <PanelIconButton name="external" title="Open" onClick={() => { setNote(null); void openMedia(sessionId, mediaId).then((ok) => { if (!ok) setNote('Couldn’t open it.'); }); }} />}
      {canRevealMedia() && <PanelIconButton name="folder" title="View in folder" onClick={() => { setNote(null); void revealMedia(sessionId, mediaId).then((ok) => { if (!ok) setNote('Couldn’t show the folder.'); }); }} />}
    </>
  );
  return { buttons, note: note ? <p role="status" className="mt-1 text-2xs text-fg-muted">{note}</p> : null };
}
