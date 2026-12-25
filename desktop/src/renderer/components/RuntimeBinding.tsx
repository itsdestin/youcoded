import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getCapabilities } from '../platform';
import { PRESETS } from '../../shared/harness-manifest';
import { NO_FOLDER_CWD } from '../../shared/no-folder';
import { ASSISTANTS_CHANGED_EVENT, type AssistantView } from '../../shared/assistant-types';
import { ErrorState, FieldError, FoldRow, Pill, SettingRow, Toggle } from './ui';
import { plainMessage } from '../utils/ipc-error';
import { useOnWindowFocus } from '../hooks/useOnWindowFocus';
import { LOCAL_MODELS_CHANGED_EVENT } from '../../shared/model-manager-types';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';

// A built-in preset ('assistant' | 'coder') or one of the person's own assistants, stamped on a
// session at create.
export type PresetId = string;

/** A project folder picked → Coder, else Assistant. "No folder" is a non-empty sentinel that still counts
 *  as no folder, and so does the home folder: it is where a new install starts, and someone who never chose
 *  a project must not get a coding agent that edits files without asking. */
export function defaultPresetFor(cwd: string, home?: string | null): PresetId {
  return cwd.trim() && cwd !== NO_FOLDER_CWD && cwd !== home ? 'coder' : 'assistant';
}

// Follows the folder heuristic until the user picks a card, then latches. Re-arm is keyed on
// `active` (form opening), not on cwd: the folder is often unchanged after a create.
export function usePreset({ active, cwd }: { active: boolean; cwd: string }): {
  preset: PresetId;
  setPreset: (p: PresetId) => void;   // marks touched (latches the manual pick)
} {
  const [preset, setPresetState] = useState<PresetId>(() => defaultPresetFor(cwd));
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    Promise.resolve(window.claude?.folders?.list?.())
      .then((rows) => { if (alive && Array.isArray(rows)) setHome(rows.find((r) => r?.home)?.path ?? null); })
      .catch(() => { /* benign: not known, so the folder rule alone decides */ });
    return () => { alive = false; };
  }, [active]);
  // Manual pick made this open?
  const touched = useRef(false);
  const prevActive = useRef(active);

  useEffect(() => {
    if (!touched.current) setPresetState(defaultPresetFor(cwd, home));
  }, [cwd, home]);

  // On each open, drop the latch and re-derive from the current cwd.
  useEffect(() => {
    if (active && !prevActive.current) {
      touched.current = false;
      setPresetState(defaultPresetFor(cwd, home));
    }
    prevActive.current = active;
    // cwd is read but deliberately not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const setPreset = useCallback((p: PresetId) => {
    touched.current = true;   // latch — the heuristic stops overriding this pick
    setPresetState(p);
  }, []);

  return { preset, setPreset };
}

// Runtime selector and native binding logic, shared by both new-session forms (SessionStrip
// dropdown and welcome screen) so they cannot drift. The parent owns `runtime`.

// 'antigravity' runs Antigravity's own agent; the form carries no binding for it. 'shell' is a plain terminal.
export type Runtime = 'claude' | 'native' | 'antigravity' | 'shell';
export interface Binding { providerId: string; modelId: string }

interface ProviderRow { id: string; type: string; label: string; ready: boolean }
interface CatalogRow { id: string; providerId: string; label: string }

export function loadLastBinding(): Binding | null {
  try {
    const raw = localStorage.getItem('youcoded-last-binding');
    if (raw) {
      const b = JSON.parse(raw);
      if (b && typeof b.providerId === 'string' && typeof b.modelId === 'string') return b;
    }
  } catch { /* corrupt entry — ignore */ }
  return null;
}

export function persistLastBinding(binding: Binding): void {
  try { localStorage.setItem('youcoded-last-binding', JSON.stringify(binding)); } catch { /* storage full/blocked — non-fatal */ }
}

/** The remembered model can no longer start. */
export function forgetLastBinding(): void {
  try { localStorage.removeItem('youcoded-last-binding'); } catch { /* benign: storage blocked, so nothing was remembered either */ }
}

// One capability, `nativeSessions`, decides; with one runtime the selector hides. An older
// computer says nothing over remote, which reads as false.
function isNativeSupported(): boolean {
  return getCapabilities().nativeSessions;
}

// The runtime a new session form opens on, and resets to after each create (both forms), so a
// stored 'native' default holds past one session: someone signed in with ChatGPT has no Claude
// login. Never substitute another engine when the chosen one is unavailable. Where Claude Code
// cannot run at all (capabilities.claudeCode false, e.g. iPhone) the base is 'native'.
export function defaultRuntime(): Runtime {
  if (!getCapabilities().claudeCode) return 'native';
  try {
    const saved = localStorage.getItem('youcoded-runtime-default');
    if (saved === 'native' || saved === 'antigravity') return saved;
  } catch { /* storage blocked -- fall through to the base state */ }
  return 'claude';
}

// The only writer of the runtime-default key (pinned by ast-grep
// runtime-default-key-single-owner).
export function persistRuntimeDefault(runtime: Runtime): void {
  try { localStorage.setItem('youcoded-runtime-default', runtime); } catch { /* storage full/blocked -- non-fatal */ }
}

// WHY (found by the release walk-through, 2026-11-01): the Welcome form is built when the app opens, which on a
// first run is BEFORE setup finishes. Setup writes 'native' as the install's default only at its very end (an
// API-key, ChatGPT or local-model setup has no Claude Code), but the form had already read 'claude' and kept
// it, so "Start session" tried to launch a Claude Code that was never installed and nothing appeared. When
// setup hands off to the app, take the default setup just stored.
export function useAdoptDefaultAfterSetup(isFirstRun: boolean | null, setRuntime: (r: Runtime) => void): void {
  const wasSettingUp = useRef(false);
  useEffect(() => {
    if (isFirstRun === true) wasSettingUp.current = true;
    else if (isFirstRun === false && wasSettingUp.current) { wasSettingUp.current = false; setRuntime(defaultRuntime()); }
  }, [isFirstRun, setRuntime]);
}

// Create-time memory-fit verdict for a local-engine model (from main's
// models.memoryCheck). 'too-large' blocks create; 'tight' is a warning.
interface MemVerdict { verdict: 'ok' | 'tight' | 'too-large'; headline: string; detail: string }

export interface NativeBinding {
  nativeSupported: boolean;
  readyProviders: ProviderRow[];
  modelCatalog: CatalogRow[];
  selectedProviderId: string;
  selectedProvider: ProviderRow | undefined;
  providerModels: CatalogRow[];
  needsFreeformModel: boolean;
  selectedModelId: string;
  effectiveBinding: Binding | null;
  nativeCreateBlocked: boolean;
  memVerdict: MemVerdict | null;
  memDetailOpen: boolean;
  setMemDetailOpen: React.Dispatch<React.SetStateAction<boolean>>;
  /** "Don't warn me again" for the selected model. Undefined on an older main. */
  memDismissed: boolean;
  dismissMemoryWarning?: (next: boolean) => void;
  /** Why that save did not stick; null when it did. */
  memDismissError: string | null;
  /** Why the lists could not be read; a failed read must not look like "no providers". */
  loadError: string | null;
  retryLoad: () => void;
}

// Pure derivation apart from one lazy fetch effect, so no update loop.
export function useNativeBinding({ active, runtime, binding, setBinding, listPick }: {
  active: boolean;              // the new-session form is open (gates the fetch)
  runtime: Runtime;
  binding: Binding | null;
  setBinding: (b: Binding) => void;
  /** The binding the person just picked from the model list, if that is how it was set. */
  listPick?: Binding | null;
}): NativeBinding & { setBinding: (b: Binding) => void } {
  const nativeSupported = isNativeSupported();
  const [providersList, setProvidersList] = useState<ProviderRow[]>([]);
  const [modelCatalog, setModelCatalog] = useState<CatalogRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retries, setRetries] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // Local-model memory guard, shared by both forms.
  const [memVerdict, setMemVerdict] = useState<MemVerdict | null>(null);
  const [memDetailOpen, setMemDetailOpen] = useState(false);

  // Load when native is picked in an open form, and again after a remote reconnect or a return to the window.
  const [reconnects, setReconnects] = useState(0);
  useOnRemoteReconnect(() => setReconnects((n) => n + 1));
  useOnWindowFocus(() => setReconnects((n) => n + 1));
  // The model picker relists after a download; without this the form keeps its older list, which
  // lacks the model just picked, and Create stays blocked.
  const [downloaded, setDownloaded] = useState(0);
  useEffect(() => {
    const off = window.claude?.models?.onDownloadProgress?.((p: { state?: string }) => {
      if (p?.state === 'done') setDownloaded((n) => n + 1);
    });
    return () => { off?.(); };
  }, []);
  // And after a model is deleted, which can happen in Settings with this form still on screen behind it.
  useEffect(() => {
    const again = () => setDownloaded((n) => n + 1);
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, again);
    return () => window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, again);
  }, []);
  // And after the model runner installs: the local provider is not ready until then (setup installs it in the background).
  const runnerInstalled = useRef(false);
  useEffect(() => {
    const off = window.claude?.engine?.onStatusChanged?.((s: { installed?: boolean }) => {
      if (s?.installed && !runnerInstalled.current) setDownloaded((n) => n + 1);
      runnerInstalled.current = !!s?.installed;
    });
    return () => { off?.(); };
  }, []);
  useEffect(() => {
    if (!nativeSupported || runtime !== 'native' || !active) return;
    let cancelled = false;
    // No per-call catch to []: a failed read must show as an error, not as "no provider set up".
    Promise.all([
      window.claude.providers.list(),
      window.claude.providers.catalog(),
    ]).then(([list, cat]) => {
      if (cancelled) return;
      setProvidersList(Array.isArray(list) ? (list as ProviderRow[]) : []);
      setModelCatalog(Array.isArray(cat) ? (cat as CatalogRow[]) : []);
      setLoadError(null);
      setLoaded(true);
    }).catch((e: unknown) => {
      if (!cancelled) setLoadError(plainMessage(e, 'The lists did not come back.'));
    });
    return () => { cancelled = true; };
  }, [nativeSupported, runtime, active, reconnects, downloaded, retries]);

  const readyProviders = providersList.filter((p) => p.ready);
  // Never substitute: an unavailable remembered model leaves the picker empty and Create gated.
  // Only with no binding at all (first run) do we pick one.
  // Lists can take ten seconds offline. A model just picked from the model list is shown and startable meanwhile.
  const pending = !loaded && !loadError && !!listPick && listPick === binding && !!listPick.modelId;
  const selectedProviderId = pending ? listPick!.providerId : !binding
    ? (readyProviders[0]?.id ?? '')
    : (readyProviders.some((p) => p.id === binding.providerId) ? binding.providerId : '');
  const selectedProvider = readyProviders.find((p) => p.id === selectedProviderId);
  const providerModels = modelCatalog.filter((m) => m.providerId === selectedProviderId);
  // A custom endpoint can list no models: let the user type the id.
  const needsFreeformModel = selectedProvider?.type === 'openai-compatible' && providerModels.length === 0;
  // A stale stored id the catalog no longer lists must not create a session; typed ids pass
  // through. An empty modelId (provider chosen at setup) takes its first model.
  const selectedModelId = pending ? listPick!.modelId : !binding?.modelId
    ? (providerModels[0]?.id ?? '')
    : ((binding.providerId === selectedProviderId && binding.modelId
        && (needsFreeformModel || providerModels.some((m) => m.id === binding.modelId)))
      ? binding.modelId
      : '');
  // Trim only here: a whitespace-only entry must not pass the gate.
  const resolvedModelId = selectedModelId.trim();
  const effectiveBinding = selectedProviderId && resolvedModelId
    ? { providerId: selectedProviderId, modelId: resolvedModelId }
    : null;
  // The lists were read when the form opened. A pick they don't hold may have been added since (a model app
  // connected in Settings, with this screen still behind it), so read them once more for it.
  const unlisted = loaded && binding?.modelId && !effectiveBinding ? `${binding.providerId}/${binding.modelId}` : '';
  useEffect(() => { if (unlisted) setRetries((n) => n + 1); }, [unlisted]);

  // Memory check for local models only (cloud ones use none of ours). Cheap: never boots the
  // engine. Only 'too-large' blocks.
  const isLocalEngine = runtime === 'native' && selectedProviderId === 'local';
  useEffect(() => {
    let cancelled = false;
    setMemDetailOpen(false);
    if (!isLocalEngine || !resolvedModelId) { setMemVerdict(null); return; }
    (window.claude.models as any).memoryCheck?.(resolvedModelId)
      .then((v: any) => { if (!cancelled) setMemVerdict(v && v.verdict ? v : null); })
      .catch(() => { if (!cancelled) setMemVerdict(null); });
    return () => { cancelled = true; };
  }, [isLocalEngine, resolvedModelId]);
  const memBlocked = memVerdict?.verdict === 'too-large';
  // Optimistic: the warning stays until the picker reopens.
  const [memDismissed, setMemDismissed] = useState(false);
  useEffect(() => { setMemDismissed(false); }, [resolvedModelId]);
  // Main stamps the context length the warning was dismissed at. The optional chain stays:
  // SessionStrip tests stub window.claude without `models`.
  const [memDismissError, setMemDismissError] = useState<string | null>(null);
  const dismissMemoryWarning = resolvedModelId
    ? (next: boolean) => {
      setMemDismissed(next);
      setMemDismissError(null);
      // Not fire-and-forget: on a phone this always rejects (no local engine).
      window.claude.models?.setSettings(resolvedModelId, { dismissMemoryWarning: next })
        .catch((e: unknown) => {
          // Put the tick back and show the failure's own words.
          setMemDismissed(!next);
          setMemDismissError(plainMessage(e, 'Could not remember your answer.'));
        });
    }
    : undefined;

  const nativeCreateBlocked = runtime === 'native' && ((!pending && readyProviders.length === 0) || !effectiveBinding || memBlocked);

  return {
    nativeSupported, readyProviders, modelCatalog, selectedProviderId, selectedProvider,
    providerModels, needsFreeformModel, selectedModelId, effectiveBinding, nativeCreateBlocked,
    memVerdict, memDetailOpen, setMemDetailOpen, setBinding, memDismissed, dismissMemoryWarning,
    memDismissError, loadError, retryLoad: () => setRetries((n) => n + 1),
  };
}

// The person's own assistants, for the picker. A computer too old to have them, or a failed read, leaves the
// two built-ins; Settings is where a failed read is shown.
function useOwnAssistants(): AssistantView[] {
  const [own, setOwn] = useState<AssistantView[]>([]);
  const [reloads, setReloads] = useState(0);
  useOnRemoteReconnect(() => setReloads((n) => n + 1));
  // The start screen stays mounted behind Settings, so a save there has to tell it.
  useEffect(() => {
    const again = () => setReloads((n) => n + 1);
    window.addEventListener(ASSISTANTS_CHANGED_EVENT, again);
    return () => window.removeEventListener(ASSISTANTS_CHANGED_EVENT, again);
  }, []);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await window.claude.assistants?.list();
        if (live && Array.isArray(res?.assistants)) setOwn(res.assistants.filter((a) => !a.builtin));
      } catch { /* benign: the built-in choices still work, and Settings shows why the list did not load */ }
    })();
    return () => { live = false; };
  }, [reloads]);
  return own;
}

// Native-only extras (preset, memory warning), so <ModelPicker> can host them without the
// Runtime toggle. The only place this UI lives.
export function NativeExtras({ nb, preset, onPreset }: {
  nb: NativeBinding & { setBinding: (b: Binding) => void };
  preset: PresetId;
  onPreset: (p: PresetId) => void;
}) {
  const own = useOwnAssistants();
  const available = (b: Binding) => nb.readyProviders.some((p) => p.id === b.providerId
    && (p.type === 'openai-compatible' || nb.modelCatalog.some((m) => m.providerId === b.providerId && m.id === b.modelId)));
  // The model an assistant brought with it, and what was picked before, so leaving it puts that back.
  const brought = useRef<{ model: Binding; before: Binding } | null>(null);
  const pick = (id: PresetId) => {
    const current = nb.effectiveBinding;
    const last = brought.current;
    const stillIts = !!last && current?.providerId === last.model.providerId && current.modelId === last.model.modelId;
    const before = stillIts ? last.before : current;
    const model = own.find((a) => a.id === id)?.defaultModel;
    if (model && available(model)) {
      nb.setBinding(model);
      brought.current = before ? { model, before } : null;
    } else {
      if (stillIts) nb.setBinding(last.before);
      brought.current = null;
    }
    onPreset(id);
  };
  const chosenModel = own.find((a) => a.id === preset)?.defaultModel;

  return (
    <>
      {/* Create is greyed out while the lists are missing: say why and offer retry. */}
      {nb.loadError && (
        <ErrorState
          variant="inline"
          message={`Couldn't load your models: ${nb.loadError}`}
          onRetry={nb.retryLoad}
        />
      )}
      {/* Preset: Assistant (asks first) vs Coder (auto-edits); same tools, different prompt and
          permission posture. */}
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">Assistant</label>
        <div className="grid grid-cols-2 gap-2 max-h-72 overflow-y-auto scroll-mask">
          {[...PRESETS, ...own].map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => pick(p.id)}
              aria-pressed={preset === p.id}
              className={`min-w-0 text-left rounded border px-2 py-1.5 ${preset === p.id ? 'border-accent bg-inset' : 'border-edge bg-panel hover:bg-inset'}`}
            >
              <div className="text-xs text-fg truncate">{p.name}</div>
              <div className="text-3xs text-fg-muted leading-snug">{p.description}</div>
            </button>
          ))}
        </div>
        {chosenModel && nb.readyProviders.length > 0 && !available(chosenModel) && (
          <p className="text-3xs text-fg-muted mt-1">Its usual model isn’t set up here, so the model above is used.</p>
        )}
      </div>

      {/* Local models only. 'too-large' blocks and has no "don't warn me" toggle. */}
      {nb.memVerdict && nb.memVerdict.verdict !== 'ok' && (
        <FoldRow
            open={nb.memDetailOpen}
            onToggle={(next) => nb.setMemDetailOpen(() => next)}
            title={(
              // Status colour goes in a pill tint, not in the text. A Pill never wraps by default, which
              // clips a sentence in a narrow popup, hence the overrides.
              <Pill tone={nb.memVerdict.verdict === 'too-large' ? 'danger' : 'warning'}
                className="max-w-full !whitespace-normal !rounded-lg text-left leading-snug py-0.5">
                {nb.memVerdict.verdict === 'too-large' ? 'This model is too large for this computer' : 'This model may not fit in available memory'}
              </Pill>
            )}
            description={nb.memDetailOpen ? nb.memVerdict.headline : undefined}
          >
          {nb.memVerdict.verdict === 'tight' && nb.dismissMemoryWarning && (
            <div>
              <SettingRow
                variant="item"
                className="bg-inset"
                title="Warn me about this model"
                description="Off skips this next time."
                control={(
                  <Toggle
                    checked={!nb.memDismissed}
                    aria-label="Warn me about this model"
                    onChange={(next) => nb.dismissMemoryWarning?.(!next)}
                  />
                )}
              />
              {/* A save that did not stick has to say so. */}
              {nb.memDismissError && <FieldError as="p" className="px-3 pb-1.5">{nb.memDismissError}</FieldError>}
            </div>
          )}
        </FoldRow>
      )}
    </>
  );
}
