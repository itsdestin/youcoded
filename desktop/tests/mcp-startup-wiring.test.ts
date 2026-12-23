// The McpManager built in ipc-handlers.ts must be the SAME instance handed to NativeSessionHost, over the real
// registry: write a real ~/.youcoded/mcp.json, capture that instance and call acquire().
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Fakes only the connection's behaviour, so the test still shows ipc-handlers passes mcp-client's createConnection.
const createConnectionMock = vi.fn((server: { id: string }) => ({
  state: 'ready' as const,
  lastError: null,
  connect: async () => {},
  listTools: () => [{ name: 'demo_tool', description: 'd', inputSchema: { type: 'object' } }],
  callTool: async () => ({ text: 'ok', isError: false }),
  close: async () => {},
}));
vi.mock('../src/main/harness/mcp/mcp-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/harness/mcp/mcp-client')>();
  return { ...actual, createConnection: createConnectionMock };
});

// Spy on ModelCatalog.get() (delegating) to see which bindings visionSupportFor consults.
// `catalogRowsOverride` answers with rows instead: without it every answer is null, which an unwired closure also
// returns.
const modelCatalogGetSpy = vi.fn();
let catalogRowsOverride: unknown[] | null = null;
vi.mock('../src/main/providers/model-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers/model-catalog')>();
  class SpyModelCatalog extends actual.ModelCatalog {
    get(...args: Parameters<InstanceType<typeof actual.ModelCatalog>['get']>) {
      modelCatalogGetSpy(...args);
      if (catalogRowsOverride) return Promise.resolve(catalogRowsOverride as any);
      return super.get(...args);
    }
  }
  return { ...actual, ModelCatalog: SpyModelCatalog };
});

// Captures NativeSessionHost's constructor args by subclassing, to reach the positional mcpManager (10th) without
// changing the constructor.
let capturedCtorArgs: unknown[] | undefined;
vi.mock('../src/main/harness/native-session-host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/harness/native-session-host')>();
  class SpyNativeSessionHost extends actual.NativeSessionHost {
    constructor(...args: unknown[]) {
      // @ts-expect-error — spread into the real (positional) constructor
      super(...args);
      capturedCtorArgs = args;
    }
  }
  return { ...actual, NativeSessionHost: SpyNativeSessionHost };
});

// ipc-handlers builds `new NativeHome()`, which defaults to os.homedir(): redirect it.
let testHome: string;
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => testHome };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => testHome),
    getVersion: vi.fn(() => '0.0.0-test'),
    whenReady: vi.fn(() => new Promise(() => {})),
    on: vi.fn(),
    quit: vi.fn(),
    setAppUserModelId: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    getGPUInfo: vi.fn(() => new Promise(() => {})),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } })),
  Menu: { setApplicationMenu: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
  nativeImage: {},
  shell: { openExternal: vi.fn() },
  powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
}));

function makeMockIpcMain() {
  return { handle: vi.fn(), on: vi.fn() };
}
function makeMockSessionManager() {
  return {
    createSession: vi.fn(() => ({ id: '1', name: 'test', cwd: '/tmp', status: 'active' })),
    destroySession: vi.fn(() => true),
    listSessions: vi.fn(() => []),
    sendInput: vi.fn(),
    resizeSession: vi.fn(),
    on: vi.fn(),
  };
}
function makeMockSkillProvider() {
  return {
    configStore: { getPackages: vi.fn(() => ({})) },
    getInstalled: vi.fn(() => []),
    listMarketplace: vi.fn(() => []),
    getSkillDetail: vi.fn(),
    search: vi.fn(() => []),
    install: vi.fn(),
    uninstall: vi.fn(),
    getFavorites: vi.fn(() => []),
    setFavorite: vi.fn(),
    getChips: vi.fn(() => []),
    setChips: vi.fn(),
    getOverrides: vi.fn(() => ({})),
    setOverride: vi.fn(),
    createPromptSkill: vi.fn(),
    deletePromptSkill: vi.fn(),
    publish: vi.fn(),
    getCuratedDefaults: vi.fn(() => []),
  };
}

// Warmed here: ipc-handlers is main's biggest import and can exceed a test timeout on a loaded machine.
const IPC_HANDLERS_FIRST_IMPORT_BUDGET_MS = 120_000;

describe('McpManager startup wiring', () => {
  beforeAll(async () => {
    // The module reads the home folder as it loads, so it needs one to exist.
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-mcp-wiring-'));
    await import('../src/main/ipc-handlers');
  }, IPC_HANDLERS_FIRST_IMPORT_BUDGET_MS);

  beforeEach(() => {
    // Not removed in afterEach: an unawaited ProviderRegistry.init() writes here after the test returns.
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-mcp-wiring-'));
    capturedCtorArgs = undefined;
    createConnectionMock.mockClear();
  });

  it('threads a REAL, config-driven McpManager into NativeSessionHost', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'mcp.json'),
      JSON.stringify({
        servers: [
          { id: 'demo', label: 'Demo Server', enabled: true, transport: { type: 'stdio', command: 'node' }, origin: { kind: 'user' } },
        ],
      }),
    );

    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    expect(capturedCtorArgs).toBeDefined();
    // Not total arity: trailing dependencies may grow.
    expect(typeof capturedCtorArgs![9]).toBe('function');

    const mcpManager = capturedCtorArgs![10] as {
      acquire(sessionId: string): Promise<{ servers: Array<{ id: string; label: string; tools: unknown[] }> }>;
    };
    expect(mcpManager).toBeDefined();
    expect(typeof mcpManager.acquire).toBe('function');

    // The call NativeSessionHost makes per session; unwired, it throws or returns [].
    const { servers: ready } = await mcpManager.acquire('test-session');
    expect(ready).toHaveLength(1);
    expect(ready[0].id).toBe('demo');
    expect(ready[0].label).toBe('Demo Server');
    expect(ready[0].tools).toEqual([{ name: 'demo_tool', description: 'd', inputSchema: { type: 'object' } }]);

    // Confirms the factory ipc-handlers wired really is mcp-client's
    // createConnection (this file's export, not a duplicate), invoked with
    // the resolved server read from disk.
    expect(createConnectionMock).toHaveBeenCalledTimes(1);
    expect(createConnectionMock.mock.calls[0][0]).toMatchObject({ id: 'demo' });
  });

  it('a user with no ~/.youcoded/mcp.json gets a silent no-op manager — no directory, no subprocess, no error', async () => {
    // Deliberately do NOT create .youcoded/ or mcp.json — this is the normal
    // case for almost every install (brief: "must be silent and
    // side-effect-free for them").
    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    // Construction only READS mcp.json (the .youcoded dir may exist from other init writes).
    expect(fs.existsSync(path.join(testHome, '.youcoded', 'mcp.json'))).toBe(false);

    const mcpManager = capturedCtorArgs![10] as { acquire(sessionId: string): Promise<{ servers: unknown[] }> };
    const { servers: ready } = await mcpManager.acquire('test-session');
    expect(ready).toEqual([]);
    expect(createConnectionMock).not.toHaveBeenCalled();
  });
});

// visionSupportFor consults the catalog only for LOCAL bindings (llama-server's /models reports vision) and those
// whose catalog carries modality; other bindings must not pay a catalog fetch at session start.
describe('visionSupportFor: which bindings consult the catalog (Fix 2, T18)', () => {
  beforeEach(() => {
    // Same "leave it, don't race ProviderRegistry.init()'s write" reasoning
    // as the describe block above.
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-vision-shortcircuit-'));
    capturedCtorArgs = undefined;
    catalogRowsOverride = null;
    modelCatalogGetSpy.mockClear();
  });

  /** Registers the handlers with a single provider written straight to
   *  providers.json, and hands back the wired visionSupportFor closure. */
  async function wiredVisionResolver(...providers: Record<string, unknown>[]) {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers }),
    );
    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );
    expect(capturedCtorArgs).toBeDefined();
    const lookup = capturedCtorArgs![4] as (binding: { providerId: string; modelId: string }) => Promise<{ vision?: boolean } | null>;
    // The lookup also answers about tools; these tests are about pictures.
    return async (binding: { providerId: string; modelId: string }) => (await lookup(binding))?.vision ?? null;
  }

  const LOCAL_PROVIDER = { id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true };

  it('asks an anthropic binding only of what is already loaded, and learns nothing about pictures', async () => {
    // Written directly, so there is no race with ProviderRegistry's unawaited seeding.
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'anthropic-test', type: 'anthropic', label: 'Anthropic', enabled: true }] }),
    );

    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    expect(capturedCtorArgs).toBeDefined();
    const visionSupportFor = capturedCtorArgs![4] as (binding: { providerId: string; modelId: string }) => Promise<boolean | null>;

    const result = await visionSupportFor({ providerId: 'anthropic-test', modelId: 'claude-opus-5' });
    expect((result as any)?.vision).toBeUndefined();
    // Whether it takes tools is read the same way; cacheOnly is what keeps a local start from waiting on the network.
    for (const call of modelCatalogGetSpy.mock.calls) expect((call as unknown[])[1]).toEqual({ cacheOnly: true });
  });

  // A local vision model is read from the same catalog field as an OpenRouter one.
  it('reads a LOCAL model\'s supportsVision straight out of the catalog', async () => {
    // 'local' is a BUILT_IN id (provider-registry.ts) — write providers.json
    // directly rather than waiting on ProviderRegistry.init().
    catalogRowsOverride = [{ id: 'SmolVLM-256M-Instruct-Q8_0', providerId: 'local', label: 'SmolVLM', supportsVision: true }];
    const visionSupportFor = await wiredVisionResolver(LOCAL_PROVIDER);
    expect(await visionSupportFor({ providerId: 'local', modelId: 'SmolVLM-256M-Instruct-Q8_0' })).toBe(true);
    expect(modelCatalogGetSpy).toHaveBeenCalled();
  });

  // 'openrouter' ships enabled and get() fetches for every provider handed to it, so pass ONLY the binding's provider
  // (else 15 s hangs on every local create).
  it('asks the catalog about the BINDING\'S provider only — an enabled OpenRouter is not dragged in', async () => {
    catalogRowsOverride = [{ id: 'some-gguf', providerId: 'local', label: 'g', supportsVision: true }];
    const visionSupportFor = await wiredVisionResolver(LOCAL_PROVIDER, {
      id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true,
    });
    await visionSupportFor({ providerId: 'local', modelId: 'some-gguf' });
    // EXACT shape, not a "contains local" match: the whole point is what is
    // ABSENT. One argument, an array of exactly one provider, and it is 'local'.
    expect(modelCatalogGetSpy).toHaveBeenCalledTimes(1);
    const passed = modelCatalogGetSpy.mock.calls[0][0] as Array<{ id: string }>;
    expect(passed.map((x) => x.id)).toEqual(['local']);
  });

  it('a LOCAL text-only row resolves to false, not to "don\'t know"', async () => {
    catalogRowsOverride = [{ id: 'text-only-Q8_0', providerId: 'local', label: 'Text only', supportsVision: false }];
    const visionSupportFor = await wiredVisionResolver(LOCAL_PROVIDER);
    expect(await visionSupportFor({ providerId: 'local', modelId: 'text-only-Q8_0' })).toBe(false);
  });

  it('a LOCAL row the catalog cannot answer for degrades to null, and does not throw', async () => {
    // Engine stopped or model unknown: null, so resolveProfile falls back to its default.
    catalogRowsOverride = [{ id: 'other-model', providerId: 'local', label: 'Other' }];
    const visionSupportFor = await wiredVisionResolver(LOCAL_PROVIDER);
    expect(await visionSupportFor({ providerId: 'local', modelId: 'missing-model' })).toBeNull();
    expect(await visionSupportFor({ providerId: 'local', modelId: 'other-model' })).toBeNull();
  });
});

// pricingFor: a local-engine binding is free and must never pay a catalog read.
describe('pricingFor', () => {
  beforeEach(() => {
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-pricing-wiring-'));
    capturedCtorArgs = undefined;
    modelCatalogGetSpy.mockClear();
  });

  it('never calls modelCatalog.get() for a local-engine binding', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true }] }),
    );

    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    const pricingFor = capturedCtorArgs![5] as (binding: { providerId: string; modelId: string }) => Promise<unknown>;
    expect(await pricingFor({ providerId: 'local', modelId: 'some-gguf' })).toBeNull();
    expect(modelCatalogGetSpy).not.toHaveBeenCalled();
  });

  // Only the binding's own provider is handed to the catalog.
  it("hands the catalog ONLY the binding's own provider, never the whole registry", async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [
        { id: 'or-a', type: 'openrouter', label: 'OpenRouter A', enabled: true },
        { id: 'or-b', type: 'openrouter', label: 'OpenRouter B', enabled: true },
        { id: 'anthropic-test', type: 'anthropic', label: 'Anthropic', enabled: true },
      ] }),
    );

    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    const pricingFor = capturedCtorArgs![5] as (binding: { providerId: string; modelId: string }) => Promise<unknown>;
    await pricingFor({ providerId: 'or-b', modelId: 'x' });
    expect(modelCatalogGetSpy).toHaveBeenCalledTimes(1);
    const handed = modelCatalogGetSpy.mock.calls[0][0] as Array<{ id: string }>;
    expect(handed.map((p) => p.id)).toEqual(['or-b']);
  });

  it('returns null — not a guessed zero — for a metered model the catalog does not list', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'anthropic-test', type: 'anthropic', label: 'Anthropic', enabled: true }] }),
    );

    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    const pricingFor = capturedCtorArgs![5] as (binding: { providerId: string; modelId: string }) => Promise<unknown>;
    expect(await pricingFor({ providerId: 'anthropic-test', modelId: 'not-in-any-catalog' })).toBeNull();
    expect(modelCatalogGetSpy).toHaveBeenCalled();   // a metered binding DOES consult the catalog
  });
});

// Local bindings get context length AND slot count from ONE closure (contextAndSlotsFor) resolving
// effectiveContextWindow once. Two closures sharing a module variable let another binding's call reset it.
const effectiveContextWindowSpy = vi.fn<(modelId: string) => Promise<{ contextLength: number; totalSlots: number }>>(async () => ({ contextLength: 999, totalSlots: 3 }));
vi.mock('../src/main/engine/engine-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/engine/engine-manager')>();
  class SpyEngineManager extends actual.EngineManager {
    effectiveContextWindow(modelId: string) { return effectiveContextWindowSpy(modelId); }
  }
  return { ...actual, EngineManager: SpyEngineManager };
});

describe('contextAndSlotsFor wiring', () => {
  beforeEach(() => {
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-slotcount-wiring-'));
    capturedCtorArgs = undefined;
    effectiveContextWindowSpy.mockClear();
  });

  it('resolves totalSlots: null for a non-local-engine binding without ever touching the engine', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'anthropic-test', type: 'anthropic', label: 'Anthropic', enabled: true }] }),
    );
    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    expect(capturedCtorArgs).toBeDefined();
    const contextAndSlotsFor = capturedCtorArgs![2] as (binding: { providerId: string; modelId: string }) => Promise<{ contextLength: number | null; totalSlots: number | null }>;
    const result = await contextAndSlotsFor({ providerId: 'anthropic-test', modelId: 'claude-opus-5' });
    expect(result.totalSlots).toBeNull();
    expect(effectiveContextWindowSpy).not.toHaveBeenCalled();
  });

  it('for a local-engine binding, contextLength and totalSlots both surface the SAME engine reading from ONE call', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true }] }),
    );
    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    expect(capturedCtorArgs).toBeDefined();
    const contextAndSlotsFor = capturedCtorArgs![2] as (binding: { providerId: string; modelId: string }) => Promise<{ contextLength: number | null; totalSlots: number | null }>;
    const binding = { providerId: 'local', modelId: 'some-gguf' };

    const result = await contextAndSlotsFor(binding);
    expect(result).toEqual({ contextLength: 999, totalSlots: 3 });
    expect(effectiveContextWindowSpy).toHaveBeenCalledTimes(1);
  });

  // Two local bindings back to back each get their own reading (the racing version is in
  // native-session-host.test.ts, "no cross-talk").
  it('back-to-back calls for two different local bindings never share state', async () => {
    fs.mkdirSync(path.join(testHome, '.youcoded'), { recursive: true });
    fs.writeFileSync(
      path.join(testHome, '.youcoded', 'providers.json'),
      JSON.stringify({ v: 1, providers: [{ id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true }] }),
    );
    effectiveContextWindowSpy.mockImplementation(async (modelId: string) => (
      modelId === 'model-a' ? { contextLength: 8192, totalSlots: 2 } : { contextLength: 4096, totalSlots: 4 }
    ));
    const { registerIpcHandlers } = await import('../src/main/ipc-handlers');
    const { registerWithRuntime } = await import('./helpers/register-ipc');
    registerWithRuntime(registerIpcHandlers, 
      makeMockIpcMain() as any,
      makeMockSessionManager() as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      makeMockSkillProvider() as any, undefined as any,
    );

    expect(capturedCtorArgs).toBeDefined();
    const contextAndSlotsFor = capturedCtorArgs![2] as (binding: { providerId: string; modelId: string }) => Promise<{ contextLength: number | null; totalSlots: number | null }>;

    const a = await contextAndSlotsFor({ providerId: 'local', modelId: 'model-a' });
    const b = await contextAndSlotsFor({ providerId: 'local', modelId: 'model-b' });
    // Re-reading model-a AFTER model-b resolved must still answer model-a's
    // own reading — the exact case the old shared variable got wrong.
    const aAgain = await contextAndSlotsFor({ providerId: 'local', modelId: 'model-a' });

    expect(a).toEqual({ contextLength: 8192, totalSlots: 2 });
    expect(b).toEqual({ contextLength: 4096, totalSlots: 4 });
    expect(aAgain).toEqual({ contextLength: 8192, totalSlots: 2 });
  });
});
