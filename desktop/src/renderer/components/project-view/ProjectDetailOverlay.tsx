// The shared centered detail shell for Project View: header (title, `tools`, close), optional
// `meta` strip, scrolling body. Used by the file viewer, conversation preview and context editor,
// so it holds no content-specific logic.
import React from 'react';
import { createPortal } from 'react-dom';
import './ProjectDetailOverlay.css';
import { Scrim, OverlayPanel } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { useScrollFade } from '../../hooks/useScrollFade';
import { CloseButton } from '../ui';

interface ProjectDetailOverlayProps {
  title: React.ReactNode;
  onClose: () => void;
  // Header buttons left of the close button.
  tools?: React.ReactNode;
  // Meta strip below the header, only when provided.
  meta?: React.ReactNode;
  children: React.ReactNode;
}

export function ProjectDetailOverlay({ title, onClose, tools, meta, children }: ProjectDetailOverlayProps) {
  // Mounted only while dismissible, so always on.
  useEscClose(true, onClose);
  // The body's content mask disappears at either end of the scroll.
  const scrollRef = useScrollFade<HTMLDivElement>();

  // Portalled: Projects' scrolling body is masked, which traps a popup inside it under the phone's "Projects" head.
  return createPortal(
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel
        layer={2}
        className="fixed inset-2 sm:inset-8 md:inset-16 flex flex-col"
        role="dialog"
        aria-modal
      >
                    {/* Header: title (left) + tools + close (right). */}
        {/* Wraps below 640px: the tools otherwise collapsed the title and pushed ✕ off-panel.
            CloseButton sits outside the wrapping group so it stays on the first line. */}
        <header className="project-detail-header flex flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4 sm:py-3 shrink-0">
          {/* The shared popup-title style. */}
          <span className="text-base font-semibold text-fg truncate min-w-0 flex-1">{title}</span>
          {/* order: ✕ stays on the title line when narrow; sm+ reads title · tools · close. */}
          <CloseButton className="order-1 sm:order-3 ml-1 shrink-0" onClick={onClose} title="Close" />
          {/* On a phone the tools take their own line, so ✕ is always at the far right. */}
          <div className="order-2 flex flex-wrap items-center justify-end gap-1.5 max-sm:basis-full max-sm:empty:hidden">
            {tools}
          </div>
        </header>

        {/* Only when supplied. */}
        {meta != null && (
          <div className="flex items-center gap-2 px-4 py-1.5 text-xs text-fg-muted border-b border-edge-dim bg-well shrink-0">
            {meta}
          </div>
        )}

        {/* Scrollable body. */}
        <div ref={scrollRef} className="project-detail-scroll scroll-mask flex-1 overflow-auto min-h-0">{children}</div>
      </OverlayPanel>
    </>,
    document.body,
  );
}
