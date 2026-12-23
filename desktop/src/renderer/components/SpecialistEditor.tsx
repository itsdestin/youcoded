import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpecialistDefinitionView, SpecialistDraft, SpecialistSaveResult } from '../../shared/types';
import { Button, CARD_LEVEL_1, CloseButton, Dialog, ErrorState, FieldError, LoadingState, RadioGroup, Select, SettingRow, Textarea, TextInput } from './ui';
import { reloadSpecialistRosters } from '../hooks/useSpecialists';
import { useEscClose } from '../hooks/use-esc-close';

// The add / edit form on Settings → Specialists, shaped like the provider form. It offers two access levels
// and never names a tool: main/harness/specialists/personal-editor.ts decides what each one writes.

export type EditorTarget =
  | { kind: 'new'; source?: undefined }
  | { kind: 'copy' | 'edit'; source: SpecialistDefinitionView };

export const NEW_DRAFT: SpecialistDraft = { name: '', description: '', instructions: '', access: 'read-only', model: 'budget' };

const MODEL_OPTIONS = [
  { value: 'budget', label: 'Budget model (default)' },
  { value: 'frontier', label: 'Frontier model' },
  { value: 'parent', label: 'Same model as the chat' },
];

type Failure = Extract<SpecialistSaveResult, { ok: false }>;

export default function SpecialistEditor({ target, draft, dirty, cwd, onDraft, onSaved, onClose }: {
  target: EditorTarget;
  /** Null until an existing specialist's words have been read. */
  draft: SpecialistDraft | null;
  /** Something typed has not been saved: leaving asks first. */
  dirty: boolean;
  onSaved: (id: string) => void;
  cwd?: string;
  onDraft: (draft: SpecialistDraft) => void;
  onClose: () => void;
}) {
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const sourceId = target.source?.id;

  // Typed instructions are easy to lose to a stray press (the assistant form's rule).
  const close = () => { if (busy) return; if (dirty) setConfirmDiscard(true); else onClose(); };
  // Escape and Android Back close this form first, not the settings window under it. Registered a render late so
  // it sits above that window even when a kept form reopens together with it.
  const [armed, setArmed] = useState(false);
  useEffect(() => setArmed(true), []);
  useEscClose(armed, close);

  const load = useCallback(async () => {
    if (!sourceId) return;
    setLoadError(null);
    try {
      const res = await window.claude.specialists.read(sourceId, cwd);
      if (!res.ok) { setLoadError(res.error); return; }
      onDraft(target.kind === 'copy' ? { ...res.draft, name: `${res.draft.name} copy` } : res.draft);
    } catch (e) {
      setLoadError((e as Error).message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per target; the parent's setter is new each render
  }, [sourceId, cwd]);
  const needsLoad = draft === null;
  useEffect(() => { if (needsLoad) void load(); }, [needsLoad, load]);

  // Make a copy sits above where the form opens.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [needsLoad]);

  const set = (patch: Partial<SpecialistDraft>) => {
    if (!draft) return;
    setFailure(null);
    onDraft({ ...draft, ...patch });
  };

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const res = await window.claude.specialists.save({
        ...draft,
        cwd,
        ...(target.kind === 'edit' ? { id: target.source.id } : {}),
        ...(target.kind === 'copy' ? { copyOf: target.source.id } : {}),
      });
      if (!res.ok) { setFailure(res); setBusy(false); return; }
      await reloadSpecialistRosters();
      onSaved(res.id);
    } catch (e) {
      setFailure({ ok: false, error: (e as Error).message });
      setBusy(false);
    }
  };

  // Only a specialist that already runs commands keeps doing so under "Can edit".
  const runsCommands = !!target.source?.allowedTools.includes('Bash');
  const title = target.kind === 'edit' ? `Edit ${target.source.displayName}` : 'New specialist';
  const fieldError = (field: Failure['field']) => failure?.field === field && failure ? <FieldError as="p">{failure.error}</FieldError> : null;

  return (
    <div ref={ref} className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2.5`} data-testid="specialist-editor">
      <div className="flex items-center gap-3">
        <p className="flex-1 min-w-0 truncate text-xs text-fg font-medium">{title}</p>
        <CloseButton size="icon-sm" label={target.kind === 'edit' ? 'Stop editing' : 'Close New specialist'} onClick={close} />
      </div>

      {!draft ? (
        loadError
          ? <ErrorState mode="recoverable" message={loadError} onRetry={() => void load()} variant="inline" />
          : <LoadingState what="the specialist" variant="inline" />
      ) : (
        <>
          <div className="space-y-1">
            <label htmlFor="specialist-name" className="text-2xs text-fg-muted">Name</label>
            <TextInput id="specialist-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Editor" className="w-full" />
            {fieldError('name')}
          </div>

          <div className="space-y-1">
            <label htmlFor="specialist-when" className="text-2xs text-fg-muted">When to use it</label>
            <Textarea id="specialist-when" rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="e.g. Proofreading a draft before it is sent." className="w-full" />
            {fieldError('description')}
          </div>

          <div className="space-y-1">
            <label htmlFor="specialist-instructions" className="text-2xs text-fg-muted">Instructions</label>
            <Textarea id="specialist-instructions" rows={8} resizable value={draft.instructions} onChange={(e) => set({ instructions: e.target.value })} placeholder="What it should do, and what to report back." className="w-full" />
            {fieldError('instructions')}
          </div>

          <div className="space-y-1">
            <p className="text-2xs text-fg-muted">Access</p>
            <RadioGroup options={['read-only', 'can-edit']} value={draft.access} onChange={(access) => set({ access: access as SpecialistDraft['access'] })} aria-label="Access">
              <div className="space-y-1.5">
                <SettingRow variant="item" title="Read-only" description="Looks at files and searches the web. Changes nothing."
                  selected={draft.access === 'read-only'} onSelect={() => set({ access: 'read-only' })} radioTabIndex={draft.access === 'read-only' ? 0 : -1} />
                <SettingRow variant="item" title="Can edit"
                  description={runsCommands ? 'Changes files in the folder it is hired for, and runs commands.' : 'Changes files in the folder it is hired for. Cannot run commands.'}
                  selected={draft.access === 'can-edit'} onSelect={() => set({ access: 'can-edit' })} radioTabIndex={draft.access === 'can-edit' ? 0 : -1} />
              </div>
            </RadioGroup>
          </div>

          <div className="space-y-1">
            <p className="text-2xs text-fg-muted">Model</p>
            <Select aria-label="Model" options={MODEL_OPTIONS} value={draft.model} onChange={(model) => set({ model: model as SpecialistDraft['model'] })} className="w-full" />
          </div>

          {failure && !failure.field && <ErrorState mode="recoverable" message={failure.error} onRetry={() => void save()} variant="inline" busy={busy} />}

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" size="sm" onClick={close} disabled={busy}>Cancel</Button>
            <Button size="sm" onClick={() => void save()} disabled={busy}>
              {busy ? 'Saving…' : target.kind === 'edit' ? 'Save' : 'Add specialist'}
            </Button>
          </div>
        </>
      )}
      {confirmDiscard && (
        <Dialog noScreen="opens over the specialist form when closing it with unsaved changes" open layer={3} size="prompt"
          title="Discard your changes?" onClose={() => setConfirmDiscard(false)}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="md" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
              <Button variant="danger" size="md" onClick={onClose}>Discard</Button>
            </div>
          )}>
          <p className="text-xs text-fg-2">What you typed here has not been saved.</p>
        </Dialog>
      )}
    </div>
  );
}
