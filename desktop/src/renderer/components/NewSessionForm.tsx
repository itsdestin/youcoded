// Owns a new-chat form: choices, model → create, fields. Hosts keep their buttons and what
// follows Create.
import { useCallback, useState } from 'react';
import FolderSwitcher from './FolderSwitcher';
import { Toggle } from './ui';
import { SkipPermissionsCaption } from './SkipPermissionsCaption';
import { SkipPermissionsInfoTooltip } from './SkipPermissionsInfoTooltip';
import { useFirstTimeGate, type FirstTimeGateOptions } from './FirstTimeWarning';
import { isSmallModel } from './first-time-warnings';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import {
  NativeExtras, defaultRuntime, loadLastBinding, persistLastBinding, useNativeBinding, usePreset,
  type Binding, type PresetId, type Runtime,
} from './RuntimeBinding';
import { MeshRunsOn } from './mesh/mesh-gate';

/** The saved defaults a form opens on. */
export interface NewSessionStart {
  cwd: string;
  skipPermissions?: boolean;
  model?: string;
  startModel?: ModelChoice;
}

/** What Create was pressed for. */
export interface NewSessionPick {
  binding: Binding | undefined;
  preset: PresetId | undefined;
  skipPermissions: boolean;
  /** Claude alias, or Antigravity's model id (undefined = its default). */
  model: string | undefined;
}

/** The form is set to another of the person's devices: what Create does then. */
export interface AwayStart {
  ready: boolean;
  busy: boolean;
  skips: boolean;
  start: (onStarted?: (sessionId?: string) => void) => Promise<void>;
}

export function useNewSessionForm({ active, warning }: { active: boolean; warning?: FirstTimeGateOptions }) {
  const [cwd, setCwd] = useState('');
  const [dangerous, setDangerous] = useState(false);
  const [model, setModel] = useState<string>('sonnet');
  // Separate from the Claude alias so neither leaks into the other's create.
  const [agyModel, setAgyModel] = useState<string | undefined>(undefined);
  const [runtime, setRuntime] = useState<Runtime>(() => defaultRuntime());
  const [binding, setBinding] = useState<Binding | null>(() => loadLastBinding());
  const [away, setAway] = useState<AwayStart | null>(null);
  const nb = useNativeBinding({ active, runtime, binding, setBinding });
  const { preset, setPreset } = usePreset({ active, cwd });
  const { gate: gateSkip, dialog: skipDialog } = useFirstTimeGate('skip-permissions', warning);
  const { gate: gateSmallModel, dialog: smallModelDialog } = useFirstTimeGate('small-model', warning);

  // The picker speaks ModelChoice; create needs runtime plus alias or binding. Derived.
  const modelChoice: ModelChoice | null = runtime === 'antigravity'
    ? { runtime: 'antigravity', ...(agyModel ? { modelId: agyModel } : {}) }
    : runtime === 'native'
      ? (nb.effectiveBinding
          ? { runtime: 'native', providerId: nb.effectiveBinding.providerId, modelId: nb.effectiveBinding.modelId }
          : null)
      : { runtime: 'claude', alias: model };

  // Stable: only setters.
  const applyModelChoice = useCallback((c: ModelChoice) => {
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
    setDangerous(start.skipPermissions || false);
    setModel(start.model || 'sonnet');
    if (start.startModel) applyModelChoice(start.startModel);
  }, [applyModelChoice]);

  /** Run `proceed` with the choices, after the small-model explainer if needed. `agyGate` is the
   *  host's Antigravity notice, asked before the form closes. `startedAway` runs instead of
   *  `proceed` once a chat has started on another device. */
  const create = (proceed: (pick: NewSessionPick) => void, agyGate?: (go: () => void) => void, startedAway?: (sessionId?: string) => void) => {
    if (away) { void away.start(startedAway); return; }
    const picked = runtime === 'native' ? nb.effectiveBinding : null;
    if (runtime === 'native' && !picked) return; // Create is disabled for this too
    const go = () => {
      // Remembered only once the create goes ahead.
      if (picked) persistLastBinding(picked);
      proceed({
        binding: picked ?? undefined,
        preset: runtime === 'native' ? preset : undefined,
        // Claude Code only: don't carry an earlier pick.
        skipPermissions: runtime === 'claude' ? dangerous : false,
        model: runtime === 'antigravity' ? agyModel : model,
      });
    };
    // The catalog row gives the label and, for local models, the size.
    const row = picked ? nb.modelCatalog.find((m) => m.providerId === picked.providerId && m.id === picked.modelId) : undefined;
    const small = runtime !== 'antigravity' && isSmallModel({
      modelId: picked ? picked.modelId : model,
      modelLabel: row?.label,
      localSizeBytes: (row as { local?: { sizeBytes?: number } } | undefined)?.local?.sizeBytes,
    });
    if (small) gateSmallModel(go);
    else if (runtime === 'antigravity' && agyGate) agyGate(go);
    else go();
  };

  return {
    cwd, setCwd, dangerous, setDangerous, model, setModel, agyModel, runtime, setRuntime, setBinding,
    nb, preset, setPreset, modelChoice, applyModelChoice, load, create, gateSkip, gateSmallModel,
    /** Skip permissions is in force: the Create button says so. */
    willSkip: away ? away.skips : dangerous && runtime === 'claude',
    away, setAway,
    /** Create cannot be pressed now. */
    blocked: away ? !away.ready || away.busy : nb.nativeCreateBlocked,
    /** The two first-time dialogs. Render outside anything a warning hides. */
    warnings: <>{skipDialog}{smallModelDialog}</>,
  };
}

export type NewSessionFormState = ReturnType<typeof useNewSessionForm>;

/** Project folder, model, provider extras and Skip permissions, as rows of the host's own column. */
export function NewSessionFields({ form, onManageProjects, onManageModels, thisDeviceOnly = false }: {
  /** For a form that must start its chat here (creating a Page). */
  thisDeviceOnly?: boolean;
  form: NewSessionFormState;
  /** Omit where there is no Projects screen. */
  onManageProjects?: () => void;
  onManageModels?: () => void;
}) {
  const { nb, runtime } = form;
  const rows = (
    <>
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">Project folder</label>
        <FolderSwitcher value={form.cwd} onChange={form.setCwd} onManageProjects={onManageProjects} />
      </div>
      {/* One model list: runtime derives from the pick. */}
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">Model</label>
        <ModelPicker value={form.modelChoice} onSelect={form.applyModelChoice} includeAntigravity onManageModels={onManageModels} />
      </div>
      {runtime === 'native' && nb.nativeSupported && (
        <NativeExtras nb={nb} preset={form.preset} onPreset={form.setPreset} />
      )}
      {/* Claude Code only: others have no permission flow. */}
      {runtime === 'claude' && (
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
