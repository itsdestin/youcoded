// Office hooks for the file panels (SessionDrawer, FilesTab), kept out of those files for their
// line budgets. Also the photo-only `chat/files/edit/<id>` screen (a file put straight into Edit).
import React, { useState, type RefObject } from 'react';
import { PageGlyph } from '../pages/page-icons';
import { useScreenOpen } from '../../shoot-mode';
import type { ActiveArtifactHandle } from '../artifact-views/ActiveArtifactView';
import { OFFICE_PAGE_ID } from '../../../shared/pages-types';
import { isOfficeEditable, officeFileFor } from './office-files';
import { flushOffice, inlineCopyFor, openDoc } from './office-store';
import { officeAvailableNow, useOfficeAvailable, useOfficeHere } from './office-availability';
import { isRemoteMode } from '../../platform';
import { VersionsDialog } from './OfficeVersionsDialog';

export function useOfficeEditScreen(
  editRef: RefObject<ActiveArtifactHandle | null>,
  open: (artifactId: string) => void,
  ids: readonly string[],
): void {
  // The viewer becomes editable only once the file has loaded; retry briefly.
  const editWhenReady = (n: number): void => {
    if (editRef.current?.isEditable) editRef.current.startEdit();
    else if (n > 0) setTimeout(() => editWhenReady(n - 1), 100);
  };
  useScreenOpen('chat/files/edit', (id) => { if (id) { open(id); editWhenReady(40); } }, ids);
  // SessionDrawer calls officeHeaderAction inside JSX, where no hook can go; this re-renders it
  // once availability is known.
  useOfficeAvailable();
}

/** officeHeaderAction for a component body (FilesTab): re-renders when availability is known. */
export function useOfficeHeaderAction(...args: Parameters<typeof officeHeaderAction>): ReturnType<typeof officeHeaderAction> {
  useOfficeAvailable();
  return officeHeaderAction(...args);
}

/** The file panels' header "Open in Office" action, replacing "Open externally". Null for other
 *  files or where the editors cannot run. */
export function officeHeaderAction(
  absolutePath: string | null | undefined,
  dispatch: (a: { type: 'PAGE_OPENED'; pageId: string }) => void,
  beforeOpen?: () => void,
): { title: string; glyph: React.ReactNode; onClick: () => void } | null {
  if (!absolutePath || !isOfficeEditable(absolutePath)) return null;
  // Availability, not the namespace: window.claude.office exists on a phone too, which has no Office page.
  if (!officeAvailableNow() || isRemoteMode()) return null;
  return {
    title: 'Open in Office',
    // The Office page's own icon, so the button reads as "go to Office".
    glyph: <PageGlyph icon="office" className="w-4 h-4" />,
    onClick: () => {
      // One editor per file: the in-place edit saves and closes first. After "Save a copy…" the
      // edit lives in the copy, so that is what opens.
      const target = inlineCopyFor(absolutePath) ?? absolutePath;
      void flushOffice(target).then((r) => {
        // A failed save stops here: the in-place editor stays with its reason and actions.
        if (!r.ok) return;
        beforeOpen?.();
        openDoc(officeFileFor(target));
        dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID });
      });
    },
  };
}

/** A file panel's "Earlier versions" for an Office file (Office keeps its own). `open` is null for other
 *  files or where the editors cannot run. */
export function useOfficeVersions(absolutePath: string | null | undefined, onRestored: () => void): { open: (() => void) | null; dialog: React.ReactNode } {
  const available = useOfficeHere();
  // The file asked about, so switching files closes the window.
  const [shownFor, setShownFor] = useState<string | null>(null);
  const target = absolutePath && available && isOfficeEditable(absolutePath) ? absolutePath : null;
  // Forgotten, not only hidden: coming back to that file must not reopen it.
  if (shownFor !== null && shownFor !== target) setShownFor(null);
  const open = target ? () => setShownFor(target) : null;
  const dialog = target && shownFor === target
    // After "Save a copy…" the edit lives in the copy, so those are the versions meant.
    ? <VersionsDialog file={officeFileFor(inlineCopyFor(target) ?? target)} shown onClose={() => setShownFor(null)} onRestored={onRestored} />
    : null;
  return { open, dialog };
}
