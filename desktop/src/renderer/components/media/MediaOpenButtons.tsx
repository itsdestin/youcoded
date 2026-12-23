// Open and View in folder for a made file (picture or video), with a short note when the computer could not do it.
// Shared by both file boxes; a failed click must say so, or it looks broken.
import { useState, type ReactNode } from 'react';
import { PanelIconButton } from '../panel-icon-button';
import { canOpenMedia, canRevealMedia, openMedia, revealMedia } from './media-actions';

/** The two buttons (computer only) and the note to draw under the box. */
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
