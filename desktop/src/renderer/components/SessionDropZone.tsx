// The chat area as a drop target for a session pill ('html-drag', Linux/Wayland). Dropping on the
// source window opens a new window, on another moves it there. Visible only during a session
// drag. The label comes from module state (the payload is unreadable until drop).
import { useCallback, useEffect, useState } from 'react';
import type { SessionInfo } from '../../shared/types';
import { chooseTearOffModel, dragCarriesSession, readSessionDrag, localSessionDrag } from '../session-drag-model';

export function SessionDropZone({ sessions }: { sessions: SessionInfo[] }) {
  const enabled = chooseTearOffModel(window.claude?.platformFacts) === 'html-drag';
  // Mount the zone on a document dragenter: it can't receive events before it exists.
  const [armed, setArmed] = useState(false);
  // Over the zone itself.
  const [hot, setHot] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const onEnter = (e: DragEvent) => { if (dragCarriesSession(e.dataTransfer)) setArmed(true); };
    // Leaving the window or any drag end, including one the window never saw end.
    const onLeave = (e: DragEvent) => { if (!e.relatedTarget) { setArmed(false); setHot(false); } };
    const disarm = () => { setArmed(false); setHot(false); };
    document.addEventListener('dragenter', onEnter);
    document.addEventListener('dragleave', onLeave);
    document.addEventListener('drop', disarm);
    document.addEventListener('dragend', disarm);
    return () => {
      document.removeEventListener('dragenter', onEnter);
      document.removeEventListener('dragleave', onLeave);
      document.removeEventListener('drop', disarm);
      document.removeEventListener('dragend', disarm);
    };
  }, [enabled]);

  const mine = localSessionDrag();
  // A window's only session can't be torn off: no zone.
  const inert = !!mine && mine.lone;

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!dragCarriesSession(e.dataTransfer) || inert) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setHot(true);
  }, [inert]);
  const onDragLeave = useCallback(() => setHot(false), []);
  const onDrop = useCallback((e: React.DragEvent) => {
    const sessionId = readSessionDrag(e.dataTransfer);
    if (!sessionId || inert) return;
    e.preventDefault();
    e.stopPropagation();
    setHot(false);
    setArmed(false);
    const det = window.claude?.detach;
    if (sessions.some((s) => s.id === sessionId)) {
      // New window (Wayland gives no coordinates).
      det?.openDetached?.({ sessionId });
    } else {
      // Main resolves the source itself, so this can't move a session never offered.
      det?.dragAdopt?.({ sessionId });
    }
  }, [sessions, inert]);

  if (!enabled || !armed || inert) return null;
  const label = mine ? 'Open in a new window' : 'Move here';
  return (
    <div
      data-session-drop-zone
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      // Under the header, so the strip keeps its own drops.
      className="absolute inset-x-0 top-10 bottom-0 z-40"
    >
      {hot && (
        <div className="absolute inset-3 rounded-2xl outline-dashed outline-2 -outline-offset-2 outline-accent/70 bg-accent/10 flex items-center justify-center pointer-events-none">
          <span className="px-3 py-1.5 rounded-full bg-panel text-fg-2 text-sm font-medium shadow">{label}</span>
        </div>
      )}
    </div>
  );
}
