import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SpecialistDefinitionView, DelegatedModelsView, SpecialistDraft, SpecialistsListResult } from '../../shared/types';
import SpecialistEditor, { NEW_DRAFT, type EditorTarget } from './SpecialistEditor';
import { deviceNoun } from '../platform';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import { useUnsavedText } from './assistant-settings/unsaved-text';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, EmptyState, ErrorState, FieldError, LoadingState, Pill, SectionLabel } from './ui';
import type { ExplainerSection } from './SettingsExplainer';
import { refreshSpecialistRoster, reloadSpecialistRosters, useSpecialistRoster, provenanceWithinGroup, NOT_IMPLEMENTED_ON_MOBILE } from '../hooks/useSpecialists';
import { AUTOMATIC_SPECIALIST_MODEL_COPY, SPECIALIST_DEFAULTS_CHANGED_EVENT } from './SpecialistModelUnavailable';
import { AUTOMATIC_DELEGATED_MODELS } from '../../shared/delegated-model-defaults';
import { useAvailabilityData } from './model/availability';
import { getCapabilities } from '../platform';

// Settings → Specialists: the model tiers the assistant may hire onto (an explicit choice
// overrides globally; else a reviewed model matching the chat's provider) and the roster, with
// any narrowing the loader applied shown as a warning, never a silent edit. The computer's own window
// also creates, edits and deletes your own specialists (SpecialistEditor).

// A project's .claude/agents and ~/.claude/agents share source 'claude-code' (`path` differs).
const SOURCE_LABEL: Record<SpecialistDefinitionView['source'], string> = {
  builtin: 'Built in',
  personal: 'Your specialists',
  'claude-code': 'Claude Code agents',
};

const SOURCE_ORDER: SpecialistDefinitionView['source'][] = ['builtin', 'personal', 'claude-code'];

function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export const SPECIALISTS_EXPLAINER_INTRO =
  'Specialists are other workers your assistant can hire for a piece of work — a search, a review, an edit — while it keeps talking to you. Each one runs on its own with only the tools its job needs.';

export const SPECIALISTS_EXPLAINER_SECTIONS: ExplainerSection[] = [
  {
    heading: 'The two model choices',
    paragraphs: [
      'When your assistant hires a specialist it can ask for the Budget model (fast and efficient for searching and reading) or the Frontier model (stronger for code reviews and judgment calls). If one is not set, YouCoded chooses a reviewed model in ChatGPT and OpenRouter chats. With any other provider, the specialist will not start until you choose one here.',
      'A model you choose here overrides the automatic choice for every provider. If the reviewed model is unavailable, the specialist does not start and its card brings you back here. The assistant may name a specific model only when you ask it to.',
    ],
  },
  {
    heading: 'Where specialists come from',
    bullets: [
      { term: 'Built in', text: 'Explorer, Researcher, Reviewer and Worker ship with the app.' },
      { term: 'Your specialists', text: 'The ones you create here. Each is a file in your specialists folder, and a file you add there appears here too.' },
      { term: 'Claude Code agents', text: 'Files in a project’s own .claude/agents folder, or in your ~/.claude/agents folder. Those use Claude Code’s tool names, which are translated; anything that does not translate is removed and listed as a warning.' },
    ],
  },
  {
    heading: 'Read-only vs can edit',
    paragraphs: [
      // Deleting is separate because a read-only helper cannot delete.
      "A read-only specialist can look at files and search the web, but can't change anything or run commands. A specialist that can edit is limited to the folder it was hired for. Either way, secrets and anything outside that folder still ask you — and for specialists that can edit, so does deleting things. Approving a hire is what grants this; the card in the chat says exactly what before you say yes.",
    ],
  },
];

type OpenForm = { target: EditorTarget; draft: SpecialistDraft | null; start: SpecialistDraft | null };
const isDirty = (f: OpenForm) => !!f.draft && JSON.stringify(f.draft) !== JSON.stringify(f.start);
// An unsaved form outlives the page: clicking outside the window, switching pages or reading the (i) page must not
// throw away what was typed. Memory only.
let keptForm: OpenForm | null = null;

/** "Discard" from outside the form (a link that leaves this page) means discard. */
export function forgetSpecialistForm(): void { keptForm = null; }

export default function SpecialistsSection({ cwd }: {
  /** Active chat's working folder; without it the roster omits project .claude/agents. */
  cwd?: string;
}) {
  // The hook creates the personal folder so Open Folder works before any specialist is saved,
  // and so only one specialists:list call runs.
  const roster = useSpecialistRoster(cwd, { ensurePersonalFolder: true });
  const [tiers, setTiers] = useState<DelegatedModelsView | null>(null);
  // No connected provider has a default: an unset tier will not start anywhere.
  const ready = useAvailabilityData().providers.filter((p) => p.ready && p.enabled !== false);
  const needsModel = ready.length > 0 && !ready.some((p) => AUTOMATIC_DELEGATED_MODELS[p.id]);
  // Separate states: a load failure replaces the rows; a write failure keeps and reverts them.
  const [tierLoadError, setTierLoadError] = useState<string | null>(null);
  const [tierWriteError, setTierWriteError] = useState<string | null>(null);
  // getDelegatedModels can report not-on-mobile independently of the roster.
  const [tiersUnavailable, setTiersUnavailable] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const folders = roster.status === 'ready' ? roster.result.folders : undefined;
  // Held here, not in the form, so a Refresh that redraws the list cannot lose what was typed.
  const [editor, setEditor] = useState<OpenForm | null>(() => keptForm);
  useUnsavedText(!!editor && isDirty(editor));
  useEffect(() => { keptForm = editor && isDirty(editor) ? editor : null; }, [editor]);
  // The one just created: scrolled to and marked, so saving visibly did something.
  const [added, setAdded] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ id: string; busy: boolean; error: string | null } | null>(null);
  // The same test as Open folder: only the computer's own window writes these files.
  const canEdit = !!getCapabilities().openInOs;

  const open = (target: EditorTarget) => {
    setRemoving(null);
    setAdded(null);
    const draft = target.kind === 'new' ? NEW_DRAFT : null;
    setEditor({ target, draft, start: draft });
  };
  const remove = async (id: string) => {
    setRemoving({ id, busy: true, error: null });
    try {
      const res = await window.claude.specialists.delete(id, cwd);
      if (!res.ok) { setRemoving({ id, busy: false, error: res.error }); return; }
      await reloadSpecialistRosters();
      setRemoving(null);
    } catch (e) {
      setRemoving({ id, busy: false, error: (e as Error).message });
    }
  };
  const editorCard = editor && (
    <SpecialistEditor
      // A different target is a different form.
      key={`${editor.target.kind}-${editor.target.source?.id ?? ''}`}
      target={editor.target}
      draft={editor.draft}
      dirty={isDirty(editor)}
      cwd={cwd}
      // A read or save that lands after its form was closed must not touch the one open now.
      onDraft={(draft) => setEditor((e) => e && e.target === editor.target ? { ...e, draft, start: e.start ?? draft } : e)}
      onSaved={(id) => {
        // Directly too: the window can be closed while Saving, and a saved form must not come back as unsaved.
        keptForm = null;
        if (editor.target.kind !== 'edit') setAdded(id);
        setEditor((e) => e?.target === editor.target ? null : e);
      }}
      onClose={() => setEditor((e) => e?.target === editor.target ? null : e)}
    />
  );

  // shell.openPath resolves with an error STRING on failure; show it.
  const openFolder = useCallback(() => {
    if (!folders) return;
    setFolderError(null);
    void window.claude.shell.openPath(folders.personal).then(result => {
      if (result) setFolderError(result);
    });
  }, [folders]);

  const loadTiers = useCallback(async () => {
    try {
      const t = await window.claude.specialists.getDelegatedModels();
      if (t && typeof t === 'object' && 'budget' in t) {
        setTiers(t as DelegatedModelsView);
        setTierLoadError(null);
        return;
      }
      // A not-on-mobile reply is also an object without 'budget'.
      const err = t && typeof t === 'object' ? (t as { error?: unknown }).error : undefined;
      if (err === NOT_IMPLEMENTED_ON_MOBILE) { setTiersUnavailable(true); return; }
      // Never fall back to nulls: that reads as "Not set".
      setTierLoadError(typeof err === 'string' ? err : 'Could not load the model settings — unexpected response.');
    } catch (e) {
      // Same for a throw.
      setTierLoadError((e as Error).message);
    }
  }, []);
  useEffect(() => { void loadTiers(); }, [loadTiers]);

  const setTier = async (tier: 'budget' | 'frontier', choice: ModelChoice | null) => {
    if (choice && choice.runtime !== 'native') return; // specialists run natively
    const binding = choice ? { providerId: choice.providerId, modelId: choice.modelId, label: choice.modelId } : null;
    const prev = tiers;
    // Optimistic; revert if refused.
    setTiers(t => t ? { ...t, [tier]: binding } : t);
    setTierWriteError(null);
    try {
      const res = await window.claude.specialists.setDelegatedModel(tier, binding);
      if (res && res.ok === false) { setTiers(prev); setTierWriteError(`Couldn’t save the ${tier} model. ${res.error ?? ''}`.trim()); return; }
      await loadTiers();
      if (binding) {
        // Announce after persistence so the failed Task card offers a retry.
        window.dispatchEvent(new CustomEvent(SPECIALIST_DEFAULTS_CHANGED_EVENT, { detail: { tier } }));
      }
    } catch (e) { setTiers(prev); setTierWriteError((e as Error).message); }
  };

  // Unsupported here (a phone) must not look like "no specialists". After all hooks.
  if (roster.status === 'unavailable' || tiersUnavailable) {
    return (
      // 16px between groups.
      <section className="space-y-4">
        <EmptyState message="Specialists run on the desktop app. Open settings there to add or edit them." />
      </section>
    );
  }

  const definitions = roster.status === 'ready' ? roster.result.definitions : [];
  const skipped = roster.status === 'ready' ? roster.result.skipped : [];

  const bySource = new Map<SpecialistDefinitionView['source'], SpecialistDefinitionView[]>();
  for (const d of definitions) {
    const arr = bySource.get(d.source) ?? [];
    arr.push(d);
    bySource.set(d.source, arr);
  }
  const skippedBySource = new Map<'personal' | 'claude-code', typeof skipped>();
  for (const s of skipped) {
    const arr = skippedBySource.get(s.source) ?? [];
    arr.push(s);
    skippedBySource.set(s.source, arr);
  }
  const skippedFor = (src: SpecialistDefinitionView['source']) =>
    src === 'builtin' ? [] : (skippedBySource.get(src) ?? []);
  const warningCount = definitions.reduce((n, d) => n + d.warnings.length, 0);
  // New and copy open under the list; an edit opens in its row, or under the list if a Refresh no longer
  // finds that file, so the form (and the typed text) can never be open but invisible.
  const editorBelow = !!editor && (editor.target.kind !== 'edit'
    || (roster.status === 'ready' && !definitions.some(d => d.source === 'personal' && d.id === editor.target.source?.id)));

  return (
    // 16px between groups.
    <section className="space-y-4">
      {/* ── 1. Models for specialists ─────────────────────────────────────── */}
      {/* -mt-2: the heading's own intro sits 8px under it. */}
      <p className="-mt-2 text-2xs text-fg-dim leading-relaxed">
        Your assistant can use “specialists” to help with some tasks. Choose here which ones it can use. Press the (i) above to learn more. They work in chats with the built-in assistant, not Claude Code. Assistants you chat with yourself are under Your assistants.
      </p>

      <div>
        <SectionLabel className="mb-2">Specialist models</SectionLabel>
        <div className={CARD_LEVEL_1}>
          {tierLoadError ? (
            <div className="p-2.5">
              <ErrorState mode="recoverable" message={tierLoadError} onRetry={() => void loadTiers()} variant="inline" />
            </div>
          ) : (
            <>
              {/* No full-width lines inside a card. */}
              <div className="p-3 space-y-3">
                <TierRow
                  tier="budget"
                  title="Budget"
                  hint="(best for searching, reading, and summarizing)"
                  value={tiers?.budget ?? null}
                  loaded={tiers !== null}
                  needsModel={needsModel}
                  onPick={(c) => setTier('budget', c)}
                  onClear={() => setTier('budget', null)}
                />
                <TierRow
                  tier="frontier"
                  title="Frontier"
                  hint="(best for nuanced tasks, code reviews, and judgment calls)"
                  value={tiers?.frontier ?? null}
                  loaded={tiers !== null}
                  needsModel={needsModel}
                  onPick={(c) => setTier('frontier', c)}
                  onClear={() => setTier('frontier', null)}
                />
              </div>
              {/* FieldError (announced to screen readers), beside its picker. */}
              {tierWriteError && (
                <div className="px-3 py-2">
                  <FieldError>{tierWriteError}</FieldError>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* ── 2. The roster ─────────────────────────────────────────────────── */}
      <div>
        {/* Count as a faint number; warnings as a tinted pill. */}
        <div className="mb-2 flex items-center gap-2" data-centres-agree="label and warnings">
          <SectionLabel>
            Available specialists
            {roster.status === 'ready' && <span className="ml-1.5 text-3xs font-normal text-fg-dim">{definitions.length}</span>}
          </SectionLabel>
          {warningCount > 0 && <Pill tone="warning">{warningCount} warning{warningCount === 1 ? '' : 's'}</Pill>}
        </div>
        {/* No full-width lines inside the card. */}
        <div className={`${CARD_LEVEL_1} space-y-2 py-1`}>
          {roster.status === 'loading' ? (
            <div className="px-3 py-3">
              <LoadingState what="specialists" variant="inline" />
            </div>
          ) : roster.status === 'failed' ? (
            <div className="p-2.5">
              <ErrorState mode="recoverable" message={roster.error} onRetry={() => void refreshSpecialistRoster(cwd)} variant="inline" />
            </div>
          ) : definitions.length === 0 && skipped.length === 0 ? (
            <div className="p-2.5">
              <EmptyState message="No specialists found — even the built-ins are missing, which is a bug worth reporting." variant="inline" />
            </div>
          ) : (
            <div className="space-y-2">
              {SOURCE_ORDER.filter(src => bySource.has(src) || skippedFor(src).length > 0).map(src => (
                <div key={src}>
                  {/* Padding on the wrapper: SectionLabel owns only margin (design-lint no-restyle). */}
                  <div className="px-3 pt-2 pb-1">
                    <SectionLabel>{SOURCE_LABEL[src]}</SectionLabel>
                  </div>
                  <ul className="pb-1">
                    {(bySource.get(src) ?? []).map(d => {
                      const key = `${d.source}-${d.id}`;
                      if (editor?.target.kind === 'edit' && editor.target.source?.id === d.id && d.source === 'personal') {
                        return <li key={key} className="px-2 py-1">{editorCard}</li>;
                      }
                      // One form at a time: a second would throw away what is typed in the first.
                      const idle = !editor;
                      const confirming = d.source === 'personal' && removing?.id === d.id ? removing : null;
                      const actions = !canEdit ? null : d.source === 'builtin' ? (
                        <Button size="sm" variant="ghost" disabled={!idle} onClick={() => open({ kind: 'copy', source: d })}>Make a copy</Button>
                      ) : d.source === 'personal' && !confirming ? (
                        <>
                          <Button size="sm" variant="secondary" disabled={!idle} onClick={() => open({ kind: 'edit', source: d })}>Edit</Button>
                          <Button size="sm" variant="danger-outline" disabled={!idle} onClick={() => setRemoving({ id: d.id, busy: false, error: null })}>Delete</Button>
                        </>
                      ) : null;
                      return (
                        <RosterRow key={key} d={d} folders={folders} actions={actions} added={d.source === 'personal' && d.id === added}>
                          {confirming && (
                            <ConfirmDelete
                              name={d.displayName}
                              busy={confirming.busy}
                              error={confirming.error}
                              onCancel={() => setRemoving(null)}
                              onConfirm={() => void remove(d.id)}
                            />
                          )}
                        </RosterRow>
                      );
                    })}
                    {skippedFor(src).map(s => <SkippedRow key={s.path} s={s} />)}
                  </ul>
                </div>
              ))}
            </div>
          )}
          <div className="px-2 py-1.5 flex items-center justify-between gap-2">
            {/* Footer copy. */}
            <span className="text-3xs text-fg-muted px-1">Files are re-read each time you send a message; Refresh to re-read now.</span>
            <div className="flex items-center gap-1 shrink-0">
              <Button size="sm" variant="ghost" onClick={() => void refreshSpecialistRoster(cwd)}>Refresh</Button>
              {/* shell.openPath does nothing off the computer's own window. */}
              {getCapabilities().openInOs && <Button
                size="sm"
                variant="ghost"
                disabled={!folders}
                title={folders ? undefined : 'Not available until the specialists folder has been read'}
                onClick={openFolder}
              >
                Open folder
              </Button>}
            </div>
          </div>
          {folderError && (
            <div className="p-2.5">
              <ErrorState mode="recoverable" message={folderError} onRetry={openFolder} variant="inline" />
            </div>
          )}
        </div>
        <div className="mt-2">
          {!canEdit ? (
            <p className="px-1 text-2xs text-fg-muted">Add or edit specialists on the desktop app.</p>
          ) : editorBelow ? editorCard : (
            <Button variant="secondary" className="w-full" disabled={!!editor || roster.status !== 'ready'} onClick={() => open({ kind: 'new' })}>
              New specialist
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

function ConfirmDelete({ name, busy, error, onCancel, onConfirm }: {
  name: string; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <div className={`${CARD_LEVEL_2} mt-1.5 space-y-2 rounded-lg p-3`}>
      <p className="text-2xs text-fg-dim leading-relaxed">Delete {name}? Its file moves to this {deviceNoun()}’s trash.</p>
      {error && <ErrorState mode="recoverable" message={error} onRetry={onConfirm} variant="inline" />}
      <div className="flex gap-2">
        <Button variant="secondary" onClick={onCancel} disabled={busy} className="flex-1">Cancel</Button>
        <Button variant="danger" onClick={onConfirm} disabled={busy} className="flex-1">
          {busy ? 'Deleting…' : 'Delete specialist'}
        </Button>
      </div>
    </div>
  );
}

function TierRow({ tier, title, hint, value, loaded, needsModel, onPick, onClear }: {
  tier: 'budget' | 'frontier';
  title: string;
  hint: string;
  value: DelegatedModelsView['budget'];
  loaded: boolean;
  needsModel: boolean;
  onPick: (c: ModelChoice) => void;
  onClear: () => void;
}) {
  const choice: ModelChoice | null = value ? { runtime: 'native', providerId: value.providerId, modelId: value.modelId } : null;
  // Stacked: the dialog is too narrow for side by side.
  return (
    // No padding of its own: the card pads once.
    <div className="space-y-1.5" data-testid={`tier-row-${tier}`}>
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="text-xs font-medium text-fg-2">{title}</span>
        <span className="text-2xs text-fg-muted">{hint}</span>
      </div>
      <div className="space-y-1.5">
        <ModelPicker
          value={choice}
          onSelect={onPick}
          includeClaude={false}
        runsOn="host" // the tier model is run by the computer
          emptyLabel={!loaded ? 'Loading models…' : needsModel ? 'No Selection – A model is needed' : AUTOMATIC_SPECIALIST_MODEL_COPY}
          // Nested-control default trigger.
          triggerClassName=""
          // "No selection" (the picker's first row) clears the tier.
          onClear={onClear}
        />
        {!loaded && (
          <div className="text-2xs"><LoadingState what={`the ${tier} model`} variant="inline" /></div>
        )}
      </div>
    </div>
  );
}

function RosterRow({ d, folders, actions, added, children }: {
  d: SpecialistDefinitionView;
  added?: boolean;
  folders?: SpecialistsListResult['folders'];
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const canShell = d.allowedTools.includes('Bash');
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (added) ref.current?.scrollIntoView?.({ block: 'center' }); }, [added]);
  return (
    <li
      ref={ref}
      className={`px-3 py-1.5 ${d.offered ? '' : 'opacity-50'} ${added ? 'bg-accent/10' : ''}`}
      data-testid={`specialist-row-${d.id}`}
    >
      {/* Narrow screens put the buttons on their own line rather than squeezing the description. */}
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
      <button type="button" onClick={() => setOpen(v => !v)} className="flex-1 min-w-48 text-left rounded-md px-1 -mx-1 state-layer" aria-expanded={open}>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-medium text-fg-2">{d.displayName}</span>
          {/* Both capabilities share one tint; only real warnings are amber. */}
          <Pill tone="info">
            {d.charter === 'read-write' ? (canShell ? 'Can edit & run commands' : 'Can edit files') : 'Read-only'}
          </Pill>
          {d.modelPreference && d.modelPreference !== 'parent' && (
            <Pill tone="info">Prefers {d.modelPreference}</Pill>
          )}
          {d.warnings.length > 0 && (
            <Pill tone="warning">{d.warnings.length} warning{d.warnings.length === 1 ? '' : 's'}</Pill>
          )}
        </div>
        {/* Where the definition came from; nothing if the group heading says it. */}
        {provenanceWithinGroup(d, folders) && (
          <div className="text-2xs text-fg-muted">{provenanceWithinGroup(d, folders)}</div>
        )}
        {/* The author's full text, not the clamped one the assistant gets. */}
        <div className="text-2xs text-fg-dim leading-relaxed">{d.fullDescription ?? d.description}</div>
      </button>
      {actions && <div className="ml-auto shrink-0 flex items-center gap-1.5">{actions}</div>}
      </div>
      {added && d.offered && <p className="mt-1 text-2xs text-fg-2" role="status">Added. Ask your assistant to use {d.displayName}.</p>}
      {children}
      {open && (
        <div className="mt-1 pl-2 border-l-2 border-edge-dim space-y-1 text-2xs">
          <div className="text-fg-muted">Tools: <span className="text-fg-dim">{d.allowedTools.join(', ')}</span></div>
          {d.path && <div className="text-fg-muted">File: <span className="font-mono text-fg-dim break-all">{d.path}</span></div>}
        </div>
      )}
      {/* Closed shows the first warning, open all. */}
      {d.warnings.length > 0 && (
        <Callout tone="warning" className="mt-1.5">
          {open
            ? <ul className="space-y-0.5">{d.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            : d.warnings[0]}
        </Callout>
      )}
    </li>
  );
}

/** A file the loader could not load (parse error or duplicate id; first wins), so the user can
 *  see why. */
function SkippedRow({ s }: { s: { path: string; source: 'personal' | 'claude-code'; error: string } }) {
  return (
    <li className="px-3 py-1.5 opacity-50" data-testid={`specialist-skipped-${basename(s.path)}`}>
      <div className="text-xs font-medium text-fg-2 font-mono truncate">{basename(s.path)}</div>
      {/* Warnings use the tinted Callout. */}
      <Callout tone="warning" className="mt-1">{s.error} — not offered to the assistant.</Callout>
    </li>
  );
}
