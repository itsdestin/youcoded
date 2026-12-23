// The Office start screen's file rows and their actions (right-click menu, rename). Menu wording
// matches the chat file menu (context-menu/build-menu.ts).
import React, { memo, useEffect, useRef, useState } from 'react';
import type { OfficeFile } from '../../../shared/office-types';
import { getCapabilities } from '../../platform';
import { ContextMenu } from '../context-menu/ContextMenu';
import type { MenuEntry } from '../context-menu/build-menu';
import { MenuIcon } from '../context-menu/menu-icons';
import { genRefId } from '../context-menu/compose-ref';
import { Button, Dialog, ErrorState, OneJobCard, OneJobLabel, TextInput, Tooltip } from '../ui';
import { OfficeKindGlyph } from './office-icons';
import { copyText } from '../context-menu/clipboard';
import { announceFailed } from '../../utils/announce';

/** What a row's actions do. One object for every row (OfficeHome keeps it stable), so a memoised
 *  row is not redrawn by its parent's re-render (renderer-lists: stable props). */
export interface OfficeRowActions {
  open(f: OfficeFile): void;
  /** Resolves to null when renamed, or the reason it could not be (shown under the name). */
  rename(f: OfficeFile, newName: string): Promise<string | null>;
  duplicate(f: OfficeFile): void;
  /** "Ask about this". Absent when there is no conversation with a message box to ask in. */
  ask?(f: OfficeFile): void;
  /** Only on Recent rows. */
  forget?(f: OfficeFile): void;
}

/** "Ask about this": the file goes into the chat box as a pill, as a quote does. */
export function askAbout(f: OfficeFile): void {
  window.dispatchEvent(new CustomEvent('youcoded:compose-insert', {
    detail: { ref: { id: genRefId(), kind: 'doc', path: f.path, fileName: f.name, label: f.name } },
  }));
}

// Typed loosely, as build-menu.ts does: the window's shell bridge carries showItemInFolder, the
// shared type does not list it.
function viewInFolder(f: OfficeFile): void {
  void (window.claude?.shell as { showItemInFolder?: (p: string) => Promise<void> } | undefined)?.showItemInFolder?.(f.path);
}

function copyPath(f: OfficeFile): void {
  void copyText(f.path).then((ok) => { if (!ok) announceFailed('copy'); });
}

const stem = (name: string) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; };
const ext = (name: string) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i) : ''; };

/** The right-click menu, also behind the row's "More" button (the touch path: no right-click there). */
function menuFor(f: OfficeFile, actions: OfficeRowActions, startRename: () => void): MenuEntry[] {
  const inOs = getCapabilities().openInOs;
  return [
    { type: 'item', id: 'open', label: 'Open', icon: 'open', primary: true, run: () => actions.open(f) },
    ...(actions.ask ? [{ type: 'item' as const, id: 'ask', label: 'Ask about this', icon: 'ask' as const, run: () => actions.ask!(f) }] : []),
    { type: 'sep' },
    { type: 'item', id: 'rename', label: 'Rename', icon: 'rename', run: startRename },
    { type: 'item', id: 'copy', label: 'Make a copy', icon: 'copy', run: () => actions.duplicate(f) },
        // Only where there is a file manager: on a phone or remote browser the call does nothing.
    ...(inOs ? [{ type: 'item' as const, id: 'reveal', label: 'View in folder', icon: 'folder' as const, run: () => viewInFolder(f) }] : []),
    { type: 'item', id: 'copy-path', label: 'Copy as path', icon: 'path', run: () => copyPath(f) },
    ...(actions.forget ? [{ type: 'sep' as const }, { type: 'item' as const, id: 'forget', label: 'Remove from Recent', icon: 'remove' as const, run: () => actions.forget!(f) }] : []),
  ];
}

// A fill step on hover, not only a colour nudge (design guide §2.4).
const ROW_BUTTON =
  'shrink-0 w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-well active:bg-edge ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent coarse-hit cursor-pointer';

// The time and the row buttons share one right-hand slot, cross-fading so the row never reflows.
// Only opacity and transform move; on touch (no hover) the buttons stay.
const SLOT_FADE = 'transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none';
const TIME_CLASS =
  `absolute inset-y-0 right-0 flex items-center whitespace-nowrap text-2xs text-fg-muted ${SLOT_FADE} ` +
  'group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0';
const BUTTONS_CLASS =
  `absolute inset-y-0 right-0 flex items-center gap-0.5 ${SLOT_FADE} ` +
  'opacity-0 translate-x-1 pointer-events-none ' +
  'group-hover:opacity-100 group-hover:translate-x-0 group-hover:pointer-events-auto ' +
  'group-focus-within:opacity-100 group-focus-within:translate-x-0 group-focus-within:pointer-events-auto ' +
  'pointer-coarse:opacity-100 pointer-coarse:translate-x-0 pointer-coarse:pointer-events-auto motion-reduce:translate-x-0';

/** The session switcher's rename pencil, drawn the same (SessionStrip.tsx). */
function PencilGlyph() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function MoreGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

function RowButton({ label, onClick, children, ...rest }: { label: string; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void; children: React.ReactNode } & React.AriaAttributes) {
  return (
    <Tooltip text={label}>
      <button type="button" aria-label={label} className={ROW_BUTTON} onClick={(e) => { e.stopPropagation(); onClick(e); }} {...rest}>
        {children}
      </button>
    </Tooltip>
  );
}

export const OfficeFileRow = memo(function OfficeFileRow({ f, verb, when, actions, startRenaming = false, startMenu = false, pointed = false }: {
  f: OfficeFile; verb: string; when: string; actions: OfficeRowActions;
  /** Photo-only: the rename popup opens over this row (shoot's `office/rename`). */
  startRenaming?: boolean;
  /** Photo-only: the row opens with its menu showing (shoot's `office/home#menu`). */
  startMenu?: boolean;
  /** Photo-only: the row drawn as it is under the pointer (shoot's `office/home#hover`) — a still
   *  picture cannot hover. The same look hover gives, nothing more. */
  pointed?: boolean;
}) {
  const [renaming, setRenaming] = useState(startRenaming);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const inOs = getCapabilities().openInOs;
  const openMenuAt = (x: number, y: number) => setMenu({ x, y });
  useEffect(() => {
    if (!startMenu || !rowRef.current) return;
    const r = rowRef.current.getBoundingClientRect();
    setMenu({ x: r.right - 200, y: r.bottom - 6 });
  }, [startMenu]);

  return (
    <>
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        aria-label={f.name}
        onClick={() => actions.open(f)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); actions.open(f); }
          // The keyboard way to the menu (and the rename shortcut every file manager has).
          if (e.key === 'F2') { e.preventDefault(); setRenaming(true); }
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            openMenuAt(r.left + 40, r.bottom - 4);
          }
        }}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openMenuAt(e.clientX, e.clientY); }}
        className={`group flex items-center gap-3 h-11 px-2 rounded-md cursor-pointer text-left hover:bg-inset active:bg-edge focus:outline-none focus-visible:ring-2 focus-visible:ring-accent select-none ${pointed ? 'bg-inset' : ''}`}
      >
        <OfficeKindGlyph kind={f.kind} className="w-4 h-4 shrink-0 text-fg-2" />
        <div className="min-w-0 flex-1">
          {/* The same pencil, in the same place, as renaming a session in the switcher. */}
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-sm text-fg truncate">{f.name}</span>
            <button
              type="button"
              aria-label={`Rename ${f.name}`}
              aria-haspopup="dialog"
              className="shrink-0 text-fg-muted hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm coarse-hit cursor-pointer"
              onClick={(e) => { e.stopPropagation(); setRenaming(true); }}
            >
              <PencilGlyph />
            </button>
          </div>
          <div className="text-2xs text-fg-muted truncate">{f.folder}</div>
        </div>
        {/* One shared slot for the time and the buttons (see SLOT_FADE). */}
        <div className="relative shrink-0 w-32 h-7">
          {/* Says WHICH time it is: Recent shows opened, the project list shows changed. */}
          <span className={`${TIME_CLASS} ${pointed ? '!opacity-0' : ''}`}>{verb} {when}</span>
          <div className={`${BUTTONS_CLASS} ${pointed ? '!opacity-100 !translate-x-0' : ''}`}>
            {actions.ask && <RowButton label="Ask about this" onClick={() => actions.ask!(f)}><MenuIcon name="ask" /></RowButton>}
            {inOs && <RowButton label="View in folder" onClick={() => viewInFolder(f)}><MenuIcon name="folder" /></RowButton>}
            <RowButton label="More" aria-haspopup="menu" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openMenuAt(r.left, r.bottom + 4); }}><MoreGlyph /></RowButton>
          </div>
        </div>
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} anchor={rowRef.current ?? undefined}
          entries={menuFor(f, actions, () => setRenaming(true))} onClose={() => setMenu(null)} />
      )}
      {/* Outside the row: React bubbles a portal's clicks up the tree, which would open the file. */}
      {renaming && <RenameFileDialog f={f} actions={actions} onClose={() => { setRenaming(false); rowRef.current?.focus(); }} />}
    </>
  );
});

/** Rename popup, like renaming a session. Only the name before the ending is typed, so the file
 *  keeps opening in Office. */
function RenameFileDialog({ f, actions, onClose }: { f: OfficeFile; actions: OfficeRowActions; onClose: () => void }) {
  const [draft, setDraft] = useState(stem(f.name));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const ending = ext(f.name);
  const save = async () => {
    const next = draft.trim();
    if (!next || saving) return;
    if (next === stem(f.name)) { onClose(); return; }
    setSaving(true); setError(null);
    const why = await actions.rename(f, `${next}${ending}`);
    if (!alive.current) return;
    setSaving(false);
    // Stays open on a refusal, so a rename never silently does nothing.
    if (why) { setError(why); return; }
    onClose();
  };
  return (
    <Dialog open screen="office/rename" title="Rename file" size="panel" layer={3} onClose={() => { if (!saving) onClose(); }}>
      {error && <ErrorState message={error} onRetry={() => void save()} variant="inline" />}
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <OneJobCard actions={<>
          <Button type="submit" disabled={saving || !draft.trim()}>{saving ? 'Saving…' : 'Save'}</Button>
          <Button variant="secondary" type="button" disabled={saving} onClick={onClose}>Cancel</Button>
        </>}>
          <div>
            <OneJobLabel htmlFor="office-file-name">File name</OneJobLabel>
            {/* The faint ending sits after the typed text: an invisible copy of that text pushes it
                into place, using the field's own size and padding. */}
            <div className="relative">
              <TextInput id="office-file-name" value={draft} disabled={saving} onChange={(e) => { setDraft(e.target.value); setError(null); }}
                autoFocus onFocus={(e) => e.currentTarget.select()} maxLength={200} className="w-full" />
              {ending && (
                <span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-pre border border-transparent px-3 text-xs">
                  <span className="invisible">{draft}</span><span className="text-fg-faint">{ending}</span>
                </span>
              )}
            </div>
          </div>
        </OneJobCard>
      </form>
    </Dialog>
  );
}
