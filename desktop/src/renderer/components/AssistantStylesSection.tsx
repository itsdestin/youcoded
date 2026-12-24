// Assistant settings → Your assistants: the two built-ins (copy them) and the person's own (edit, delete).
// Files live on the computer, so only its own screen changes them; a phone just sees the list.
import { useCallback, useEffect, useState } from 'react';
import {
  ALL_TOOL_GROUPS, ASSISTANT_LIMITS, TOOL_GROUPS,
  type AssistantDraft, type AssistantView, type AssistantsList, type ToolGroupId,
} from '../../shared/assistant-types';
import { OPEN_ASSISTANTS_EVENT, takeAssistantEditRequest } from './open-assistants';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import {
  Button, Callout, Dialog, EmptyState, ErrorState, FieldError, LoadingState, RadioGroup, SectionLabel, SettingRow,
  TextInput, Textarea, Toggle,
} from './ui';
import { plainMessage } from '../utils/ipc-error';
import { ASSISTANTS_CHANGED_EVENT } from '../../shared/assistant-types';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { featureWorks } from '../feature-gate';
import { useScreenOpen } from '../shoot-mode';
import { useUnsavedText } from './assistant-settings/unsaved-text';

const BLANK: AssistantDraft = { name: '', description: '', instructions: '', toolGroups: ALL_TOOL_GROUPS, permissionMode: 'ask' };

/** "Coder copy", then "Coder copy 2": a copy must not open on a name the save would refuse. */
export function copyOf(source: AssistantView, all: readonly AssistantView[]): AssistantDraft {
  const taken = new Set(all.map((a) => a.name.toLowerCase()));
  const base = `${source.name} copy`.slice(0, ASSISTANT_LIMITS.name - 3);
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  const { id: _id, builtin: _builtin, ...rest } = source;
  return { ...rest, name };
}

/** Editing a file needs reading it, so the two switches move together that far. */
export function switchGroup(on: readonly ToolGroupId[], id: ToolGroupId, value: boolean): ToolGroupId[] {
  const next = new Set(on);
  if (value) { next.add(id); if (id === 'change') next.add('read'); }
  else { next.delete(id); if (id === 'read') next.delete('change'); }
  return ALL_TOOL_GROUPS.filter((g) => next.has(g));
}

export default function AssistantStylesSection() {
  // Whether this screen belongs to the device the files are on (a paired phone or browser does not). Not
  // projectWrites: a paired screen has that too, and these two writes stay refused to it.
  const canManage = featureWorks('own-assistants');
  const [list, setList] = useState<AssistantsList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AssistantDraft | null>(null);
  const [askDelete, setAskDelete] = useState(false); // photo-only build: opens straight on the delete question

  const load = useCallback(async () => {
    try {
      const res = await window.claude.assistants.list();
      if (!Array.isArray(res?.assistants)) throw new Error('unexpected response');
      setList(res);
      setLoadError(null);
    } catch (e) {
      setLoadError(plainMessage(e, 'The list did not come back.'));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useOnRemoteReconnect(() => void load());
  useEffect(() => {
    if (!list || !canManage) return;
    const openWanted = () => {
      const name = takeAssistantEditRequest();
      const wanted = list.assistants.find((a) => !a.builtin && a.name === name);
      // A form already open keeps what is typed in it.
      if (wanted) setEditing((current) => current ?? { ...wanted });
    };
    openWanted();
    // Asked while this page is already showing (from the buddy window), nothing remounts it.
    window.addEventListener(OPEN_ASSISTANTS_EVENT, openWanted);
    return () => window.removeEventListener(OPEN_ASSISTANTS_EVENT, openWanted);
  }, [list, canManage]);
  useScreenOpen('settings/assistant/assistants/edit', () => setEditing({ ...BLANK }));
  const first = list?.assistants.find((a) => !a.builtin);
  useScreenOpen('settings/assistant/assistants/delete', () => { setAskDelete(true); setEditing(first ? { ...first } : null); }, undefined, !!first);

  if (loadError && !list) return <ErrorState variant="inline" message={`Couldn't load your assistants: ${loadError}`} onRetry={() => void load()} />;
  if (!list) return <LoadingState what="assistants" variant="inline" />;

  const builtins = list.assistants.filter((a) => a.builtin);
  const own = list.assistants.filter((a) => !a.builtin);

  return (
    <section className="space-y-4">
      <p className="-mt-2 text-2xs text-fg-dim leading-relaxed">
        Give an assistant its own instructions, tools and model, then pick it when you start a chat. Claude Code chats don’t use these.
        {!canManage && ' Add or change them on your computer.'}
      </p>
      {loadError && <ErrorState variant="inline" message={`Couldn't refresh: ${loadError}`} onRetry={() => void load()} />}

      <div className="space-y-2">
        <SectionLabel>Built in</SectionLabel>
        {builtins.map((a) => (
          <SettingRow key={a.id} variant="item" title={a.name} description={a.description}
            control={canManage
              ? <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setEditing(copyOf(a, list.assistants))}>Make a copy</Button>
              : undefined} />
        ))}
      </div>

      <div className="space-y-2">
        <SectionLabel>Yours</SectionLabel>
        {own.length === 0 && <EmptyState message="None of your own yet." variant="inline" />}
        {own.map((a) => (
          <SettingRow key={a.id} variant="item" title={a.name} description={a.description || undefined} truncateTitle
            control={canManage
              ? <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setEditing({ ...a })} aria-label={`Edit ${a.name}`}>Edit</Button>
              : undefined} />
        ))}
        {list.skipped.map((s) => (
          <Callout key={s.file} tone="warning" compact><span className="break-all">{s.file}</span> is not being used. {s.error}</Callout>
        ))}
        {/* A full-width outlined button, the same as "New specialist": bare text did not look clickable. */}
        {canManage && <Button variant="secondary" className="w-full" onClick={() => setEditing({ ...BLANK })}>New assistant</Button>}
      </div>

      {editing && <AssistantForm start={editing} askDelete={askDelete} onClose={() => { setEditing(null); setAskDelete(false); }}
        onChanged={() => { setEditing(null); setAskDelete(false); window.dispatchEvent(new Event(ASSISTANTS_CHANGED_EVENT)); void load(); }} />}
    </section>
  );
}

function AssistantForm({ start, askDelete, onClose, onChanged }: { start: AssistantDraft; askDelete: boolean; onClose: () => void; onChanged: () => void }) {
  const [draft, setDraft] = useState<AssistantDraft>(start);
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<{ field: 'name' | 'instructions'; text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'delete' | 'discard' | null>(askDelete ? 'delete' : null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // The form scrolls, so an error can land out of sight: bring its field to the person.
  useEffect(() => {
    if (!fieldError) return;
    const field = document.getElementById(`assistant-${fieldError.field}`);
    field?.focus({ preventScroll: true });
    field?.parentElement?.scrollIntoView?.({ block: 'nearest' });
  }, [fieldError]);

  const set = (patch: Partial<AssistantDraft>) => { setDraft((d) => ({ ...d, ...patch })); setSaveError(null); };

  // Typed instructions are easy to lose to a stray click outside, or to a link that leaves the page.
  const changed = JSON.stringify(draft) !== JSON.stringify(start);
  useUnsavedText(changed);
  const close = () => { if (changed) setConfirm('discard'); else onClose(); };

  const save = async () => {
    setBusy(true);
    setFieldError(null);
    setSaveError(null);
    try {
      const res = await window.claude.assistants.save(draft);
      if (res.ok) { onChanged(); return; }
      if (res.field) setFieldError({ field: res.field, text: res.error });
      else setSaveError(res.error);
    } catch (e) {
      setSaveError(plainMessage(e, 'The file was not written.'));
    }
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    setDeleteError(null);
    try {
      const res = await window.claude.assistants.remove(start.id!);
      if (res.ok) { onChanged(); return; }
      setDeleteError(res.error);
    } catch (e) {
      setDeleteError(plainMessage(e, 'The file was not moved.'));
    }
    setBusy(false);
  };

  const choice: ModelChoice | null = draft.defaultModel ? { runtime: 'native', ...draft.defaultModel } : null;
  const label = 'text-xs font-medium text-fg-muted mb-1 block';

  return (
    <>
      <Dialog
        screen="settings/assistant/assistants/edit"
        open
        onClose={close}
        busy={busy}
        size="document"
        title={start.id ? 'Edit assistant' : 'New assistant'}
        footer={(
          <div className="flex items-center gap-2">
            {start.id && <Button variant="danger-outline" size="md" onClick={() => setConfirm('delete')} disabled={busy}>Delete</Button>}
            <div className="flex-1" />
            <Button variant="secondary" size="md" onClick={close} disabled={busy}>Cancel</Button>
            <Button size="md" onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        )}
      >
        <div>
          <label className={label} htmlFor="assistant-name">Name</label>
          <TextInput id="assistant-name" className="w-full" value={draft.name} maxLength={ASSISTANT_LIMITS.name}
            aria-invalid={fieldError?.field === 'name'} placeholder="Study helper"
            onChange={(e) => { set({ name: e.target.value }); setFieldError(null); }} />
          {fieldError?.field === 'name' && <FieldError as="p" className="mt-1">{fieldError.text}</FieldError>}
        </div>
        <div>
          <label className={label} htmlFor="assistant-description">One-line description</label>
          <TextInput id="assistant-description" className="w-full" value={draft.description} maxLength={ASSISTANT_LIMITS.description}
            placeholder="Shown when you start a chat" onChange={(e) => set({ description: e.target.value })} />
        </div>
        <div>
          <label className={label} htmlFor="assistant-instructions">Instructions</label>
          <Textarea id="assistant-instructions" className="w-full" rows={9} resizable value={draft.instructions}
            maxLength={ASSISTANT_LIMITS.instructions} aria-invalid={fieldError?.field === 'instructions'}
            placeholder="What should it help with, and how?"
            onChange={(e) => { set({ instructions: e.target.value }); setFieldError(null); }} />
          {fieldError?.field === 'instructions' && <FieldError as="p" className="mt-1">{fieldError.text}</FieldError>}
          <p className="text-3xs text-fg-muted mt-1">The app’s own safety and permission rules always apply too.</p>
        </div>

        <div className="space-y-2">
          <SectionLabel>What it can use</SectionLabel>
          {TOOL_GROUPS.map((g) => (
            <SettingRow key={g.id} variant="item" title={g.label} description={g.hint}
              control={<Toggle aria-label={g.label} checked={draft.toolGroups.includes(g.id)}
                onChange={(on) => set({ toolGroups: switchGroup(draft.toolGroups, g.id, on) })} />} />
          ))}
        </div>

        <div className="space-y-2">
          <SectionLabel>Starts in</SectionLabel>
          <RadioGroup aria-label="Starts in" options={['ask', 'auto-edit']} value={draft.permissionMode}
            onChange={(v) => set({ permissionMode: v === 'auto-edit' ? 'auto-edit' : 'ask' })}>
            <div className="space-y-2">
              {([['ask', 'Ask first', 'Asks before changing files or running commands'], ['auto-edit', 'Auto edit', 'Edits files without asking, still asks before commands']] as const).map(([id, title, hint]) => (
                <SettingRow key={id} variant="item" title={title} description={hint} selected={draft.permissionMode === id}
                  radioTabIndex={draft.permissionMode === id ? 0 : -1} onSelect={() => set({ permissionMode: id })} />
              ))}
            </div>
          </RadioGroup>
        </div>

        <div>
          <span className={label}>Model (optional)</span>
          <ModelPicker value={choice} includeClaude={false} runsOn="host" triggerClassName="" emptyLabel="Whatever you last used"
            onSelect={(c) => { if ('providerId' in c) set({ defaultModel: { providerId: c.providerId, modelId: c.modelId } }); }}
            onClear={() => set({ defaultModel: undefined })} />
        </div>

        {start.id && <p className="text-3xs text-fg-muted">Changes apply to chats you start from now on.</p>}
        {saveError && <ErrorState variant="inline" message={`Couldn't save: ${saveError}`} onRetry={() => void save()} />}
      </Dialog>

      {confirm === 'delete' && (
        <Dialog screen="settings/assistant/assistants/delete" open layer={3} destructive size="prompt" busy={busy}
          title="Delete this assistant?" onClose={() => { setConfirm(null); setDeleteError(null); }}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="md" onClick={() => { setConfirm(null); setDeleteError(null); }} disabled={busy}>Keep</Button>
              <Button variant="danger" size="md" onClick={() => void remove()} disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</Button>
            </div>
          )}>
          <p className="text-xs text-fg-2">“{start.name}” moves to the trash. Chats that used it carry on as the built-in Assistant, which has every tool.</p>
          {deleteError && <ErrorState variant="inline" message={`Couldn't delete: ${deleteError}`} onRetry={() => void remove()} />}
        </Dialog>
      )}
      {confirm === 'discard' && (
        <Dialog noScreen="opens over the assistant form when closing it with unsaved changes" open layer={3} size="prompt"
          title="Discard your changes?" onClose={() => setConfirm(null)}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="md" onClick={() => setConfirm(null)}>Keep editing</Button>
              <Button variant="danger" size="md" onClick={onClose}>Discard</Button>
            </div>
          )}>
          <p className="text-xs text-fg-2">What you typed here has not been saved.</p>
        </Dialog>
      )}
    </>
  );
}
