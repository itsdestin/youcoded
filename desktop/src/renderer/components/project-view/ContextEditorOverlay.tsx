// ContextEditorOverlay — view/edit an agent-context file in the centered overlay: rendered view,
// then a textarea on Edit. A banner states the reach of an edit before saving: global files
// (every project on this device) warn amber and need Confirm; project files save directly.
// Reads/writes via project:read-context-file / project:write-context-file; a write refused by
// main's allow-list shows inline.
import { announceFailed } from '../../utils/announce';
import { copyText } from '../context-menu/clipboard';
import { useEffect, useRef, useState } from 'react';
import type { ContextFile, ContextScope } from '../../../shared/project-context-types';
import { ProjectDetailOverlay } from './ProjectDetailOverlay';
import { useUnsavedGuard } from '../artifact-views/UnsavedChangesDialog';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { DiskConflictNotice } from '../artifact-views/DiskConflictNotice';
import { toLf, withLineEndings } from '../artifact-views/line-endings';
import { clearDraft, draftKey, fingerprint, rememberDraft, takeDraft } from '../artifact-views/draft-store';
import MarkdownContent from '../MarkdownContent';
import {
  TOOL_BTN_ACCENT, TOOL_BTN_NEUTRAL, PencilIcon, CheckIcon, FolderIcon, LinkIcon,
} from './detail-tool-icons';
// Shared with ContextTab so the wording matches.
import { timingLabel } from './context-labels';
import { getCapabilities } from '../../platform';
import { Callout, FieldError, Textarea } from '../ui';
import { ScreenMark } from '../../shoot-mode';

interface ContextEditorOverlayProps {
  project: { path: string };
  file: ContextFile;
  onClose: () => void;
  /** Open straight in the textarea: there is nothing to read yet in a file being created. */
  startEditing?: boolean;
}

// Mirrors ContextTab's GROUP_META labels.
const SCOPE_LABEL: Record<ContextScope, string> = {
  project: 'Project instructions',
  global: 'Global instructions',
  memory: 'Memory',
};

// The host answers with its own codes and the system's error text; say what they mean.
function fileError(raw: string | undefined, doing: 'read' | 'save'): string {
  // Gone from the list of instruction files, or gone from disk.
  if (raw && /not-a-context-file|ENOENT/.test(raw)) {
    return doing === 'save' ? 'This file was moved or deleted. Copy your text before closing.' : 'This file was moved or deleted.';
  }
  if (raw && /EACCES|EPERM|EROFS/.test(raw)) return `This computer didn’t allow YouCoded to ${doing} this file.`;
  return raw || `Could not ${doing} this file.`;
}

export function ContextEditorOverlay({ project, file, onClose, startEditing = false }: ContextEditorOverlayProps) {
  // content = the on-disk text; draft = the editable copy. Save is disabled while equal.
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Read-only view first; the header Edit flips this.
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Global files: Save first swaps the header tools to Confirm/Cancel.
  const [confirming, setConfirming] = useState(false);
  // The text on disk when a Save found the file had changed since it was opened.
  // `restored`: found when a kept draft was brought back, before any Save.
  const [conflict, setConflict] = useState<{ disk: string; restored?: boolean } | null>(null);
  // Unsaved typing is kept as the file viewer keeps it (draft-store.ts). Set while a brought-back draft is
  // older than the file, so it stays flagged if the app closes again before the person decides.
  const keptKey = draftKey(file.absolutePath, 'context');
  const staleBaseRef = useRef<string | null>(null);
  const secretRef = useRef(false);
  const [copied, setCopied] = useState(false);
  // A held timer, cleared on unmount: a popup closed early would set state on a dead tree.
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current); }, []);

  const isGlobal = file.blastRadius === 'global';
  const isMarkdown = /\.(md|markdown)$/i.test(file.absolutePath);

  // Load on open and when the path changes; `cancelled` drops a late answer for another file.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setEditing(startEditing);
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
          setDraft(toLf(text));
          staleBaseRef.current = null;
          secretRef.current = res.secret === true;
          const kept = takeDraft(keptKey);
          if (kept && toLf(kept.draft) !== toLf(text)) {
            setDraft(toLf(kept.draft));
            setEditing(true);
            if (kept.base !== fingerprint(toLf(text))) {
              staleBaseRef.current = kept.base ?? '';
              setConflict({ disk: text, restored: true });
            }
          } else if (kept) clearDraft(keptKey);
        } else {
          setContent(null);
          setLoadError(fileError(res?.error, 'read'));
        }
      } catch (e: any) {
        if (cancelled) return;
        setContent(null);
        setLoadError(fileError(e?.message, 'read'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [project.path, file.absolutePath, startEditing]);

  const fileName = file.absolutePath.split(/[\\/]/).pop() || file.label;
  const dropKept = () => { staleBaseRef.current = null; clearDraft(keptKey); };
  const changeDraft = (value: string) => {
    setDraft(value);
    if (content === null) return;
    if (value === toLf(content)) clearDraft(keptKey);
    else rememberDraft(keptKey, { draft: value, mtimeMs: null, path: file.absolutePath, secret: secretRef.current, base: staleBaseRef.current ?? fingerprint(toLf(content)), name: fileName });
  };

  // The text box hands back LF only, so the draft is compared as LF and written with the file's own endings.
  const dirty = content !== null && draft !== toLf(content);

  // Writes; answers whether it landed.
  const doSave = async (opts?: { force?: boolean }): Promise<boolean> => {
    // A shown conflict is only overwritten by "Keep mine".
    if (conflict && !opts?.force) return false;
    setSaving(true);
    setSaveError(null);
    try {
      const api = (window.claude as any).project;
      const next = withLineEndings(draft, content ?? '');
      // Read first: the assistant edits these files too, and a blind write would drop its changes.
      if (!opts?.force) {
        const now = await api.readContextFile(project.path, file.absolutePath);
        if (!now?.ok) { setSaveError(fileError(now?.error, 'save')); return false; }
        const disk: string = now.content ?? '';
        if (disk !== content && disk !== next) { setConflict({ disk }); return false; }
      }
      const res = await api.writeContextFile(project.path, file.absolutePath, next);
      if (res && res.ok) {
        dropKept();
        // Close rather than stay on a stale editor.
        onClose();
        return true;
      }
      // Keep the overlay open with the draft intact.
      setSaveError(fileError(res?.error, 'save'));
    } catch (e: any) {
      setSaveError(fileError(e?.message, 'save'));
    } finally {
      setSaving(false);
      setConfirming(false);
    }
    return false;
  };

  const handleSaveClick = () => {
    if (!dirty || saving || conflict) return;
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
    dropKept();
    setDraft(toLf(content ?? ''));
    setEditing(false);
    setConfirming(false);
    setSaveError(null);
    setConflict(null);
  };

  // Take what is on disk and drop the draft, as the file viewer does.
  const resolveUseDisk = () => {
    if (!conflict) return;
    dropKept();
    setContent(conflict.disk);
    setDraft(toLf(conflict.disk));
    setEditing(false);
    setConflict(null);
  };

  const resolveKeepMine = () => {
    // A brought-back draft on a global file has not been through Confirm yet.
    if (conflict?.restored && isGlobal) {
      staleBaseRef.current = null;
      changeDraft(draft);
      setConflict(null);
      setConfirming(true);
    } else void doSave({ force: true });
  };

  // The file viewer's own prompt: closing must not drop typed text unasked.
  const guardRef = useRef({ autosaves: false, editing, dirty, saveEdit: async () => false, cancelEdit: handleCancelEdit });
  guardRef.current = {
    autosaves: false,
    editing,
    dirty,
    // A global file's Save stops at its own Confirm step, so the prompt leaves the person there.
    saveEdit: async () => {
      if (isGlobal) { if (!conflict) setConfirming(true); return false; }
      return doSave();
    },
    cancelEdit: handleCancelEdit,
  };
  const { guard, dialog: unsavedDialog } = useUnsavedGuard(guardRef, fileName, true);

  // The guard above covers moving around the app; a quit, window close or reload needs these, as in the file viewer.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    const release = holdUnsavedEditor({ name: fileName, save: () => guardRef.current.saveEdit(), discard: () => guardRef.current.cancelEdit() });
    return () => { window.removeEventListener('beforeunload', handler); release(); };
  }, [dirty, fileName]);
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

  // Header tools, hidden when the file failed to load.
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
          <button type="button" className={TOOL_BTN_ACCENT} onClick={handleSaveClick} disabled={!dirty || saving || !!conflict}>
            <CheckIcon size={13} />
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleCancelEdit} disabled={saving}>
            Cancel
          </button>
        </>
      )}
      {/* shell.showItemInFolder does nothing on remote/Android, so gate on openInOs. */}
      {getCapabilities().openInOs && (
        <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleReveal}>
          <FolderIcon size={13} />
          Show in folder
        </button>
      )}
      <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleCopyPath}>
        <LinkIcon size={13} />
        {copied ? 'Copied' : 'Copy path'}
      </button>
    </>
  );

    // Project files drop the redundant metadata row.
  // global/memory files keep their existing scope/timing/size presentation.
  const showMeta = file.scope !== 'project';
  const meta = showMeta ? (
    <>
      {/* Small on purpose: a data-label chip in a tight strip. */}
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

  // An instructions file is named for what it does; its file name stays, small.
  const title = file.kind === 'claude-md' || file.kind === 'agents-md'
    ? <>{SCOPE_LABEL[file.scope]} <span className="text-xs font-normal text-fg-muted">{file.label}</span></>
    : file.label;

  return (
    <ProjectDetailOverlay title={title} onClose={close} tools={tools} meta={meta}>
        <ScreenMark name="projects/context/editor" />
      {unsavedDialog}
      <div className="flex flex-col h-full min-h-0">
      {conflict && (
        <DiskConflictNotice disk={toLf(conflict.disk)} draft={draft} onUseDisk={resolveUseDisk} onKeepMine={resolveKeepMine} />
      )}
      <div className="flex flex-col flex-1 min-h-0 px-5 py-4 gap-3">
        {/* Always visible at the top: how far an edit reaches. */}
        {!loadError && (isGlobal ? (
          <Callout tone="warning" title="Global file — affects every project." className="shrink-0">
            Editing this changes how your assistant works in every folder on this machine, not just this project.
            {' '}Chats already open keep the old version. Start a new chat to use it.
          </Callout>
        ) : (
          <div className={file.scope === 'project' ? 'py-1 text-xs text-fg-2 leading-relaxed shrink-0' : 'bg-inset border border-edge rounded-lg px-3 py-2 text-xs text-fg-2 shrink-0'}>
            Editing this changes how your assistant behaves across every session in this project.
          </div>
        ))}

        {/* Why a write was refused. */}
        {saveError && (
          <FieldError as="div" className="shrink-0">{saveError}</FieldError>
        )}

        {/* Loading / error / view / edit. */}
        {loading ? (
          <div className="flex-1 min-h-0 flex items-center justify-center text-sm text-fg-muted">
            Loading…
          </div>
        ) : loadError ? (
          // The design guide's error line.
          <div className="flex-1 min-h-0 flex items-center justify-center">
            <FieldError as="p" size="2xs" className="max-w-md text-center">{loadError}</FieldError>
          </div>
        ) : editing ? (
                      /* Shared Textarea; monospace because this edits a raw context file. */
          <Textarea
            value={draft}
            onChange={(e) => changeDraft(e.target.value)}
            spellCheck={false}
            aria-label={`Edit ${file.label}`}
            // Opened straight into editing (from another pop-up): the cursor goes here, not left on the button behind.
            autoFocus={startEditing}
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
    </ProjectDetailOverlay>
  );
}
