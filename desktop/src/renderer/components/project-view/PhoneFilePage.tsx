// A file opened in Projects on a phone: one step deeper in the same place, so it wears the place's
// head (‹ before the name), its framed pane and, while reading, its tab bar.
import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import WallpaperBackdrop from '../WallpaperBackdrop';
import { PhonePlaceFoot, PhonePlaceTop } from '../header/phone-place-nav';
import { useEscClose } from '../../hooks/use-esc-close';
import { PhoneEditSlots } from '../office/phone-edit-slots';

interface PhoneFilePageProps {
  title: string;
  editing: boolean;
  onBack: () => void;
  /** ✕, back to the chat. Not offered while editing. */
  onClose: () => void;
  tools: React.ReactNode;
  floating: React.ReactNode;
  children: React.ReactNode;
}

export function PhoneFilePage({ title, editing, onBack, onClose, tools, floating, children }: PhoneFilePageProps) {
  useEscClose(true, onBack);
  const [head, setHead] = useState<HTMLElement | null>(null);
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ head, bar }), [head, bar]);
  return createPortal(
    <div
      role="dialog"
      aria-modal
      aria-label={title}
      className="screen-view phone-page fixed inset-0 bg-panel z-40 flex flex-col"
      style={editing ? { paddingBottom: 'var(--kb-offset, 0px)' } : undefined}
      // The swipe that leaves a place listens on document; it must not carry an open edit away.
      onPointerDown={editing ? (e) => e.stopPropagation() : undefined}
    >
      <WallpaperBackdrop />
      <PhonePlaceTop title={title} onBack={onBack} onClose={onClose} hideClose={editing}
        extra={<><div ref={setHead} className="flex items-center empty:hidden" />{tools}</>} />
      <div className="screen-body flex-1 min-h-0 flex" style={{ paddingTop: 'var(--frame-edge, 10px)', paddingBottom: editing ? 6 : undefined }}>
        <main className="screen-pane screen-pane--frame relative flex-1 min-w-0 min-h-0 overflow-hidden rounded-lg bg-canvas artifact-content-pane">
          <PhoneEditSlots.Provider value={slots}>{children}</PhoneEditSlots.Provider>
          {floating}
        </main>
      </div>
      <div ref={setBar} className="shrink-0 empty:hidden" />
      {!editing && <PhonePlaceFoot current="projects" />}
    </div>,
    document.body,
  );
}
