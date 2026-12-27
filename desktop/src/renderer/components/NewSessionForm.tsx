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
import { claudeUnavailableReason } from '../../shared/claude-account-types';
import { startingModel } from '../../shared/automation-model';
import {
  NativeExtras, defaultRuntime, loadLastBinding, persistLastBinding, useNativeBinding, usePreset,
  type Binding, type PresetId, type Runtime,
} from './RuntimeBinding';
import { useNetworkOnline } from '../hooks/useNetworkOnline';
import { ClaudeCannotStart } from './ClaudeCannotStart';
import { ChooseHowPowered, openModelSettings } from './model/ChooseHowPowered';
import { useAvailabilityData, useClaudeStatus, unavailableReason, type CatalogRow, type ProviderRow } from './model/availability';
import { useDownloadingModels } from './model/useDownloadingModels';
import { useAgySetUp } from '../hooks/useAgySetUp';
import { useEscStackDepth } from '../hooks/use-esc-close';
import { useOnWindowFocus } from '../hooks/useOnWindowFocus';
import { MeshRunsOn } from './mesh/mesh-gate';

export { startingModel };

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

/** The form is set to another of the person's devices: what Create does then. */
export interface AwayStart {
  ready: boolean;
  busy: boolean;
  skips: boolean;
  start: (onStarted?: (sessionId?: string) => void) => Promise<void>;
}

/** With nothing chosen the form opens on Claude Code. Where that cannot answer (signed out, not installed, or no
 *  internet) and another model can, it opens on that one instead: a preselection that cannot be used is a dead end.
 *  Offline only a model on this computer counts. The stand-in is undone once Claude can answer again. */
function useUsableStartModel({ active, claudeUnusable, runtime, chosen, stoodIn, setRuntime, setBinding }: {
  active: boolean;
  claudeUnusable: boolean;
  runtime: Runtime;
  chosen: React.RefObject<boolean>;
  stoodIn: React.RefObject<boolean>;
  setRuntime: (r: Runtime) => void;
  setBinding: (b: Binding) => void;
}) {
  const online = useNetworkOnline();
  useEffect(() => {
    if (!active || chosen.current) return;
    if (online && !claudeUnusable) {
      if (stoodIn.current) { stoodIn.current = false; setRuntime(defaultRuntime()); }
      return;
    }
    if (runtime !== 'claude' || !getCapabilities().nativeSessions) return;
    let cancelled = false;
    void Promise.all([window.claude.providers.list(), window.claude.providers.catalog()]).then(([list, cat]) => {
      if (cancelled || chosen.current || !Array.isArray(list) || !Array.isArray(cat)) return;
      const providers = (list as ProviderRow[]).filter((p) => online || p.type === 'local-engine');
      const model = startingModel(providers, cat as CatalogRow[], loadLastBinding());
      if (!model) return;
      stoodIn.current = true;
      setBinding({ providerId: model.providerId, modelId: model.id });
      setRuntime('native');
      // benign: nothing is chosen, the form stays on Claude and says why it cannot start
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [active, claudeUnusable, online, runtime, chosen, stoodIn, setRuntime, setBinding]);
}

export function useNewSessionForm({ active, warning, installsClaude }: { active: boolean; warning?: FirstTimeGateOptions;
  /** The host's Create installs Claude Code first when it is missing, so a missing one does not block. */
  installsClaude?: boolean }) {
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
  const [away, setAway] = useState<AwayStart | null>(null);
  // A model picked from the list this opening: it was usable a moment ago, so it shows while the form's lists load.
  const [listPick, setListPick] = useState<Binding | null>(null);
  const nb = useNativeBinding({ active, runtime, binding, setBinding, listPick });
  // Set once a person (or their saved default) has named a model: from then on it is never swapped.
  const chosen = useRef(false);
  const stoodIn = useRef(false);
  // Read again on each open, so signing in is noticed.
  const { status: claudeStatus, refresh: recheckClaude } = useClaudeStatus(`${active}:${runtime}:${model}`);
  // The status was read when the form was built: someone may have signed in since.
  useEffect(() => {
    if (active && claudeStatus && claudeStatus.state !== 'signed-in') recheckClaude();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  const claudeReason = claudeUnavailableReason(claudeStatus);
  useUsableStartModel({ active, claudeUnusable: !!claudeReason, runtime, chosen, stoodIn, setRuntime, setBinding });
  /** Why the Claude choice on screen cannot start, or null. A Claude model this computer cannot run is left
   *  unchosen, as an unusable model of any other provider is: never a chat that is dead on arrival, and a model
   *  the person named is never swapped. */
  const claudeBlocked = runtime === 'claude' && !(installsClaude && claudeStatus?.state === 'not-installed') ? claudeReason : null;
  /** Create cannot be pressed now. On another device, only its own answer counts. */
  const createBlocked = away ? !away.ready || away.busy : nb.nativeCreateBlocked || !!claudeBlocked || folderMissing;
  const { preset, setPreset } = usePreset({ active, cwd });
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
      : claudeBlocked ? null : { runtime: 'claude', alias: model };

  // Stable: only setters.
  const applyModelChoice = useCallback((c: ModelChoice) => {
    chosen.current = true;
    stoodIn.current = false;
    if (c.runtime === 'claude') {
      setRuntime('claude');
      setModel(c.alias);
    } else if (c.runtime === 'antigravity') {
      setRuntime('antigravity');
      setAgyModel(c.modelId);
    } else {
      setRuntime('native');
      const next = { providerId: c.providerId, modelId: c.modelId };
      setBinding(next);
      setListPick(next);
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
    chosen.current = false;
    if (start.startModel) applyModelChoice(start.startModel);
    // A saved default is not a pick from the list: its model may be gone.
    setListPick(null);
  }, [applyModelChoice]);

  /** Run `proceed` with the choices, after the small-model explainer if needed. `agyGate` is the
   *  host's Antigravity notice, asked before the form closes. `startedAway` runs instead of
   *  `proceed` once a chat has started on another device. */
  const create = (proceed: (pick: NewSessionPick) => void, agyGate?: (go: () => void) => void, startedAway?: (sessionId?: string) => void) => {
    if (away) { void away.start(startedAway); return; }
    const picked = runtime === 'native' ? nb.effectiveBinding : null;
    if (folderMissing || claudeBlocked || (runtime === 'native' && !picked)) return; // Create is disabled for these too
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
    cwd, setCwd, dangerous, skipSwitch, setDangerous, skipUnlocked, setSkipUnlocked, model, setModel, agyModel, runtime, setRuntime, setBinding,
    startWith, setStartWith,
    folderMissing, setMissingPath,
    nb, preset, setPreset, modelChoice, applyModelChoice, load, create, createBlocked, gateSkip, gateSmallModel,
    claudeBlocked, recheckClaude,
    /** Skip permissions is in force: the Create button says so. */
    willSkip: away ? away.skips : dangerous && runtime === 'claude',
    away, setAway,
    /** The two first-time dialogs. Render outside anything a warning hides. */
    warnings: <>{skipDialog}{smallModelDialog}</>,
  };
}

export type NewSessionFormState = ReturnType<typeof useNewSessionForm>;

/** Claude Code is missing: where no other model can answer either, the way in replaces "install it or pick another". */
function NoClaudeCode({ children, onManageModels }: { children: React.ReactNode; onManageModels?: (page?: 'local') => void }) {
  // Read again when a popup opens or closes, or the window is returned to: a model connected meanwhile must count.
  const [returns, setReturns] = useState(0);
  useOnWindowFocus(() => setReturns((n) => n + 1));
  const avail = useAvailabilityData(`${useEscStackDepth()}:${returns}`);
  const downloading = useDownloadingModels(true);
  const agySetUp = useAgySetUp({ fresh: false });
  const ready = avail.providers.filter((p) => p.ready).some((p) => (p.type === 'openai-compatible' && !avail.catalog.some((m) => m.providerId === p.id))
    || avail.catalog.some((m) => m.providerId === p.id && !unavailableReason({ runtime: 'native', providerId: p.id, modelId: m.id }, avail)));
  if (!avail.loaded || ready || agySetUp || downloading.length > 0 || !getCapabilities().nativeSessions) return <>{children}</>;
  return <ChooseHowPowered onChoose={(page) => (onManageModels ? onManageModels(page) : openModelSettings(page))} />;
}

/** Project folder, model, provider extras and Skip permissions, as rows of the host's own column. */
export function NewSessionFields({ form, includeTerminal = false, onManageProjects, onManageModels, notice, thisDeviceOnly = false }: {
  /** For a form that must start its chat here (creating a Page). */
  thisDeviceOnly?: boolean;
  form: NewSessionFormState;
  /** Off where the chat opened could not show a terminal (the buddy, Make a page). */
  includeTerminal?: boolean;
  /** Omit where there is no Projects screen. */
  onManageProjects?: () => void;
  onManageModels?: (page?: 'local') => void;
  /** Sits above the Skip permissions switch. */
  notice?: React.ReactNode;
}) {
  const { nb, runtime } = form;
  const rows = (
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
      {form.claudeBlocked && (() => {
        const why = <ClaudeCannotStart reason={form.claudeBlocked} onSignedIn={form.recheckClaude} onManageModels={onManageModels} />;
        return form.claudeBlocked === 'Claude Code not installed' ? <NoClaudeCode onManageModels={onManageModels}>{why}</NoClaudeCode> : why;
      })()}
      {runtime === 'native' && nb.nativeSupported && (
        <NativeExtras nb={nb} preset={form.preset} onPreset={form.setPreset} />
      )}
      {runtime === 'shell' && <TerminalStartWith value={form.startWith} onChange={form.setStartWith} />}
      {notice}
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
  return thisDeviceOnly ? rows : <MeshRunsOn form={form}>{rows}</MeshRunsOn>;
}
