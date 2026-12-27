import type {
  InstalledLocalModel,
  ModelFolderInfo,
  DownloadProgress,
  ModelSettingsWrite,
  StoredModelSettings,
} from '../../../../shared/model-manager-types';
import { services as servicesFixture } from '../fixtures/services';
import { WORKBENCH_AGY_ROWS } from '../fixtures/agy-models';
import { sameEndpoint } from '../../../../shared/endpoint-address';
import { DEFAULT_MODEL_FIELDS, type ModelSettingsFacts } from '../../../../shared/model-manager-types';
import { DEFAULT_CONTEXT_SIZE, DEFAULT_ENGINE_SPEED, type EngineSettingsFacts, type EngineSpeedSettings } from '../../../../shared/engine-types';
import type { Ns, MockContext } from './context';
import { createAccountMocks } from './accounts';
import { createSystemMocks } from './system';
import { agyUsageFixture, openrouterPin, openrouterHealth } from './usage';

// Workbench fake: providers, local models and the engine.

export function createModelMocks(ctx: MockContext, accounts: Pick<ReturnType<typeof createAccountMocks>, 'chatgptAccount' | 'agyAccount'>, system: Pick<ReturnType<typeof createSystemMocks>, 'localFitTight'>) {
  const { store, openrouterKey, activeScenario } = ctx;
  const { chatgptAccount, agyAccount } = accounts;
  const { localFitTight } = system;
  // Keys and model lists for rows added through Add provider. A key containing "fake" fails the check.
  const addedKeys = new Map<string, string>();
  const addedIds = new Set<string>();
  const added = (p: { id: string }) => addedIds.has(p.id);
  // The real address rule (shared/endpoint-address.ts).
  const sameAddress = sameEndpoint;
  let refreshes = 0;
  const providers: Ns<'providers'> = {
    // The catch-all's `[]` is not this channel's shape (a status, or null).
    agySkillsStatus: async () => null,
    // The ChatGPT row is keyless: `ready` IS signed in.
    list: async () => store.getState().providers.map((p) => {
      // `&&` so a scenario turning every provider off still wins.
      if (p.type === 'chatgpt') return { ...p, ready: p.ready && chatgptAccount.status.state === 'signed-in' };
      const pin = openrouterPin();
      if (p.type === 'openrouter' && (pin || openrouterKey.saved)) {
        const hasKey = openrouterKey.saved || pin !== 'none';
        // The stored verdict the registry merges in; a key saved through the fake dialog reads verified.
        const health = openrouterKey.saved ? openrouterHealth('verified') : pin ? openrouterHealth(pin) : undefined;
        return { ...p, hasKey, ready: p.ready && hasKey, ...(health ? { health } : {}) };
      }
      // A row added through Add provider: enabled, keyed, with its model-list status.
      if (added(p)) {
        const key = addedKeys.get(p.id);
        const svc = servicesFixture().find((s) => p.baseUrl && sameAddress(s.baseUrl, p.baseUrl));
        const models = svc ? { count: svc.modelCount, source: 'catalog' as const }
          : key && !key.includes('fake') ? { count: 3, source: 'endpoint' as const } : undefined;
        // The saved check, so a refused key still reads refused after reopening Settings.
        const health = key === undefined ? undefined
          : { verdict: key.includes('fake') ? 'rejected' as const : 'verified' as const, checkedAt: Date.now() - 60_000 };
        return { ...p, enabled: (p as any).enabled !== false, hasKey: key !== undefined, ...(models ? { models } : {}), ...(health ? { health } : {}) };
      }
      return p;
    }),
    // A reading while signed in; the catch-all's `[]` would be no reading at all.
    refreshAgyUsage: async () => (agyAccount.status.state === 'signed-in' ? agyUsageFixture() : null),
    // A few fake Antigravity rows after the others, as the real reply.
    catalog: async () => [...store.getState().catalog, ...WORKBENCH_AGY_ROWS],
    upsert: async (config: any) => {
      if (store.refuseWrites) throw new Error('refused');
      const id = config.id ?? `pv-${Math.random().toString(36).slice(2, 8)}`;
      addedIds.add(id);
      store.setState((s) => {
        const others = s.providers.filter((p) => p.id !== id);
        // So a just-added Inception provider's models show in the picker.
        const inception = config.baseUrl && sameAddress(config.baseUrl, 'https://api.inceptionlabs.ai/v1')
          && !s.catalog.some((c) => c.providerId === id)
          ? ['Mercury 3', 'Mercury 2.5', 'Mercury 2', 'Mercury Edit 2'].map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), providerId: id, label }))
          : [];
        return { ...s, providers: [...others, { ...config, id, ready: config.enabled !== false }], catalog: [...s.catalog, ...inception] };
      });
      return id;
    },
    remove: async (id: string) => {
      if (store.refuseWrites) throw new Error('refused');
      addedKeys.delete(id);
      store.setState((s) => ({ ...s, providers: s.providers.filter((p) => p.id !== id) }));
      return true;
    },
    // The services Add provider searches.
    services: async () => servicesFixture(),
    // The first refresh adds Mercury 3, so a search goes from no results to found. `?refresh=fail` reports
    // OpenRouter unreachable; `?stall=providers.refreshCatalog` holds it.
    refreshCatalog: async () => {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('refresh') === 'fail') {
        return { added: 0, failed: ['OpenRouter'] };
      }
      await new Promise((r) => setTimeout(r, 600));
      refreshes += 1;
      if (refreshes > 1) return { added: 0, failed: [] };
      store.setState((s) => ({ ...s, catalog: [...s.catalog, { id: 'inception/mercury-3', providerId: 'pv-openrouter', label: 'Inception: Mercury 3' }] }));
      return { added: 1, failed: [] };
    },
    // The fake Test: a candidate key containing "fake" is refused; the saved key answers per `?openrouter=`.
    test: async (id: string, key?: string) => {
      const added = addedKeys.get(id);
      if (key === undefined && added !== undefined) {
        return added.includes('fake')
          ? { ok: false, verdict: 'rejected' as const, message: 'The API key was rejected — check it and try again.' }
          : { ok: true, verdict: 'verified' as const, message: 'Connected.' };
      }
      const verdict = key !== undefined ? (key.includes('fake') ? 'rejected' : 'verified')
        : openrouterKey.saved ? 'verified' : openrouterHealth(openrouterPin() ?? 'verified')?.verdict ?? 'verified';
      if (verdict === 'rejected') return { ok: false, verdict, message: "OpenRouter didn't accept this key. Check that you copied all of it." };
      if (verdict === 'unchecked') return { ok: false, verdict, message: "OpenRouter couldn't be reached to check the key." };
      return { ok: true, verdict, message: 'Connected.' };
    },
    setKey: async (id: string, key: string) => {
      if (store.refuseWrites) throw new Error('refused');
      if (id === 'pv-openrouter' || id === 'openrouter') openrouterKey.saved = true;
      else addedKeys.set(id, key);
      return true;
    },
  };
  // One fixture per row state, with uneven byte counts to expose formatting bugs (gb() divides by 1024^3).
  // Per-model settings as main STORES them. `?localSettings=` picks the state the settings window opens in:
  // `failed` (stopped loading after a change), `speed` (a test already run), `tuned` (values off their defaults).
  const settingsState = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('localSettings');
  const DEFAULT_MODEL_SETTINGS: StoredModelSettings = { ...DEFAULT_MODEL_FIELDS, memoryWarningDismissed: null };
  const modelSettings: Record<string, StoredModelSettings> = {
    'Qwen3.5-9B-Q8_0': settingsState === 'failed'
      // A real engine line, and the change that preceded it, so the red box and its Undo are reachable.
      ? {
        ...DEFAULT_MODEL_SETTINGS, gpuLayers: 999,
        lastChange: { at: Date.now() - 60_000, before: { gpuLayers: 'auto' } },
        lastLoadError: 'ggml_vulkan: Device memory allocation of size 4294967296 failed.\nggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory',
      }
      : settingsState === 'speed'
        ? {
          ...DEFAULT_MODEL_SETTINGS, draftAhead: 3,
          speedTest: {
            latest: { at: Date.now() - 30_000, readPerSecond: 412, writePerSecond: 61, memoryBytes: null },
            previous: { at: Date.now() - 600_000, readPerSecond: 398, writePerSecond: 49, memoryBytes: null },
          },
        }
        : settingsState === 'tuned'
          ? { ...DEFAULT_MODEL_SETTINGS, contextLength: 131072, draftAhead: 3, temperature: 0.4 }
          : { ...DEFAULT_MODEL_SETTINGS },
  };
  const MODEL_FACTS: ModelSettingsFacts = {
    layerCount: 41, maxContext: 262144, hasExperts: true, canDraftAhead: true, defaultDraftAhead: 2,
    own: { temperature: 0.7, topK: 20, topP: 0.8, minP: 0, repeatPenalty: 1.05 },
    contextMemory: { bytes: { 16384: 1.1e9, 32768: 2.2e9, 65536: 4.4e9, 131072: 8.8e9, 262144: 17.6e9 }, isUpperBound: false },
  };
  // The folders the fake machine reads models from.
  const workbenchFolders: ModelFolderInfo[] = [
    { path: '~/.youcoded/models', name: 'This computer', builtIn: true, connected: true, modelCount: 2, isDownloadTarget: true },
  ];
  const LOCAL_MODELS: InstalledLocalModel[] = [
    {
      id: 'Qwen3.5-9B-Q8_0',
      sizeBytes: 9_527_502_048,
      quant: 'Q8_0', quantDescription: 'Highest quality quantization — near-original output',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: null,
    },
    {
      id: 'Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004',
      sizeBytes: 79_674_559_677,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 4, status: 'unfinished', partsPresent: 2,
      totalSizeBytes: 121_334_654_784, repo: 'unsloth/Qwen3.8-Flash-Next-GGUF',
    },
    {
      // A vision-capable family without its projector: offers "Add vision (0.9 GB)".
      id: 'gemma-4-E2B-it-Q8_0',
      sizeBytes: 5_048_350_848,
      quant: 'Q8_0', quantDescription: 'Highest quality quantization — near-original output',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: 'unsloth/gemma-4-E2B-it-GGUF',
      vision: 'available', visionBytes: 985_654_080,
    },
    {
      // Model plus projector: "Sees images".
      id: 'gemma-4-12b-it-UD-Q4_K_XL',
      sizeBytes: 7_900_000_000,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: 'unsloth/gemma-4-12b-it-GGUF',
      vision: 'ready', visionBytes: 1_050_000_000,
    },
    {
      id: 'Older-Model-UD-Q4_K_XL-00001-of-00002',
      sizeBytes: 4_100_000_000,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 2, status: 'untraceable', partsPresent: 1,
      totalSizeBytes: null, repo: null,
    },
  ];
  // A download stuck creeping at ~70%, so the mid-resume state can be photographed.
  const progressListeners = new Set<(p: DownloadProgress) => void>();
  const emitProgress = (p: DownloadProgress) => { for (const cb of progressListeners) cb(p); };
  let fakeTimer: ReturnType<typeof setInterval> | null = null;
  let lastReceived = 0;
  const models: Ns<'models'> = {
    memoryCheck: async (modelId: string) => (modelId.includes('14b')
      ? {
        verdict: 'tight' as const,
        // Two short lines is the budget: the numbers, then the consequence.
        headline: '9.5 GB model + 15.6 GB for 128k context, with 8.9 GB already loaded.',
        detail: 'It should still run, just slower.',
      }
      : { verdict: 'ok' as const, headline: '', detail: '' }),

    installed: async () => LOCAL_MODELS,
    // One text-only and one vision card.
    curated: async () => [
      { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' },
      { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    ],
    quants: async (repo: string) => {
      const vision = /gemma/i.test(repo) ? 985_654_080 : null;
      // Breakdown numbers follow the real formula for a 4B model at 32k context.
      const ctx = 32_768;
      const row = (quant: string, description: string, modelBytes: number, fit: 'fits' | 'tight' | 'too-large', label: string) => ({
        quant, description, files: [`${quant}.gguf`], totalSizeBytes: modelBytes, sha256ByFile: {}, visionBytes: vision,
        fit: { fit, label, breakdown: {
          modelBytes, contextBytes: 1_744_830_464, contextLength: ctx,
          ...(vision ? { visionBytes: vision } : {}),
          // Main attaches this to every non-fits verdict.
          ...(fit === 'fits' ? {} : { advice: "To use less memory, lower Context length (how much of a chat it remembers) in this model's Settings." }),
          // A 32 GB laptop with an 8 GB card; `why` mirrors main's wording per tier.
          memory: {
            needBytes: modelBytes + (vision ?? 0) + 1_744_830_464 + 536_870_912,
            gpuBytes: 8_589_934_592, freeNowBytes: 21_474_836_480, loadedBytes: 0,
            roomBytes: 8_589_934_592, totalBytes: 34_359_738_368,
            why: fit === 'fits'
              ? 'It needs this much and the graphics chip has 8.6 GB to give it, so it runs entirely there.'
              : fit === 'tight'
                ? "It needs more than the graphics chip's 8.6 GB, so the rest runs on the main processor, which is slower."
                : 'It needs more than the 34.4 GB this computer can give it.',
          },
        } },
      });
      const f16 = row('F16', 'Full precision — largest, slowest', 8_050_000_000, 'tight', 'Will be tight — close other apps first');
      // Set when main could not fully read a header: the bubble says "up to".
      (f16.fit.breakdown as Record<string, unknown>).contextBytesIsUpperBound = true;
      return [
        // `?localFit=tight`: a small computer.
        localFitTight
          ? row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'tight', 'Will be tight — close other apps first')
          : row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'fits', 'Runs fast — fits on your GPU'),
        row('Q8_0', 'Highest quality quantization — near-original output', 4_280_000_000, 'fits', 'Runs fast — fits on your GPU'),
        f16,
      ];
    },
    search: async () => [],
    download: async () => ({ downloadId: 'wb-download-1' }),
    // Main only offers a switch it pre-checked, so the fake succeeds.
    setBackend: async (backend: string) => {
      currentBackend = backend as typeof currentBackend;
      return engineStatus();
    },
    settings: async (modelId: string) => ({ ...(modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS) }),
    settingsFacts: async (): Promise<ModelSettingsFacts> => ({ ...MODEL_FACTS }),
    undoLastChange: async (modelId: string) => {
      const cur = modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS;
      const { lastChange, lastLoadError: _gone, ...rest } = cur;
      modelSettings[modelId] = { ...rest, ...(lastChange?.before ?? {}) };
      return { ...modelSettings[modelId] };
    },
    speedTest: async (modelId: string) => {
      await new Promise((r) => setTimeout(r, 1500));
      const cur = modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS;
      modelSettings[modelId] = {
        ...cur,
        speedTest: { latest: { at: Date.now(), readPerSecond: 412, writePerSecond: 61, memoryBytes: null }, previous: cur.speedTest?.previous },
      };
      return { ...modelSettings[modelId] };
    },
    setSettings: async (modelId: string, patch: ModelSettingsWrite) => {
      const { dismissMemoryWarning, ...fields } = patch;
      const before = modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS;
      // Stamped as main does, so a dismissal survives reopening the picker.
      const memoryWarningDismissed = dismissMemoryWarning === undefined
        ? before.memoryWarningDismissed
        : dismissMemoryWarning
          ? { at: Date.now(), contextLength: fields.contextLength ?? before.contextLength ?? 32_768 }
          : null;
      // The value saves at once and `pendingApply` holds until the engine picks it up, only for settings that
      // need a model restart (never the dismissed warning). The timer clears it.
      const enginePending = Object.keys(fields).length > 0;
      modelSettings[modelId] = { ...before, ...fields, memoryWarningDismissed };
      if (enginePending) {
        modelSettings[modelId].pendingApply = true;
        setTimeout(() => {
          const cur = modelSettings[modelId];
          if (cur) delete cur.pendingApply;
        }, 4000);
      }
      return { ...modelSettings[modelId] };
    },
    addVision: async (modelId: string) => {
      const m = LOCAL_MODELS.find((x) => x.id === modelId);
      if (m) setTimeout(() => { m.vision = 'ready'; }, 800);
      return { downloadId: 'wb-vision-1' };
    },
    delete: async (_id?: string, _shownFiles?: string[]) => true,
    // Model folders, in memory.
    folders: async (_probe?: boolean) => workbenchFolders.map((f) => ({ ...f })),
    addFolder: async (path: string) => {
      if (!workbenchFolders.some((f) => f.path === path)) {
        workbenchFolders.push({ path, name: path.split('/').filter(Boolean).pop() ?? path, builtIn: false, connected: true, modelCount: 0, isDownloadTarget: false });
      }
      return workbenchFolders.map((f) => ({ ...f }));
    },
    removeFolder: async (path: string) => {
      const i = workbenchFolders.findIndex((f) => f.path === path && !f.builtIn);
      if (i >= 0) { const [gone] = workbenchFolders.splice(i, 1); if (gone.isDownloadTarget) workbenchFolders[0].isDownloadTarget = true; }
      return workbenchFolders.map((f) => ({ ...f }));
    },
    setDownloadFolder: async (path: string | null) => {
      for (const f of workbenchFolders) f.isDownloadTarget = path === null ? f.builtIn : f.path === path;
      return workbenchFolders.map((f) => ({ ...f }));
    },
    onDownloadProgress: (cb: (p: DownloadProgress) => void) => {
      progressListeners.add(cb);
      return () => { progressListeners.delete(cb); };
    },
    resume: async (modelId: string) => {
      const m = LOCAL_MODELS.find((x) => x.id === modelId);
      if (!m || m.status !== 'unfinished' || !m.repo) throw new Error('Nothing to resume.');
      let received = 85_000_000_000;
      const base = {
        downloadId: 'wb-resume-1', repo: m.repo, quant: m.quant ?? '',
        totalBytes: m.totalSizeBytes ?? 0, parts: m.parts, currentPart: 3,
      };
      if (fakeTimer) clearInterval(fakeTimer);
      lastReceived = received;
      setTimeout(() => emitProgress({ ...base, state: 'downloading', receivedBytes: received }), 300);
      fakeTimer = setInterval(() => {
        received += 1_000_000_000;
        lastReceived = received;
        emitProgress({ ...base, state: 'downloading', receivedBytes: received });
      }, 400);
      return { downloadId: base.downloadId };
    },
    downloadCancel: async (downloadId: string) => {
      if (fakeTimer) { clearInterval(fakeTimer); fakeTimer = null; }
      const m = LOCAL_MODELS[1];
      // Pause banks the bytes so the row comes back where it stopped.
      m.sizeBytes = Math.max(m.sizeBytes, lastReceived);
      emitProgress({
        downloadId, repo: m.repo ?? '', quant: m.quant ?? '', state: 'cancelled',
        receivedBytes: m.sizeBytes, totalBytes: m.totalSizeBytes ?? 0, parts: m.parts, currentPart: 3,
      });
      return true;
    },
    // `?localApps=found`: two model apps already running.
    detectEndpoints: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('localApps') === 'found'
      ? [
        { kind: 'ollama' as const, label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', modelCount: 3, alreadyAdded: false },
        { kind: 'lmstudio' as const, label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1', modelCount: 1, alreadyAdded: false },
      ]
      : []),
  };
  // Engine status (shared/engine-types.ts); the catch-all's `[]` renders "undefined · undefined". `stress` shows
  // it running with a ROCm switch offered; other scenarios show it stopped.
  let speed: EngineSpeedSettings = settingsState === 'tuned' ? { ...DEFAULT_ENGINE_SPEED, parallel: 2 } : { ...DEFAULT_ENGINE_SPEED };
  let contextSize = settingsState === 'tuned' ? 131072 : DEFAULT_CONTEXT_SIZE;
  let prereqChecks = 0;
  let currentBackend: 'vulkan' | 'rocm' | 'cuda' | 'cpu' | 'metal' = 'vulkan';
  // A change saved but not yet applied, and whether it waits on a reply.
  let configApplyPending = false;
  // The real apply failure text; the card is the only place it can show. `refused` fails a switch.
  let configApplyError: string | null = null;
  const statusListeners = new Set<(s: unknown) => void>();
  // Settings-are-off has two shapes: `?scenario=refused&reason=none` picks the one with buttons and no quote.
  const settingsOffReason = typeof location === 'undefined'
    ? null
    : new URLSearchParams(location.search).get('reason');
  const engineStatus = () => ({
    installed: true, installedVersion: 'b10665', pinnedVersion: 'b10665', backend: currentBackend,
    // `refused` runs too: "running without model settings" only exists on a running engine.
    state: (activeScenario === 'stress' || activeScenario === 'refused' ? 'running' : 'stopped') as 'running' | 'stopped',
    cacheDir: '/home/you/.cache/llama.cpp', contextSize, port: 8080,
    deviceName: 'AMD Radeon 8060S Graphics',
    loadedModelsBytes: activeScenario === 'stress' ? 9_527_502_048 : 0,
    lastReply: activeScenario === 'stress' ? { promptPerSecond: 383, generatePerSecond: 16.4 } : null,
    backendOptions: currentBackend === 'rocm' ? [] : [{ backend: 'rocm' as const, label: 'Try ROCm (AMD) \u2014 usually slower in real use', state: 'needs-prereqs' as const }],
    speed: { ...speed },
    configApplyPending,
    // `stress` has a reply just measured, so a queued change waits on it; elsewhere it is "Applying now…".
    configApplyWaitingForReply: configApplyPending && activeScenario === 'stress',
    configApplyError,
    // `refused` runs without the per-model settings file; a stopped engine reports nothing.
    ...(activeScenario === 'refused'
      ? {
        modelSettingsInForce: false,
        // With nothing legible the card stays non-committal (Report bug / Diagnose), never a guessed cause.
        modelSettingsError: settingsOffReason === 'none'
          ? null
          : "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'",
      }
      : activeScenario === 'stress'
        ? { modelSettingsInForce: true, modelSettingsError: null as string | null }
        : {}),
  });
  const engine: Ns<'engine'> = {
    status: async () => engineStatus(),
    models: async () => [],
    install: async () => undefined,
    restart: async () => undefined,
    setContext: async () => undefined,
    // The first check reports what is missing; "Check again" reports it present.
    prereqs: async (backend: string) => {
      prereqChecks += 1;
      return {
        backend: backend as 'rocm', satisfied: prereqChecks > 1, distro: 'Arch Linux',
        command: 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas',
        docsUrl: 'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/',
        explainer: 'The ROCm engine loads AMD\u2019s ROCm libraries from this computer, and they are not installed yet.',
      };
    },
    // No PTY: a fixture id in the real { sessionId } shape.
    runInTerminal: async () => ({ sessionId: 'shell-mock' }),
    // The real channel writes config.json and applies once no reply is streaming.
    settingsFacts: async (): Promise<EngineSettingsFacts> => ({
      devices: [{ id: 'Vulkan0', name: 'AMD Radeon 8060S Graphics' }], canCompressBoth: true, cores: 16, computerName: 'living-room-pc',
    }),
    setConfig: async (patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> }) => {
      if (patch?.speed) speed = { ...speed, ...patch.speed };
      if (typeof patch?.contextSize === 'number') contextSize = patch.contextSize;
      configApplyPending = true;
      configApplyError = null;
      setTimeout(() => {
        configApplyPending = false;
        configApplyError = activeScenario === 'refused'
          ? "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'"
          : null;
        for (const cb of statusListeners) cb(engineStatus());
      }, 4000);
      return engineStatus();
    },
    onInstallProgress: () => () => {},
    // A real registrar: the card learns a queued change landed only from a status push.
    onStatusChanged: (cb: (s: unknown) => void) => {
      statusListeners.add(cb);
      return () => { statusListeners.delete(cb); };
    },
  };
  return { providers, models, engine };
}
