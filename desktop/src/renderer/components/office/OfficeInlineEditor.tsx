// OfficeInlineEditor — Edit mode for Office files in the session drawer and Project View: the
// editor with its own toolbar and rails hidden, under one row of our buttons, each forwarded to
// the editor.
import React, { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Tooltip } from '../ui';
import type { ArtifactViewProps } from '../artifact-views/types';
import { officeFileFor } from './office-files';
import { EditorFrame } from './EditorFrame';
import type { EditorFrameHandle, OfficeCommand, OfficeCommandState, OfficeFormat } from './EditorFrame';
import { PhoneEditSlots } from './phone-edit-slots';
import { PhoneFormatBar } from './PhoneFormatBar';
import { CommandGlyph } from './office-icons';
import { flushOffice, holdInline, markCopied, noteInlineCopy, officeDocFor, openDoc, registerFlush, registerInlineReveal, useSaveState } from './office-store';
import { OfficeSaveFailed } from './OfficeSaveFailed';
import { OfficeRecoverOffer } from './OfficeRecoverOffer';
import { OfficeNote } from './OfficeNote';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { OFFICE_PAGE_ID } from '../../../shared/pages-types';

const GROUPS: { cmd: OfficeCommand; label: string }[][] = [
  [{ cmd: 'undo', label: 'Undo' }, { cmd: 'redo', label: 'Redo' }],
  [{ cmd: 'bold', label: 'Bold' }, { cmd: 'italic', label: 'Italic' }, { cmd: 'underline', label: 'Underline' }],
  [{ cmd: 'markers', label: 'Bulleted list' }, { cmd: 'numbering', label: 'Numbered list' }],
  [{ cmd: 'align-left', label: 'Align left' }, { cmd: 'align-center', label: 'Center' }, { cmd: 'align-right', label: 'Align right' }],
];

export function OfficeInlineEditor({ absolutePath, artifactId, onCancelEdit }: ArtifactViewProps) {
  const frame = useRef<EditorFrameHandle>(null);
  const [state, setState] = useState<OfficeCommandState>({});
  const [format, setFormat] = useState<OfficeFormat | null>(null);
  const slots = useContext(PhoneEditSlots);
  // After "Save a copy…" this slot edits the copy; until then it is the panel's own file.
  const [copyPath, setCopyPath] = useState<string | null>(null);
  useEffect(() => setCopyPath(null), [absolutePath]);
  const editPath = copyPath ?? absolutePath;
  const file = officeFileFor(editPath);
  const dispatch = useArtifactDispatch();
  // One editor per file: Edit on a file with an Office tab brings that tab forward instead.
  const [inOffice] = useState(() => officeDocFor(file.path) !== null);
  const cancelRef = useRef(onCancelEdit);
  cancelRef.current = onCancelEdit;
  useEffect(() => {
    if (inOffice) {
      openDoc(file);
      dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID });
      cancelRef.current?.();
      return;
    }
    // While this in-place editor is up, opening the file in Office from anywhere ends it first.
    return holdInline(file.path, () => cancelRef.current?.());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- file is derived from editPath
  }, [editPath, inOffice]);
  // The panel flushes ITS file; once this slot edits a copy, the flush must reach that editor.
  useEffect(() => {
    if (!copyPath) return undefined;
    noteInlineCopy(absolutePath, copyPath);
    const stop = registerFlush(absolutePath, () => flushOffice(copyPath));
    return () => { stop(); noteInlineCopy(absolutePath, null); };
  }, [absolutePath, copyPath]);
    // "Open Office" from the failed-close toast: leave any covering page and focus this editor.
  // bring this editor into view with the keyboard on it.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => registerInlineReveal(editPath, () => {
    dispatch({ type: 'PAGE_VIEW_CLOSED' });
    rootRef.current?.scrollIntoView({ block: 'nearest' });
    rootRef.current?.querySelector('iframe')?.focus();
  }), [editPath, dispatch]);
  const saveState = useSaveState(file.path);
  if (inOffice) return null;

  // Lists exist only in documents and slides, and slides align through a menu.
  const groups = GROUPS.filter((g) => {
    if (g[0].cmd === 'markers') return file.kind !== 'spreadsheet';
    if (g[0].cmd === 'align-left') return file.kind !== 'presentation';
    return true;
  });


  return (
    <div ref={rootRef} className="h-full flex flex-col">
      {/* Fill and line sit on this outer box: the scroll fade is a mask and would fade them too. */}
      {slots?.head && createPortal(
        <span className="flex" onMouseDown={(e) => e.preventDefault()}>
          {GROUPS[0].map(({ cmd, label }) => (
            <Button key={cmd} variant="ghost" size="icon" aria-label={label} disabled={!state[cmd]?.enabled} onClick={() => frame.current?.command(cmd)}><CommandGlyph cmd={cmd} /></Button>
          ))}
        </span>, slots.head)}
      {slots?.bar && createPortal(
        <PhoneFormatBar state={state} format={format} groups={groups.slice(1)}
          command={(c) => frame.current?.command(c)} send={(op, v) => frame.current?.format(op, v)} focusEditor={() => frame.current?.focus()} />, slots.bar)}
      {!slots && <div className="h-10 shrink-0 flex border-b border-edge-dim bg-panel">
      <div role="toolbar" aria-label="Formatting" className="scroll-mask scroll-mask--chips flex-1 min-w-0 flex items-center gap-1 px-2 select-none overflow-x-auto">
        {groups.map((g, i) => (
          <React.Fragment key={g[0].cmd}>
            {i > 0 && <span aria-hidden="true" className="w-px h-4 mx-1 bg-edge-dim shrink-0" />}
            {g.map(({ cmd, label }) => {
              const s = state[cmd];
              return (
                <Tooltip key={cmd} text={label} placement="bottom">
                  <Button
                    variant="toggle"
                    size="icon"
                    aria-label={label}
                    aria-pressed={cmd === 'undo' || cmd === 'redo' ? undefined : !!s?.on}
                    disabled={s ? !s.enabled : false}
                    onClick={() => frame.current?.command(cmd)}
                  >
                    <CommandGlyph cmd={cmd} />
                  </Button>
                </Tooltip>
              );
            })}
          </React.Fragment>
        ))}
      </div>
      </div>}
      {/* A failed save shows its reason and actions here: Done and close wait on it rather than
          drop the changes. */}
      {/* Save As / Export: where the separate file went, or why it could not. */}
      {/* Edits kept for a file that changed since: the person chooses. */}
      <OfficeRecoverOffer path={file.path} frame={frame} className="shrink-0 px-3 py-1.5 border-b border-edge-dim" />
      {saveState.noteFailed && saveState.phase !== 'failed' && (
        <div className="shrink-0 p-2 border-b border-edge-dim"><OfficeNote path={file.path} state={saveState} /></div>
      )}
      {saveState.phase !== 'failed' && saveState.note && !saveState.noteFailed && (
        <div className="shrink-0 px-3 py-1.5 text-2xs text-fg-muted border-b border-edge-dim" role="status">
          {saveState.note}
        </div>
      )}
      {saveState.phase === 'saved' && saveState.copiedTo && !saveState.note && (
        <div className="shrink-0 px-3 py-1.5 text-2xs text-fg-muted border-b border-edge-dim" role="status">
          Saved a copy to {saveState.copiedTo} — now editing the copy.
        </div>
      )}
      {saveState.phase === 'failed' && (
        <div className="shrink-0 p-2 border-b border-edge-dim">
          <OfficeSaveFailed key={file.path} path={file.path} message={saveState.message ?? "Office couldn't save this file."} frame={frame} retry={!saveState.keptAfterRestore} onCloseWithoutSaving={() => cancelRef.current?.()} />
        </div>
      )}
      <div className="relative flex-1 min-h-0">
        {/* Each document asks main for its own origin and shows its own loading state. */}
        <EditorFrame
          key={file.path}
          ref={frame}
          file={file}
          slim
          onCommandState={setState}
          onFormat={setFormat}
          phone={!!slots}
          screen={artifactId ? `chat/files/edit/${artifactId}` : undefined}
          onSwitchTo={(p, folder) => { setCopyPath(p); markCopied(p, folder); }}
          onGiveWay={(toOffice) => {
            if (toOffice) dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID });
            cancelRef.current?.();
          }}
        />
      </div>
    </div>
  );
}
