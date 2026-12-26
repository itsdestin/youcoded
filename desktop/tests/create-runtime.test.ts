// createRuntime builds and runs with NO Electron in reach (the Android core needs it). Two guards, each
// catching what the other cannot:
//   1. STATIC: walk every file create-runtime.ts imports and fail on any `electron` import.
//   2. RUNTIME: an `electron` mock that throws, then build and use a real runtime with a fake Platform
//      (catches globals and computed requires).
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

vi.mock('electron', () => {
  throw new Error('the runtime core must not load Electron');
});

// Only the four conversation-store calls the title path makes are stubbed (an "auto name is on file"
// record), so the test can drive applyAutomaticTitle end to end without a synced store on disk.
vi.mock('../src/main/conversations/service', async (importActual) => ({
  ...(await importActual<typeof import('../src/main/conversations/service')>()),
  getConversationStore: () => null,
  getNamingRecord: async () => ({ auto: 'Hello there', autoAt: 'stamp-1' }),
  mutateNamingRecord: async () => ({ auto: 'Hello there', autoAt: 'stamp-1' }),
  noteTitleChanged: async () => ({ ok: true }),
}));

const MAIN_DIR = fileURLToPath(new URL('../src/main/', import.meta.url));

function resolveRelative(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

/** Every file reachable from `entry`, and the ones among them that import `electron`. */
function walkImports(entry: string): { files: Set<string>; electronImporters: string[] } {
  const files = new Set<string>();
  const electronImporters: string[] = [];
  const queue = [entry];
  // Value imports only: `import type` is erased at build time, so it can never load Electron.
  const re = /(?:^|\n)\s*(?:import|export)\s(?!type\s)[^;'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const src = fs.readFileSync(file, 'utf8').replace(/\r/g, '');
    for (const m of src.matchAll(re)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      if (spec === 'electron') electronImporters.push(path.relative(MAIN_DIR, file));
      const next = resolveRelative(file, spec);
      if (next) queue.push(next);
    }
  }
  return { files, electronImporters };
}

describe('create-runtime has no Electron behind it', () => {
  it('nothing create-runtime.ts imports (transitively) imports electron', () => {
    const { files, electronImporters } = walkImports(path.join(MAIN_DIR, 'create-runtime.ts'));
    // A sanity floor: if the walk found a handful of files, it is not scanning the real graph.
    expect(files.size).toBeGreaterThan(100);
    expect(electronImporters).toEqual([]);
  });

  it('electron-platform.ts is the only bridge: it is not reachable from create-runtime.ts', () => {
    const { files } = walkImports(path.join(MAIN_DIR, 'create-runtime.ts'));
    const reached = [...files].map((f) => path.relative(MAIN_DIR, f));
    expect(reached).not.toContain('electron-platform.ts');
    expect(reached).not.toContain(path.join('providers', 'secret-storage.ts'));
  });
});

describe('createRuntime with a temp folder and a fake platform', () => {
  let userData: string;
  let runtime: Awaited<ReturnType<typeof build>>;
  const opened: string[] = [];
  // Reversible fake "encryption", like the app's test stub, so the test can prove the runtime's
  // secrets went through the PLATFORM it was given and not through anything Electron.
  const encrypted: string[] = [];
  const platform = {
    openExternal: vi.fn(async (url: string) => { opened.push(url); }),
    secretStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => { encrypted.push(s); return Buffer.from(`fake:${s}`, 'utf8'); },
      decryptString: (b: Buffer) => b.toString('utf8').slice('fake:'.length),
    },
    resolveAskpassPaths: async () => null,
  };

  async function build() {
    const { createRuntime } = await import('../src/main/create-runtime');
    return createRuntime({
      userDataDir: userData,
      appVersion: '0.0.0-test',
      platform,
      chatgptAuth: null,
      sessionManager: { getSession: () => undefined },
    });
  }

  beforeAll(async () => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-runtime-'));
    // A first import of the whole native stack is a one-time cost (see test-suite-hygiene):
    // pay it here, under the hook's budget, not inside the first test.
    runtime = await build();
  }, 60_000);

  afterAll(async () => {
    await runtime?.cleanup();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 });
  });

  it('builds every object both doors read', () => {
    for (const key of [
      'nativeHost', 'providerRegistry', 'modelCatalog', 'engineManager', 'modelManager', 'searchKeyStore',
      'searchService', 'permissionStore', 'stepGuardSettings', 'contextSettings', 'specialistCatalog',
      'claudeAccount', 'openRouterSignIn', 'sessionNamer', 'applyAutomaticTitle', 'sessionState',
    ] as const) {
      expect(runtime[key], key).toBeTruthy();
    }
    // The phone door's slice is a subset of the same object — one runtime, two doors.
    expect(typeof runtime.cleanup).toBe('function');
  });

  it('hands the native host the Full auto check switch, off until switched on', async () => {
    const read = () => (runtime.nativeHost as any).readAutoCheck();
    expect(read()).toBe(false);
    await runtime.stepGuardSettings.updateAutoCheck(true);
    try { expect(read()).toBe(true); }
    finally { await runtime.stepGuardSettings.updateAutoCheck(false); }
  });

  it('routes native skill discovery through the off-thread service', async () => {
    const { sessionDiscovery } = await import('../src/main/session-discovery');
    const discovery = vi.spyOn(sessionDiscovery, 'skills').mockResolvedValue([]);
    try {
      const catalog = await (runtime.nativeHost as any).prepareSkillCatalog(userData);
      expect(discovery).toHaveBeenCalledWith(userData);
      expect(catalog.list()).toEqual([]);
    } finally { discovery.mockRestore(); }
  });

  it('routes an Antigravity chat’s context scan through the off-thread service (without it, no chat would get its record)', async () => {
    const { sessionDiscovery } = await import('../src/main/session-discovery');
    const disk = { projectFiles: [], globalFiles: [], skills: [], mcpServers: [], hookFiles: [] };
    const discovery = vi.spyOn(sessionDiscovery, 'agyContext').mockResolvedValue(disk);
    try {
      const scan = (runtime.agy as any).deps.context?.scan;
      expect(typeof scan).toBe('function');
      expect(await scan('/work/app', '/home/me', [])).toBe(disk);
      expect(discovery).toHaveBeenCalledWith('/work/app', '/home/me', []);
    } finally { discovery.mockRestore(); }
  });

  it('keeps API keys through the platform it was given, in the folder it was given', async () => {
    const ref = await runtime.secretsStore.set('sk-fake-key');
    expect(encrypted).toContain('sk-fake-key');
    expect(await runtime.secretsStore.get(ref)).toBe('sk-fake-key');
    expect(fs.existsSync(path.join(userData, 'native-secrets.json'))).toBe(true);
    expect(fs.readFileSync(path.join(userData, 'native-secrets.json'), 'utf8')).not.toContain('sk-fake-key');
  });

  it("keeps everything it saves about Antigravity in the app's own folder, never loose in the person's home", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-runtime-home-'));
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    const local = await build();
    try {
      const { deps } = local.agy as any;
      (local.agy as any).observe('ready');
      await deps.modelCache.record({ sessionId: 'x', configOptions: [{ id: 'model', currentValue: 'm', options: [{ value: 'm', name: 'M' }] }] });
      await deps.orphanGroups.record(process.pid);
      const own = path.join(home, '.youcoded');
      await vi.waitFor(() => expect(fs.existsSync(path.join(own, 'agy-last-state.json'))).toBe(true));
      expect(fs.readdirSync(own)).toEqual(expect.arrayContaining(['agy-models.json', ...(process.platform === 'win32' ? [] : ['antigravity-groups'])]));
      expect(fs.readdirSync(home).filter((name) => /agy|antigravity/.test(name))).toEqual([]);
    } finally {
      await local.cleanup();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('publishes the naming mode file under the given folder', () => {
    runtime.publishNamingMode();
    expect(fs.existsSync(path.join(userData, 'naming-mode'))).toBe(true);
  });

  it('owns ONE set of shared session maps', () => {
    const state = runtime.sessionState;
    state.sessionIdMap.set('desktop-1', 'claude-1');
    // The namer resolves ids through the same map the handlers write to.
    expect(runtime.sessionState.sessionIdMap.get('desktop-1')).toBe('claude-1');
    state.dispose();
    expect(state.sessionIdMap.size).toBe(0);
  });

  it('cleanup waits for both native teardown and engine stop', async () => {
    const local = await build();
    let finishNative!: () => void;
    let finishEngine!: () => void;
    const native = vi.spyOn(local.nativeHost, 'destroyAll').mockImplementation(() => new Promise<void>(resolve => { finishNative = resolve; }));
    const engine = vi.spyOn(local.engineManager, 'stopAll').mockImplementation(() => new Promise<void>(resolve => { finishEngine = resolve; }));
    let settled = false;
    const cleanup = local.cleanup().then(() => { settled = true; });
    try {
      expect(native).toHaveBeenCalledOnce();
      expect(engine).toHaveBeenCalledOnce();
      finishEngine();
      // Settle the engine promise and its cleanup handlers without a wall-clock sleep.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      finishNative();
      finishEngine();
      await cleanup;
      native.mockRestore();
      engine.mockRestore();
    }
    expect(settled).toBe(true);
  });

  // Per-event paths must not walk the native sessions folder (any non-native id, i.e. every Claude Code chat,
  // would pay a synchronous readdir + lstat of all history). Drives every per-event entry plus a summaries tick
  // and counts listings, never times.
  it('records and names streaming Claude Code chats, and builds summaries, without listing the native sessions folder', async () => {
    const { NativeHome } = await import('../src/main/native-home');
    const list = vi.spyOn(NativeHome.prototype, 'listSessionFiles');
    const ids = Array.from({ length: 17 }, (_, i) => `cc-session-${i}`);
    try {
      for (const id of ids) {
        // A Claude Code chat becomes nameable once a hook names its Claude id (create-runtime namingIdentity).
        runtime.sessionState.sessionIdMap.set(id, `claude-${id}`);
        runtime.records.open(id);
      }
      for (let n = 0; n < 60; n++) {
        for (const id of ids) {
          runtime.records.note(id, 'transcript:event', { type: 'assistant-text', text: `word ${n}` });
          runtime.sessionNamer.noteEvent({ sessionId: id, type: 'user-message', uuid: `u-${id}-${n}`, timestamp: 0, data: { text: `question ${n}` } } as never);
          runtime.sessionNamer.noteEvent({ sessionId: id, type: 'turn-complete', uuid: `t-${id}-${n}`, timestamp: 0, data: {} } as never);
        }
      }
      runtime.records.summaries();
      for (const id of ids) runtime.records.facts(id);
      // settle: the namer's follow-up work is fire-and-forget; its synchronous identity check has run already.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(list).not.toHaveBeenCalled();
    } finally {
      for (const id of ids) { runtime.records.drop(id); runtime.sessionNamer.forget(id); runtime.sessionState.sessionIdMap.delete(id); }
      list.mockRestore();
    }
  });

  it('tells a subscribed door when an automatic title lands (the core never paints windows)', async () => {
    const heard: Array<[string, string]> = [];
    runtime.onTitleApplied((id, title) => heard.push([id, title]));
    const applied = await runtime.applyAutomaticTitle('desktop-1', 'store-1', 'native', 'Hello there', 'stamp-1');
    expect(applied).toBe(true);
    expect(heard).toEqual([['desktop-1', 'Hello there']]);
  });
});

describe('YOUCODED_CHATGPT=0 turns the ChatGPT account off for both doors', () => {
  it('a runtime built with the switch off holds no ChatGPT account, and with it unset holds the one it was given', async () => {
    const { createRuntime } = await import('../src/main/create-runtime');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-runtime-switch-'));
    const account: any = { models: async () => [], refreshModels: async () => {}, status: () => ({ state: 'signed-out' }), usageForStatus: () => null };
    const platform = { openExternal: async () => {}, secretStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }, resolveAskpassPaths: async () => null };
    const build = () => createRuntime({ userDataDir: dir, appVersion: '0.0.0-test', platform, chatgptAuth: account, sessionManager: { getSession: () => undefined } } as any);
    const runtimes: Array<Awaited<ReturnType<typeof build>>> = [];
    try {
      vi.stubEnv('YOUCODED_CHATGPT', '0');
      const off = await build(); runtimes.push(off);
      vi.unstubAllEnvs();
      const on = await build(); runtimes.push(on);
      expect(off.chatgptAuth).toBeNull();
      expect(on.chatgptAuth).toBe(account);
    } finally {
      vi.unstubAllEnvs();
      for (const r of runtimes) await r.cleanup();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
});

