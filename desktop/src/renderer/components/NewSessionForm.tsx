// Owns a new-chat form: choices, model → create, fields. Hosts keep their buttons and what
// follows Create.
import { useCallback, useEffect, useRef, useState } from 'react';
import { getCapabilities } from '../platform';
import { TerminalStartWith } from './TerminalStartWith';
import FolderSwitcher from './FolderSwitcher';
import { FieldError, Toggle } from './ui';
import { SkipPermissionsCaption } from './SkipPermissionsCaption';
import { SkipPermissionsInfoTooltip } from './SkipPermissionsInfoTooltip';
import { useFirstTimeGate, type FirstTimeGateOptions } from './FirstTimeWarning';
import { isSmallModel } from './first-time-warnings';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import {
  NativeExtras, defaultRuntime, loadLastBinding, persistLastBinding, useNativeBinding, usePreset,
  type Binding, type PresetId, type Runtime,
} from './RuntimeBinding';
import { useClaudeStatus, type CatalogRow, type ProviderRow } from './model/availability';
import { claudeUnavailableReason } from '../../shared/claude-account-types';
import { useNetworkOnline } from '../hooks/useNetworkOnline';
import { ClaudeCannotStart } from './ClaudeCannotStart';

/** What a form with no saved default opens on when Claude cannot answer: the model last used, if it can run now.
 *  Offline only a model on this computer can, so its first one stands in. Null: stay as it is and say why. */
function fallbackBinding(providers: ProviderRow[], catalog: CatalogRow[], last: Binding | null, offline: boolean): Binding | null {
  const usable = providers.filter((p) => p.ready && (!offline || p.type === 'local-engine'));
  if (last && usable.some((p) => p.id === last.providerId) && catalog.some((m) => m.providerId === last.providerId && m.id === last.modelId)) return last;
  if (!offline) return null; // never a model nobody chose
  const local = catalog.find((m) => usable.some((p) => p.id === m.providerId));
  return local ? { providerId: local.providerId, modelId: local.id } : null;
}

/** The saved defaults a form opens on. */
export interface NewSessionStart {
  cwd: string;
  /** The Settings unlock: it shows the Skip permissions switch, which always starts off. */
  skipPermissions?: boolean;
  model?: string;
  startModel?: ModelChoice;
}

/** What Create was pressed for. */
export interface NewSessionPick {
  binding: Binding | undefined;
  preset: PresetId | undefined;
  skipPermissions: boolean;
  /** Claude alias, Antigravity's model id (undefined = its default), or a terminal's program (undefined = none). */
  model: string | undefined;
}

export function useNewSessionForm({ active, warning }: { active: boolean; warning?: FirstTimeGateOptions }) {
  const [cwd, setCwd] = useState('');
  const [skipSwitch, setDangerous] = useState(false);
  const [skipUnlocked, setSkipUnlocked] = useState(false);
  // Off whenever the unlock is off, whatever the hidden switch last said.
  const dangerous = skipUnlocked && skipSwitch;
  // Terminal only: the program it starts with ('' = none).
  const [startWith, setStartWith] = useState('');
  const [model, setModel] = useState<string>('sonnet');
  // Separate from the Claude alias so neither leaks into the other's create.
  const [agyModel, setAgyModel] = useState<string | undefined>(undefined);
  const [runtime, setRuntime] = useState<Runtime>(() => defaultRuntime());
  const [missingPath, setMissingPath] = useState<string | null>(null);
  // A new chat there is refused (never moved to Home by itself). A terminal is not: it opens in Home.
  const folderMissing = !!cwd && missingPath === cwd && runtime !== 'shell';
  const [binding, setBinding] = useState<Binding | null>(() => loadLastBinding());
  const nb = useNativeBinding({ active, runtime, binding, setBinding });
  const { preset, setPreset } = usePreset({ active, cwd });
  const { status: claudeStatus, refresh: recheckClaude } = useClaudeStatus();
  /** Why the Claude choice on screen cannot start, or null. */
  const claudeBlocked = runtime === 'claude' ? claudeUnavailableReason(claudeStatus) : null;
  // The status was read when the form was built: someone may have signed in since.
  useEffect(() => {
    if (active && claudeStatus && claudeStatus.state !== 'signed-in') recheckClaude();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // With no saved default, the form does not open on a Claude that cannot answer (signed out, or no internet)
  // when another model has already worked here. A saved or picked choice is never swapped.
  const online = useNetworkOnline();
  const [unchosen, setUnchosen] = useState(false);
  const choseHere = useRef(false);
  const stoodIn = useRef(false);
  useEffect(() => {
    if (!active || !unchosen || choseHere.current || runtime !== 'claude' || (online && !claudeBlocked)) return;
    if (!getCapabilities().nativeSessions) return;
    let live = true;
    void (async () => {
      try {
        const [list, cat] = await Promise.all([window.claude.providers.list(), window.claude.providers.catalog()]);
        if (!live || choseHere.current) return;
        const next = fallbackBinding(list as ProviderRow[], cat as CatalogRow[], loadLastBinding(), !online);
        if (!next) return;
        stoodIn.current = true;
        setRuntime('native');
        setBinding(next);
      } catch { /* benign: the form stays on Claude and says why it cannot start */ }
    })();
    return () => { live = false; };
  }, [active, unchosen, runtime, online, claudeBlocked]);
  const { gate: gateSkip, dialog: skipDialog } = useFirstTimeGate('skip-permissions', warning);
  const { gate: gateSmallModel, dialog: smallModelDialog } = useFirstTimeGate('small-model', warning);

  // The picker speaks ModelChoice; create needs runtime plus alias or binding. Derived.
  const modelChoice: ModelChoice | null = runtime === 'antigravity'
    ? { runtime: 'antigravity', ...(agyModel ? { modelId: agyModel } : {}) }
    // A terminal is not a model: the list marks it itself.
    : runtime === 'shell'
      ? null
      : runtime === 'native'
      ? (nb.effectiveBinding
          ? { runtime: 'native', providerId: nb.effectiveBinding.providerId, modelId: nb.effectiveBinding.modelId }
          : null)
      : { runtime: 'claude', alias: model };

  // Stable: only setters.
  const applyModelChoice = useCallback((c: ModelChoice) => {
    choseHere.current = true;
    stoodIn.current = false;
    if (c.runtime === 'claude') {
      setRuntime('claude');
      setModel(c.alias);
    } else if (c.runtime === 'antigravity') {
      setRuntime('antigravity');
      setAgyModel(c.modelId);
    } else {
      setRuntime('native');
      setBinding({ providerId: c.providerId, modelId: c.modelId });
    }
  }, []);

  /** Open on saved defaults. `model` is only ever a Claude alias. */
  const load = useCallback((start: NewSessionStart) => {
    setCwd(start.cwd);
    setSkipUnlocked(start.skipPermissions === true);
    setDangerous(false);
    setStartWith('');
    setModel(start.model || 'sonnet');
    // A stand-in lasts one opening.
    if (stoodIn.current) setRuntime(defaultRuntime());
    stoodIn.current = false;
    if (start.startModel) applyModelChoice(start.startModel);
    choseHere.current = false;
    setUnchosen(!start.startModel);
  }, [applyModelChoice]);

  /** Run `proceed` with the choices, after the small-model explainer if needed. `agyGate` is the
   *  host's Antigravity notice, asked before the form closes. */
  const create = (proceed: (pick: NewSessionPick) => void, agyGate?: (go: () => void) => void) => {
    const picked = runtime === 'native' ? nb.effectiveBinding : null;
    if (folderMissing || (runtime === 'native' && !picked) || claudeBlocked) return; // Create is disabled for these too
    const go = () => {
      // Remembered only once the create goes ahead.
      if (picked) persistLastBinding(picked);
      proceed({
        binding: picked ?? undefined,
        preset: runtime === 'native' ? preset : undefined,
        // Claude Code only: don't carry an earlier pick.
        skipPermissions: runtime === 'claude' ? dangerous : false,
        model: runtime === 'antigravity' ? agyModel : runtime === 'shell' ? startWith || undefined : model,
      });
    };
    // The catalog row gives the label and, for local models, the size.
    const row = picked ? nb.modelCatalog.find((m) => m.providerId === picked.providerId && m.id === picked.modelId) : undefined;
    const small = runtime !== 'antigravity' && runtime !== 'shell' && isSmallModel({
      modelId: picked ? picked.modelId : model,
      modelLabel: row?.label,
      localSizeBytes: (row as { local?: { sizeBytes?: number } } | undefined)?.local?.sizeBytes,
    });
    if (small) gateSmallModel(go);
    else if (runtime === 'antigravity' && agyGate) agyGate(go);
    else go();
  };

  return {
    cwd, setCwd, dangerous, setDangerous, skipUnlocked, setSkipUnlocked, model, setModel, agyModel, runtime, setRuntime, setBinding,
    startWith, setStartWith,
    folderMissing, setMissingPath,
    nb, preset, setPreset, modelChoice, applyModelChoice, load, create, gateSkip, gateSmallModel,
    claudeBlocked, recheckClaude,
    createBlocked: nb.nativeCreateBlocked || !!claudeBlocked || folderMissing,
    /** Skip permissions is in force: the Create button says so. */
    willSkip: dangerous && runtime === 'claude',
    /** The two first-time dialogs. Render outside anything a warning hides. */
    warnings: <>{skipDialog}{smallModelDialog}</>,
  };
}

export type NewSessionFormState = ReturnType<typeof useNewSessionForm>;

/** Project folder, model, provider extras and Skip permissions, as rows of the host's own column. */
export function NewSessionFields({ form, includeTerminal = false, onManageProjects, onManageModels }: {
  form: NewSessionFormState;
  /** Off where the chat opened could not show a terminal (the buddy, Make a page). */
  includeTerminal?: boolean;
  /** Omit where there is no Projects screen. */
  onManageProjects?: () => void;
  onManageModels?: () => void;
}) {
  const { nb, runtime } = form;
  return (
    <>
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">Project folder</label>
        <FolderSwitcher value={form.cwd} onChange={form.setCwd} onManageProjects={onManageProjects} onMissing={form.setMissingPath} />
        {form.folderMissing && <FieldError as="p" className="mt-1">This folder is missing. Pick another folder.</FieldError>}
      </div>
      {/* One model list: runtime derives from the pick. */}
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">Model</label>
        {/* A terminal opens a shell on the computer: never offered to a phone or a browser. */}
        <ModelPicker value={form.modelChoice} onSelect={form.applyModelChoice} includeAntigravity onManageModels={onManageModels}
          terminal={includeTerminal && getCapabilities().nativeWindows ? { selected: runtime === 'shell', onSelect: () => form.setRuntime('shell') } : undefined} />
      </div>
      {form.claudeBlocked && <ClaudeCannotStart reason={form.claudeBlocked} onSignedIn={form.recheckClaude} onManageModels={onManageModels} />}
      {runtime === 'native' && nb.nativeSupported && (
        <NativeExtras nb={nb} preset={form.preset} onPreset={form.setPreset} />
      )}
      {runtime === 'shell' && <TerminalStartWith value={form.startWith} onChange={form.setStartWith} />}
      {/* Claude Code only: others have no permission flow. Hidden until Settings unlocks it. */}
      {runtime === 'claude' && form.skipUnlocked && (
        <>
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-fg-muted inline-flex items-center">
              Skip permissions
              <SkipPermissionsInfoTooltip />
            </label>
            <Toggle
              checked={form.dangerous}
              // Only turning on warns.
              onChange={(next) => (next ? form.gateSkip(() => form.setDangerous(true)) : form.setDangerous(false))}
              tone="danger"
              aria-label="Skip permissions"
            />
          </div>
          {form.dangerous && <SkipPermissionsCaption />}
        </>
      )}
    </>
  );
}
