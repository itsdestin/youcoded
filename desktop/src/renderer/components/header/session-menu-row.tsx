// One session's row in the All sessions menu, shared by "this window" and "other windows"
// so the two read as one list. Each caller keeps its own wrapper, drag and click.

import React from 'react';
import { Tooltip } from '../ui';
import { ProviderIcon } from '../ProviderIcon';
import type { SessionStatusColor } from '../StatusDot';
import type { TagRecord } from '../../../shared/tags';
import { sessionRuntimeLabel } from './session-runtime-label';
import { FolderMark, PinMark, SessionTagMarks, StatusPill, type SessionEntry } from './session-marks';

// WHY: the close "x" takes no room until its row is hovered, then widens in and the row slides over (Destin, 2026-10-30: a reserved empty gap read as a ragged edge); touch screens can't hover, so there it always shows, like ProjectSwitcher's remove button.
const CLOSE_X_CLASS = 'shrink-0 h-5 w-0 opacity-0 overflow-hidden flex items-center justify-center rounded-sm text-fg-faint hover:text-red-400 hover:bg-inset transition-[width,opacity] duration-150 motion-reduce:transition-none group-hover/row:w-5 group-hover/row:opacity-100 group-focus-within/row:w-5 group-focus-within/row:opacity-100 pointer-coarse:w-5 pointer-coarse:opacity-100';
export function RowCloseButton({ onClick, onPointerDown }: {
  onClick: (e: React.MouseEvent) => void;
  onPointerDown?: (e: React.PointerEvent) => void;
}) {
  return (
    <Tooltip text="Close session">
      <button onClick={onClick} onPointerDown={onPointerDown} className={CLOSE_X_CLASS}>
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </Tooltip>
  );
}

/** Two lines: name, Danger, pin and status; then folder, model and tags. */
export function SessionRowBody({ session: s, color, isActive, name, tagsById, folderClassName = '', runtimeMaxWidth, trailing }: {
  session: SessionEntry;
  color: SessionStatusColor;
  isActive: boolean;
  /** The name's own slot: it must flex (the list in this window adds the rename pencil). */
  name: React.ReactNode;
  tagsById: Map<string, TagRecord>;
  folderClassName?: string;
  /** Caps the model so a long local model name never pushes the folder out. */
  runtimeMaxWidth: 'max-w-[55%]' | 'max-w-[35%]';
  trailing?: React.ReactNode;
}) {
  const rt = sessionRuntimeLabel(s);
  return (
    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
      <span className="flex items-center gap-2 min-w-0">
        {name}
        {s.permissionMode === 'bypass' && ( // WHY a normal-case pill, not ALL-CAPS text: guide, status labels are pills.
          <span className="shrink-0 inline-flex items-center px-1.5 py-px rounded-full border text-4xs leading-none font-medium text-fg-2 bg-red-400/15 border-red-400/30">
            Danger
          </span>
        )}
        <PinMark sessionId={s.id} />
        {/* The worded status stays on phones too: the owner rejected a bare dot. */}
        <StatusPill color={color} isActive={isActive} lastMessageAt={s.lastMessageAt} note={s.note} />
      </span>
      <span className="flex items-center gap-2 min-w-0">
        <span className={`flex-1 min-w-0 flex items-center gap-1 text-3xs text-fg-muted ${folderClassName}`}>
          <FolderMark className="w-3 h-3 shrink-0 text-fg-faint" />
          <span className="truncate">{s.cwd.replace(/\\/g, '/').split('/').pop()}</span>
        </span>
        <Tooltip text={rt.text}>
          <span className={`shrink-0 min-w-0 ${runtimeMaxWidth} flex items-center gap-1 text-3xs text-fg-muted`}>
            {rt.icon && (
              <span className="shrink-0 flex items-center" style={{ color: rt.color }}>
                <ProviderIcon icon={rt.icon} size={10} />
              </span>
            )}
            {/* The model alone at every width; the brand mark names the assistant, the hover text says the rest. */}
            <span className="truncate">{rt.text.split(' · ').pop()}</span>
          </span>
        </Tooltip>
        <SessionTagMarks sessionId={s.id} byId={tagsById} />
        {trailing}
      </span>
    </span>
  );
}
