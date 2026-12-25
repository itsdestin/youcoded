// Unsaved-changes prompt: Save / Discard / Keep editing. Not auto-save, which would write
// source files unasked and race the assistant. Hosts gate every way out of a dirty editor
// through useUnsavedGuard.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveArtifactHandle } from './ActiveArtifactView';
import { registerDirtyEditorGuard, registerOfficeEditFlush, unregisterDirtyEditorGuard, unregisterOfficeEditFlush } from './dirty-editor-guard';
import { Button, CARD_LEVEL_1, Dialog } from '../ui';

export function UnsavedChangesDialog({
  fileName,
  onSave,
  onDiscard,
  onCancel,
}: {
  fileName: string;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}) {
  // Matches the quit prompt (UnsavedBeforeQuit.tsx). Esc and ✕ mean Keep editing. Layer 3:
  // the guarded navigation can start from a drawer or popup below.
  return (
    <Dialog
      open
      onClose={onCancel}
      title="Unsaved changes"
      size="prompt"
      layer={3}
      // WHY: marks the prompt so `shoot` can photograph it (screens/coverage-c.ts edits a file, types, presses Esc); invisible.
      screen="chat/files/unsaved"
      footer={(
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" onClick={onSave}>Save</Button>
          <Button variant="danger-outline" className="w-full" onClick={onDiscard}>Discard</Button>
          <Button variant="secondary" className="w-full" onClick={onCancel}>Keep editing</Button>
        </div>
      )}
    >
      <div className={`${CARD_LEVEL_1} p-3`}>
        <p className="text-sm text-fg-2 break-all">{fileName} has edits that are not saved yet.</p>
      </div>
    </Dialog>
  );
}

/**
 * Host-side gate: `guard(action)` runs the action immediately when the editor
 * is clean, or holds it behind the Save/Discard/Cancel dialog when dirty.
 * Render `dialog` somewhere in the host tree. Save proceeds only when the save
 * actually lands (a conflict or protected-path refusal keeps the user in the
 * pane, where the corresponding banner is showing).
 */
export function useUnsavedGuard(
  handleRef: React.RefObject<Pick<ActiveArtifactHandle, 'autosaves' | 'editing' | 'dirty' | 'saveEdit' | 'cancelEdit'> | null>,
  fileName: string,
  /** The editor lives inside the Projects screen. */
  inProjects = false
): { guard: (action: () => void) => void; dialog: React.ReactNode; askForScreenshot: () => void } {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const pendingRef = useRef<(() => void) | null>(null);
  pendingRef.current = pending;

  const guard = useCallback((action: () => void) => {
    const h = handleRef.current;
    // Office saves itself, but leaving inside autosave's 3 s window would drop the last edits:
    // leave only once saved.
    if (h?.autosaves && h.editing) { void h.saveEdit().then((ok) => { if (ok) action(); }); return; }
    if (h?.dirty) setPending(() => action);
    else action();
  }, [handleRef]);

  // Outside discard paths (drawer toggle, session switch) reach this guard by registry.
  useEffect(() => {
    registerDirtyEditorGuard(guard, inProjects);
    return () => unregisterDirtyEditorGuard(guard);
  }, [guard, inProjects]);

  // The Office half alone, for routes that switch files directly: save, never ask.
  const officeFlush = useCallback((action: () => void) => {
    const h = handleRef.current;
    if (h?.autosaves && h.editing) { void h.saveEdit().then((ok) => { if (ok) action(); }); return; }
    action();
  }, [handleRef]);
  useEffect(() => {
    registerOfficeEditFlush(officeFlush);
    return () => unregisterOfficeEditFlush(officeFlush);
  }, [officeFlush]);

  const dialog = pending ? (
    <UnsavedChangesDialog
      fileName={fileName}
      onSave={async () => {
        const ok = await handleRef.current?.saveEdit();
        const action = pendingRef.current;
        setPending(null);
        if (ok && action) action();
        // !ok → the pane is showing the conflict/error banner; stay put.
      }}
      onDiscard={() => {
        const action = pendingRef.current;
        setPending(null);
        handleRef.current?.cancelEdit();
        if (action) action();
      }}
      onCancel={() => setPending(null)}
    />
  ) : null;

  // WHY: photo-only (`shoot`) raises the prompt without a dirty editor; nothing in the app calls this.
  const askForScreenshot = useCallback(() => setPending(() => () => {}), []);
  return { guard, dialog, askForScreenshot };
}
