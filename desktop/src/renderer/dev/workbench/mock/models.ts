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
import type { Ns, MockContext } from './context';
import { createAccountMocks } from './accounts';
import { createSystemMocks } from './system';
import { agyUsageFixture, openrouterPin, openrouterHealth } from './usage';

// Workbench fake: providers, local models and the engine.

export function createModelMocks(ctx: MockContext, accounts: Pick<ReturnType<typeof createAccountMocks>, 'chatgptAccount' | 'agyAccount'>, system: Pick<ReturnType<typeof createSystemMocks>, 'localFitTight'>) {
  const { store, openrouterKey, activeScenario } = ctx;
  const { chatgptAccount, agyAccount } = accounts;
  const { localFitTight } = system;
  // Custom providers (2026-10-20): saved keys and model lists for rows added
  // through the fake Add provider form, so a row reads the way the real one
  // will after a save + check. A key containing "fake" fails the check.
  const addedKeys = new Map<string, string>();
  const addedIds = new Set<string>();
  const added = (p: { id: string }) => addedIds.has(p.id);
  // The real catalog's address rule (shared/endpoint-address.ts), so the fake matches the same way.
  const sameAddress = sameEndpoint;
  let refreshes = 0;
  const providers: Ns<'providers'> = {
    // WHY its own answer (final review M11): the catch-all answers [], which is not this channel's shape (a status, or null when no
    // import has run). Nothing draws it yet; null is what a computer that never imported into Antigravity answers.
    agySkillsStatus: async () => null,
    // The ChatGPT row is keyless: `ready` IS "signed in", derived here so the
    // picker, the Settings row and the runtime selector never disagree.
    list: async () => store.getState().providers.map((p) => {
      // `&&` so a scenario that turns every provider off (no-providers) still wins.
      if (p.type === 'chatgpt') return { ...p, ready: p.ready && chatgptAccount.status.state === 'signed-in' };
      const pin = openrouterPin();
      if (p.type === 'openrouter' && (pin || openrouterKey.saved)) {
        const hasKey = openrouterKey.saved || pin !== 'none';
        // The stored verdict (connection-trust §3.1) the real registry merges
        // into this row. A key saved through the fake Connect dialog passed
        // the fake check, so it reads verified.
        const health = openrouterKey.saved ? openrouterHealth('verified') : pin ? openrouterHealth(pin) : undefined;
        return { ...p, hasKey, ready: p.ready && hasKey, ...(health ? { health } : {}) };
      }
      // A row added through Add provider: enabled, keyed, and what the real
      // registry will say about its model list (custom-providers U5) — a listed
      // service's count from the catalog, or a list the endpoint gave itself.
      if (added(p)) {
        const key = addedKeys.get(p.id);
        const svc = servicesFixture().find((s) => p.baseUrl && sameAddress(s.baseUrl, p.baseUrl));
        const models = svc ? { count: svc.modelCount, source: 'catalog' as const }
          : key && !key.includes('fake') ? { count: 3, source: 'endpoint' as const } : undefined;
        // The saved check (spec: every provider's Test result is stored, like OpenRouter's),
        // so a refused key still reads refused after Settings is closed and reopened.
        const health = key === undefined ? undefined
          : { verdict: key.includes('fake') ? 'rejected' as const : 'verified' as const, checkedAt: Date.now() - 60_000 };
        return { ...p, enabled: (p as any).enabled !== false, hasKey: key !== undefined, ...(models ? { models } : {}), ...(health ? { health } : {}) };
      }
      return p;
    }),
    // What main answers (agy/manager.ts refreshUsage): a reading while signed in, else what it holds (none here).
    // WHY written out: the catch-all would answer [] — no reading at all.
    refreshAgyUsage: async () => (agyAccount.status.state === 'signed-in' ? agyUsageFixture() : null),
    // The real reply carries Antigravity's own rows after the others (main/agy/catalog-rows.ts); a few fake ones keep the picker's rows drawable here.
    catalog: async () => [...store.getState().catalog, ...WORKBENCH_AGY_ROWS],
    upsert: async (config: any) => {
      if (store.refuseWrites) throw new Error('refused');
      const id = config.id ?? `pv-${Math.random().toString(36).slice(2, 8)}`;
      addedIds.add(id);
      store.setState((s) => {
        const others = s.providers.filter((p) => p.id !== id);
        // Inception's real models (models.dev, 2026-10-20), so a just-added
        // Inception provider's models show in the picker like any others (U8).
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
    // MOCK_ONLY (custom-providers): the services Add provider searches by name.
    services: async () => servicesFixture(),
    // MOCK_ONLY (custom-providers): Refresh model list. The first refresh adds
    // Mercury 3 — the model that started this feature — so the picker shows a
    // search going from "no results" to found. `?refresh=fail` reports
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
    // The real Test asks OpenRouter about the key (§3.2). The fake: a candidate
    // key containing "fake" is refused; the saved key answers per `?openrouter=`.
    // A row added through Add provider answers from the key it was saved with.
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
  // One fixture per row state, so a design review sees all three at once.
  // Byte counts are Destin's real 2026-08-26 interruption — a four-file split
  // GGUF stranded at part 3 — so the sheets show realistic numbers rather than
  // round ones that hide formatting bugs. NOTE the app's gb() divides by 1024^3:
  // 79_674_559_677 renders as 74.2 GB, 121_334_654_784 as 113.0 GB.
  // Q-2: per-model settings the panel reads and writes during a workbench session.
  // The STORED record, not just the four editable settings: `models:settings`
  // answers with what main holds for a model, which also carries the dismissed
  // memory warning, whether a save is still waiting for the current reply, and
  // why the model last failed to load. Typed as the narrower shape, the fake
  // could not produce the states the dialog now draws.
  const DEFAULT_MODEL_SETTINGS: StoredModelSettings = {
    contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '', memoryWarningDismissed: null,
  };
  const modelSettings: Record<string, StoredModelSettings> = {
    // One model that failed to load, so the red card in its Settings dialog is
    // reachable in the workbench. The text is a real llama-server line, not a
    // paraphrase — the dialog quotes whatever main hands it, and reviewing that
    // card against invented prose would review the wrong thing.
    'Qwen3.5-9B-Q8_0': {
      contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '--tempp 0.6',
      memoryWarningDismissed: null,
      lastLoadError: "error: option '--tempp' not recognized in preset 'Qwen3.5-9B-Q8_0'",
    },
  };
  // Card #333: the folders the fake machine reads models from (the app's own, then any added).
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
      // S-3: a vision-capable family downloaded before the app fetched projectors —
      // the row offers "Add vision (0.9 GB)".
      id: 'gemma-4-E2B-it-Q8_0',
      sizeBytes: 5_048_350_848,
      quant: 'Q8_0', quantDescription: 'Highest quality quantization — near-original output',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: 'unsloth/gemma-4-E2B-it-GGUF',
      vision: 'available', visionBytes: 985_654_080,
    },
    {
      // S-3: model + projector already in their own folder — the row wears "Sees images".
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
  // A fake progress stream so the MID-RESUME state (spec §4) can be photographed:
  // Resume emits a 'downloading' event at ~70% and then creeps, never finishing.
  const progressListeners = new Set<(p: DownloadProgress) => void>();
  const emitProgress = (p: DownloadProgress) => { for (const cb of progressListeners) cb(p); };
  let fakeTimer: ReturnType<typeof setInterval> | null = null;
  let lastReceived = 0;
  const models: Ns<'models'> = {
    // RuntimeBinding.tsx only calls this for the local-engine provider. The
    // verdict union is checked by the compiler — useIpc.ts:329.
    memoryCheck: async (modelId: string) => (modelId.includes('14b')
      ? {
        // S-2 phrasing: the two numbers the verdict is made of, not a bare adjective.
        verdict: 'tight' as const,
        // Two short lines is the whole budget (round-3 P-18): the numbers, then the consequence.
        headline: '9.5 GB model + 15.6 GB for 128k context, with 8.9 GB already loaded.',
        detail: 'It should still run, just slower.',
      }
      : { verdict: 'ok' as const, headline: '', detail: '' }),

    installed: async () => LOCAL_MODELS,
    // Two recommended cards so the redesigned size line (S-2) and the vision line
    // (Q-3) can be photographed: one text-only model, one that sees images.
    curated: async () => [
      { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' },
      { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    ],
    quants: async (repo: string) => {
      const vision = /gemma/i.test(repo) ? 985_654_080 : null;
      // Breakdown numbers follow the real formula (layers × kv-heads × head size × 2 bytes ×
      // context) for a 4B-class model at the engine's 32k default, so the label reads true.
      const ctx = 32_768;
      const row = (quant: string, description: string, modelBytes: number, fit: 'fits' | 'tight' | 'too-large', label: string) => ({
        quant, description, files: [`${quant}.gguf`], totalSizeBytes: modelBytes, sha256ByFile: {}, visionBytes: vision,
        fit: { fit, label, breakdown: {
          modelBytes, contextBytes: 1_744_830_464, contextLength: ctx,
          ...(vision ? { visionBytes: vision } : {}),
          // Main attaches this to EVERY non-fits verdict (R8). Without it the
          // fake's "tight" row draws a bubble the real app never draws.
          ...(fit === 'fits' ? {} : { advice: "Lower this model's context length in its Settings to shrink this." }),
          // The machine-side numbers the fit pill's bubble shows: a 32 GB laptop
          // with an 8 GB graphics card. `why` mirrors main's wording per tier.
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
      // Main sets this whenever it could not fully read a model's header, and
      // the bubble then says "up to" instead of stating a ceiling as a reading
      // (R1-25). One row carries it so the wording can be reviewed on screen.
      (f16.fit.breakdown as Record<string, unknown>).contextBytesIsUpperBound = true;
      return [
        // `?localFit=tight` (first-run local models): a small computer, where the
        // recommended quant is tight — the verdict the Local models row colours.
        localFitTight
          ? row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'tight', 'Will be tight — close other apps first')
          : row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'fits', 'Runs fast — fits on your GPU'),
        row('Q8_0', 'Highest quality quantization — near-original output', 4_280_000_000, 'fits', 'Runs fast — fits on your GPU'),
        f16,
      ];
    },
    search: async () => [],
    download: async () => ({ downloadId: 'wb-download-1' }),
    // S-1 (round 2): main only offers a switch it has pre-checked, so the fake succeeds —
    // the engine now reports the new build; the device-check refusal stays a real error
    // path in main but is no longer a featured workbench state (round-1 P-3).
    setBackend: async (backend: string) => {
      currentBackend = backend as typeof currentBackend;
      return engineStatus();
    },
    // Q-2: per-model settings, held in memory for the session.
    settings: async (modelId: string) => ({ ...(modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS) }),
    setSettings: async (modelId: string, patch: ModelSettingsWrite) => {
      const { dismissMemoryWarning, ...fields } = patch;
      const before = modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS;
      // The fake stamps the record the way main does, so the workbench shows a
      // dismissal that survives re-opening the picker. The context length it
      // records is this model's own setting, falling back to the engine-wide
      // 32k the fake status reports.
      const memoryWarningDismissed = dismissMemoryWarning === undefined
        ? before.memoryWarningDismissed
        : dismissMemoryWarning
          ? { at: Date.now(), contextLength: fields.contextLength ?? before.contextLength ?? 32_768 }
          : null;
      // WHY both halves (merge of T20 and T23, 2026-09-06): T20 taught the fake to
      // stamp the dismissal, T23 taught it to hold `pendingApply` for four seconds.
      // Neither task saw the other's edit, so keeping only one would silently drop a
      // state the workbench is the only place to review. The VALUE saves at once, the
      // engine picks it up later, and `pendingApply` says so until it does — without
      // the timer the workbench would show "Applies after the current reply" arriving
      // and never clearing, which is the exact staleness the dialog's poll fixes.
      // Only a setting the ENGINE reads can be pending: main stamps `pendingApply`
      // for the four fields it has to restart a model for, never for the dismissed
      // memory warning, which is the app's own bookkeeping. A fake that stamped it
      // for both would show "Applies after the current reply" on a tick that applies
      // instantly — reviewing a state the real app never produces.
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
    // S-3: after a moment the model "has" its vision file.
    addVision: async (modelId: string) => {
      const m = LOCAL_MODELS.find((x) => x.id === modelId);
      if (m) setTimeout(() => { m.vision = 'ready'; }, 800);
      return { downloadId: 'wb-vision-1' };
    },
    delete: async (_id?: string, _shownFiles?: string[]) => true,
    // Card #333: model folders. Held in memory so the workbench can add, remove and choose the download one.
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
      // Pausing banks the bytes fetched so far — the real models:installed
      // re-reads the directory, so the row must come back at where it STOPPED,
      // not at where it started. Without this the demo pauses at 73% and the
      // row snaps back to 66%, which is the opposite of what resume promises.
      m.sizeBytes = Math.max(m.sizeBytes, lastReceived);
      emitProgress({
        downloadId, repo: m.repo ?? '', quant: m.quant ?? '', state: 'cancelled',
        receivedBytes: m.sizeBytes, totalBytes: m.totalSizeBytes ?? 0, parts: m.parts, currentPart: 3,
      });
      return true;
    },
    // `?localApps=found` (first-run local models, 2026-09-14): two model apps
    // already running, so the connect screen can be seen with results. Every
    // other load keeps the empty answer the Local Models panel was shot with.
    detectEndpoints: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('localApps') === 'found'
      ? [
        { kind: 'ollama' as const, label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', modelCount: 3, alreadyAdded: false },
        { kind: 'lmstudio' as const, label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1', modelCount: 1, alreadyAdded: false },
      ]
      : []),
  };
  // The local llama.cpp engine card (EngineCard.tsx). Without a hand-written
  // status the catch-all's truthy `[]` reached the card with no fields, and it
  // rendered "Installed undefined · undefined" — which the landing-page loop
  // for the builders row (row8) filmed verbatim on 2026-08-27. Shape:
  // shared/engine-types.ts EngineStatus.
  // Local-engine upgrades (2026-09-05): the `stress` scenario shows the engine RUNNING on an
  // AMD laptop with a ROCm switch on offer — the states the design deck photographs. Every
  // other scenario keeps the quiet stopped card the landing-page loop (row8) films.
  let speed = { speculative: true, compressCache: false };   // the shipped defaults (engine-config.ts)
  let prereqChecks = 0;
  let currentBackend: 'vulkan' | 'rocm' | 'cuda' | 'cpu' | 'metal' = 'vulkan';
  // An engine-wide change that is saved but has not reached the engine yet, and
  // whether a reply is what it is waiting for. Set by setConfig below so the
  // card's two wordings can both be seen; cleared on a timer the way main's
  // bounded wait clears them.
  let configApplyPending = false;
  // The REAL failure text when applying a saved engine setting goes wrong. The
  // card is the only place that failure can be reported — the channel answered
  // "saved" long before the apply ran — so it needs to be reviewable. Under
  // `refused` a switch fails to apply instead of landing.
  let configApplyError: string | null = null;
  const statusListeners = new Set<(s: unknown) => void>();
  // The settings-are-off message has TWO shapes and they look nothing alike: an
  // amber box quoting the machine, and a grey block with two buttons and no
  // quote. `?scenario=refused&reason=none` picks the second, the same way this
  // shim already reads `?arcade=`, `?remote=` and `?firstRun=` — a sub-state
  // switch, not a whole extra scenario.
  const settingsOffReason = typeof location === 'undefined'
    ? null
    : new URLSearchParams(location.search).get('reason');
  const engineStatus = () => ({
    installed: true, installedVersion: 'b10665', pinnedVersion: 'b10665', backend: currentBackend,
    // `refused` runs too — it is the degraded scenario, and the state T23 made
    // visible (an engine running WITHOUT each model's own settings) only exists
    // on a RUNNING engine.
    state: (activeScenario === 'stress' || activeScenario === 'refused' ? 'running' : 'stopped') as 'running' | 'stopped',
    cacheDir: '/home/you/.cache/llama.cpp', contextSize: 32768, port: 8080,
    deviceName: 'AMD Radeon 8060S Graphics',
    loadedModelsBytes: activeScenario === 'stress' ? 9_527_502_048 : 0,
    lastReply: activeScenario === 'stress' ? { promptPerSecond: 383, generatePerSecond: 16.4 } : null,
    backendOptions: currentBackend === 'rocm' ? [] : [{ backend: 'rocm' as const, label: 'Try ROCm (AMD) \u2014 usually slower in real use', state: 'needs-prereqs' as const }],
    speed: { ...speed },
    configApplyPending,
    // `stress` is the scenario with a model loaded and a reply just measured, so
    // it is the one where a queued change really is waiting on a reply; anywhere
    // else the machine is idle and the card says "Applying now…" instead.
    configApplyWaitingForReply: configApplyPending && activeScenario === 'stress',
    configApplyError,
    // `refused` is the workbench's degraded scenario, so it is where the engine
    // runs WITHOUT the file holding each model's own settings — the one state
    // that was invisible before T23. Everywhere else the settings are in force;
    // a stopped engine reports nothing at all, which is what stops the card
    // claiming anything about a run that has not happened.
    ...(activeScenario === 'refused'
      ? {
        modelSettingsInForce: false,
        // `reason=none` is the case where nothing legible came back: the card
        // must then stay non-committal and offer Report bug / Diagnose with
        // Claude rather than invent a cause.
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
    // Q-1: first check says what is missing (with this machine's command); "Check again"
    // reports it present, so the flow can be walked end to end in the workbench.
    prereqs: async (backend: string) => {
      prereqChecks += 1;
      return {
        backend: backend as 'rocm', satisfied: prereqChecks > 1, distro: 'Arch Linux',
        command: 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas',
        docsUrl: 'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/',
        explainer: 'The ROCm engine loads AMD\u2019s ROCm libraries from this computer, and they are not installed yet.',
      };
    },
    // The workbench has no main process and so no PTY — hand back a fixture id
    // so the caller's shape matches the real channel's { sessionId }.
    runInTerminal: async () => ({ sessionId: 'shell-mock' }),
    // Real since 2026-09-05 (engine:set-config). The fake keeps the workbench
    // switches live without a main process; the real channel writes config.json
    // and applies the change once no reply is streaming.
    setConfig: async (patch: { contextSize?: number; speed?: Partial<typeof speed> }) => {
      if (patch?.speed) speed = { ...speed, ...patch.speed };
      // Mirrors main: the value saves at once and the ENGINE picks it up later,
      // so the card's saved-but-not-applied line appears and then goes away.
      configApplyPending = true;
      configApplyError = null;
      setTimeout(() => {
        configApplyPending = false;
        // Under the degraded scenario the apply FAILS, which is the only way to
        // see the line that carries its real message.
        configApplyError = activeScenario === 'refused'
          ? "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'"
          : null;
        for (const cb of statusListeners) cb(engineStatus());
      }, 4000);
      return engineStatus();
    },
    onInstallProgress: () => () => {},
    // A REAL registrar now, not a no-op: the card learns that a queued change
    // landed only from a status push, so a stubbed-out subscription would leave
    // the workbench showing the pending line for ever.
    onStatusChanged: (cb: (s: unknown) => void) => {
      statusListeners.add(cb);
      return () => { statusListeners.delete(cb); };
    },
  };
  return { providers, models, engine };
}
