// ContextEditorOverlay — view/edit an agent-context file in the shared centered
// overlay (Task 4.4). Opens in a read-only rendered VIEW (markdown rendered;
// other formats shown as monospace text); the header "Edit" tool swaps in a
// textarea. A blast-radius banner sits at the top of the body so the user
// understands the reach of an edit BEFORE saving: AMBER + a Confirm step for
// global files (they affect every project on the device), neutral + direct-save
// for project files. Action buttons (Edit/Save/Cancel, Reveal, Copy path) live
// in the overlay header; a meta strip (scope · load timing · size) sits below it.
//
// Renderer-only: reads/writes via the already-allow-listed
// project:read-context-file / project:write-context-file IPC. Errors from the
// write path (the main-process allow-list can reject) surface inline rather
// than being swallowed.
import { announceFailed } from '../../utils/announce';
import { copyText } from '../context-menu/clipboard';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ContextFile, ContextScope } from '../../../shared/project-context-types';
import { ProjectDetailOverlay } from './ProjectDetailOverlay';
import { useUnsavedGuard } from '../artifact-views/UnsavedChangesDialog';
import { DiskConflictNotice } from '../artifact-views/DiskConflictNotice';
import MarkdownContent from '../MarkdownContent';
import {
  TOOL_BTN_ACCENT, TOOL_BTN_NEUTRAL, PencilIcon, CheckIcon, FolderIcon, LinkIcon,
} from './detail-tool-icons';
// Plain-text load-timing label — shared with ContextTab (context-labels.ts).
import { timingLabel } from './context-labels';
import { getCapabilities } from '../../platform';
import { Callout, FieldError, Textarea } from '../ui';
import { ScreenMark } from '../../shoot-mode';

interface ContextEditorOverlayProps {
  project: { path: string };
  file: ContextFile;
  onClose: () => void;
}

// Scope label for the meta strip (mirrors ContextTab's GROUP_META labels).
const SCOPE_LABEL: Record<ContextScope, string> = {
  project: 'Project instructions',
  global: 'Global instructions',
  memory: 'Memory',
};

export function ContextEditorOverlay({ project, file, onClose }: ContextEditorOverlayProps) {
  // content = the on-disk text (the "saved" baseline); draft = the editable copy.
  // Save is disabled while draft === content so we never write a no-op edit.
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Open in read-only view; the header Edit tool flips this on.
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Inline confirm gate for global files — clicking Save first swaps the header
  // tools to Confirm/Cancel (matches the prototype + is testable without a modal).
  const [confirming, setConfirming] = useState(false);
  // The file's text on disk when a Save found it had changed since it was opened.
  const [conflict, setConflict] = useState<{ disk: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // WHY a held, cleared timer: "Copied" resets 1.5 s later, and a popup closed sooner left that timer to set state
  // on an unmounted tree (it failed the test run after every test had passed).
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current); }, []);

  const isGlobal = file.blastRadius === 'global';
  const isMarkdown = /\.(md|markdown)$/i.test(file.absolutePath);

  // Load the file content on open and whenever the target path changes. A
  // `cancelled` flag guards against a late response from a previous file
  // overwriting the current one (the overlay is keyed by absolutePath upstream,
  // but this is defensive).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setEditing(false);
    setConfirming(false);
    setConflict(null);
    (async () => {
      try {
        const res = await (window.claude as any).project.readContextFile(
          project.path, file.absolutePath,
        );
        if (cancelled) return;
        if (res && res.ok) {
          const text = res.content ?? '';
          setContent(text);
          setDraft(text);
        } else {
          setContent(null);
          setLoadError(res?.error || 'Could not read this file.');
        }
      } catch (e: any) {
        if (cancelled) return;
        setContent(null);
        setLoadError(e?.message || 'Could not read this file.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [project.path, file.absolutePath]);

  const dirty = content !== null && draft !== content;

  // Performs the actual write; answers whether it landed. For global files this only runs after the inline confirm.
  const doSave = async (opts?: { force?: boolean }): Promise<boolean> => {
    setSaving(true);
    setSaveError(null);
    try {
      const api = (window.claude as any).project;
      // WHY read first: the assistant edits these same files, and a blind write would drop what it wrote.
      if (!opts?.force) {
        const now = await api.readContextFile(project.path, file.absolutePath);
        if (!now?.ok) { setSaveError(now?.error || 'Could not save this file.'); return false; }
        const disk: string = now.content ?? '';
        if (disk !== content && disk !== draft) { setConflict({ disk }); return false; }
      }
      const res = await api.writeContextFile(project.path, file.absolutePath, draft);
      if (res && res.ok) {
        // Close rather than stay on a stale-on-screen editor.
        onClose();
        return true;
      }
      // Surface the rejection reason; keep the overlay open with the draft intact.
      setSaveError(res?.error || 'Could not save this file.');
    } catch (e: any) {
      setSaveError(e?.message || 'Could not save this file.');
    } finally {
      setSaving(false);
      setConfirming(false);
    }
    return false;
  };

  const handleSaveClick = () => {
    if (!dirty || saving) return;
    // Global files get a confirm step (blast-radius gate); project files save now.
    if (isGlobal) setConfirming(true);
    else void doSave();
  };

  const handleStartEdit = () => {
    setEditing(true);
    setSaveError(null);
  };

  const handleCancelEdit = () => {
    // Leave edit mode and discard in-progress changes.
    setDraft(content ?? '');
    setEditing(false);
    setConfirming(false);
    setSaveError(null);
    setConflict(null);
  };

  // Take what is on disk and drop the draft, as the file viewer does.
  const resolveUseDisk = () => {
    if (!conflict) return;
    setContent(conflict.disk);
    setDraft(conflict.disk);
    setEditing(false);
    setConflict(null);
  };

  // WHY the file viewer's own prompt: closing (✕, Escape, a click outside) must not drop typed text unasked.
  const guardRef = useRef({ autosaves: false, editing, dirty, saveEdit: async () => false, cancelEdit: handleCancelEdit });
  guardRef.current = {
    autosaves: false,
    editing,
    dirty,
    // A global file's Save stops at its own Confirm step, so the prompt leaves the person there.
    saveEdit: async () => {
      if (isGlobal) { setConfirming(true); return false; }
      return doSave();
    },
    cancelEdit: handleCancelEdit,
  };
  const { guard, dialog: unsavedDialog } = useUnsavedGuard(guardRef, file.absolutePath.split(/[\\/]/).pop() || file.label, true);
  const close = () => guard(onClose);

  const handleReveal = () => {
    (window.claude as any).shell?.showItemInFolder?.(file.absolutePath);
  };

  const handleCopyPath = () => {
    void copyText(file.absolutePath).then((ok) => {
      if (!ok) { announceFailed('copy the path'); return; }
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => { copiedTimer.current = null; setCopied(false); }, 1500);
    });
  };

  // Header tools — Edit ↔ Save/Cancel (or Confirm/Cancel for the global gate),
  // plus Reveal + Copy path. Hidden entirely when the file failed to load.
  const tools = loadError ? null : (
    <>
      {!editing ? (
        <button type="button" className={TOOL_BTN_ACCENT} onClick={handleStartEdit} disabled={loading}>
          <PencilIcon size={13} />
          Edit
        </button>
      ) : confirming ? (
        <>
          <button type="button" className={TOOL_BTN_ACCENT} onClick={() => void doSave()} disabled={saving}>
            <CheckIcon size={13} />
            {saving ? 'Saving…' : 'Confirm'}
          </button>
          <button
            type="button"
            className={TOOL_BTN_NEUTRAL}
            onClick={() => setConfirming(false)}
            disabled={saving}
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          <button type="button" className={TOOL_BTN_ACCENT} onClick={handleSaveClick} disabled={!dirty || saving}>
            <CheckIcon size={13} />
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleCancelEdit} disabled={saving}>
            Cancel
          </button>
        </>
      )}
      {/* Desktop-only (shell.showItemInFolder) — gate so it can't render dead
          on remote/Android, matching SessionDrawer + FilesTab. */}
      {/* R4-1: `openInOs` capability, not a platform-name guess. */}
      {getCapabilities().openInOs && (
        <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleReveal}>
          <FolderIcon size={13} />
          Reveal
        </button>
      )}
      <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleCopyPath}>
        <LinkIcon size={13} />
        {copied ? 'Copied' : 'Copy path'}
      </button>
    </>
  );

  // WHY: the selected project-file view drops only its redundant metadata row;
  // global/memory files keep their existing scope/timing/size presentation.
  const showMeta = file.scope !== 'project';
  const meta = showMeta ? (
    <>
      {/* WHY: sentence case, no spaced capitals (design guide). Kept text-3xs — a data-label chip in a tight meta strip. */}
      <span className="inline-flex items-center text-3xs font-medium text-fg-dim bg-inset border border-edge-dim rounded px-1.5 py-0.5">
        {SCOPE_LABEL[file.scope]}
      </span>
      <span className="text-fg-faint">·</span>
      <span>{timingLabel(file)}</span>
      {file.size && (
        <>
          <span className="text-fg-faint">·</span>
          <span>{file.size}</span>
        </>
      )}
    </>
  ) : undefined;

  // Portalled: Projects' scrolling body is masked, which traps a popup inside it under the phone's "Projects" head.
  return createPortal(
    <ProjectDetailOverlay title={file.label} onClose={close} tools={tools} meta={meta}>
        <ScreenMark name="projects/context/editor" />
      {unsavedDialog}
      <div className="flex flex-col h-full min-h-0">
      {conflict && (
        <DiskConflictNotice disk={conflict.disk} draft={draft} onUseDisk={resolveUseDisk} onKeepMine={() => void doSave({ force: true })} />
      )}
      <div className="flex flex-col flex-1 min-h-0 px-5 py-4 gap-3">
        {/* Blast-radius banner — always visible at the top of the body. WHY
            Callout, not hand-rolled hex colours (guide: every warning is the
            one tinted box; Callout's amber is ALREADY hardcoded per-theme for
            exactly the "reads clearly regardless of theme" reason this
            comment used to justify inline hex for): project uses neutral
            theme tokens. */}
        {!loadError && (isGlobal ? (
          <Callout tone="warning" title="Global file — affects every project." className="shrink-0">
            Editing this changes how Claude works in every folder on this machine, not just this project.
          </Callout>
        ) : (
          <div className={file.scope === 'project' ? 'py-1 text-xs text-fg-2 leading-relaxed shrink-0' : 'bg-inset border border-edge rounded-lg px-3 py-2 text-xs text-fg-2 shrink-0'}>
            <strong>Project instructions.</strong> Editing this changes how Claude behaves across
            every session in this project.
          </div>
        ))}

        {/* Inline write error — surfaces the allow-list rejection reason.
            FieldError: the design guide's error line */}
        {saveError && (
          <FieldError as="div" className="shrink-0">{saveError}</FieldError>
        )}

        {/* Body: loading / error / view / edit */}
        {loading ? (
          <div className="flex-1 min-h-0 flex items-center justify-center text-sm text-fg-muted">
            Loading…
          </div>
        ) : loadError ? (
          // FieldError: the design guide's error line
          <div className="flex-1 min-h-0 flex items-center justify-center">
            <FieldError as="p" size="2xs" className="max-w-md text-center">{loadError}</FieldError>
          </div>
        ) : editing ? (
          /* Shared Textarea (change 20). Retires the `focus:ring-1` focus ring
             for the app-wide border-colour focus; resize-none is the
             primitive's default so it no longer needs stating. Layout
             (flex-1/min-h-0) and the monospace treatment stay — this edits a
             raw context file. */
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            aria-label={`Edit ${file.label}`}
            className="flex-1 min-h-0 w-full font-mono leading-relaxed"
          />
        ) : (
          <div className="scroll-mask flex-1 min-h-0 overflow-auto">
            {isMarkdown
              ? <MarkdownContent content={content ?? ''} />
              : <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap text-fg-2 m-0">{content}</pre>}
          </div>
        )}
      </div>
      </div>
    </ProjectDetailOverlay>,
    document.body,
  );
}
