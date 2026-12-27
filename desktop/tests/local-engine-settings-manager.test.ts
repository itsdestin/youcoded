// Local Engine Settings (#388) cases, kept when the file they lived in was rebuilt as scenario files.
import { updateEngineSettings } from '../src/main/engine/engine-config';
import { DEFAULT_ENGINE_SPEED } from '../src/shared/engine-types';
// EngineManager against a faked llama-server router: per-model settings, engine config switches, slot count,
// vision flag. Needs child_process.spawn mocked, hence separate from engine-manager.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { EngineManager } from '../src/main/engine/engine-manager';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';

// Same fake-spawn harness engine-supervisor.test.ts uses — EngineManager's
// ensureRunning() (reached from effectiveContextWindow, set-config, catalog)
// spawns a real llama-server unless child_process.spawn is replaced.
const mockSpawn = vi.fn();
vi.mock('child_process', async (orig) => ({
  ...(await orig() as any),
  spawn: (...args: any[]) => mockSpawn(...args),
}));

// Per-model engine settings: saving them without disturbing a reply.
//
// `~/.youcoded/engine/models.ini` is ONE file for every local model, and `GET /models?reload=1` unloads every
// model whose section changed (downloads, deletes and refreshes all reload), so applying settings at the wrong
// time drops a model mid-answer. "This model is quiet" must use trackedFetch's per-model count: the
// engine-wide `inFlight` lets another model hold it, and the session ref-count never drops with a tab open.
describe('per-model settings', () => {
  const children: any[] = [];
  function makeFakeChild(): ChildProcess {
    const ee = new EventEmitter() as any;
    ee.stdout = new EventEmitter();
    ee.stderr = new EventEmitter();
    ee.kill = vi.fn(() => { setImmediate(() => ee.emit('exit', 0)); return true; });
    ee.pid = 4242;
    children.push(ee);
    return ee;
  }

  const PORT = 9998;
  let root: string;
  let userData: string;
  let cacheDir: string;
  let home: NativeHome;
  let mgr: EngineManager | undefined;

  beforeEach(() => {
    mockSpawn.mockReset();
    children.length = 0;
    mockSpawn.mockImplementation(() => makeFakeChild());
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-model-settings-'));
    userData = path.join(root, 'userData');
    cacheDir = path.join(root, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    // Two models on disk. Both are needed for the question this file exists to
    // answer: "does an apply wait for THIS model, or for the engine?"
    fs.writeFileSync(path.join(cacheDir, 'alpha.gguf'), 'x');
    fs.writeFileSync(path.join(cacheDir, 'beta.gguf'), 'x');
    home = new NativeHome(root);
  });
  afterEach(async () => {
    await mgr?.stopAll();
    // No retries on purpose: stopAll() abandons pending applies and awaits engine.log's close, so ENOTEMPTY
    // here means that cancellation regressed.
    fs.rmSync(root, { recursive: true, force: true });
  });

  function plantInstall(backend = 'cpu') {
    const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-${backend}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'),
      JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server.exe' }));
  }

  /** Every URL fetched, in order, and the model id of every /models/unload. */
  let urls: string[];
  let unloaded: string[];

  function makeFetch() {
    urls = [];
    unloaded = [];
    const f: any = vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      urls.push(url);
      const own = f.streamFor?.(url, init);
      if (own) return own as any;
      if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) } as any;
      if (url.includes('/models/unload')) {
        try { unloaded.push(JSON.parse(String(init?.body)).model); } catch { unloaded.push('?'); }
        return { ok: true, status: 200, json: async () => ({}) } as any;
      }
      // Both models listed, so ensureServable is satisfied and never fires a
      // rescan of its own — a stray reload would be counted as ours.
      if (url.includes('/models')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [
            { id: 'alpha', status: { value: 'unloaded' } },
            { id: 'beta', status: { value: 'unloaded' } },
          ] }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
    });
    return f;
  }

  function makeManager(fetchImpl: any, extra: Record<string, unknown> = {}) {
    return new EngineManager(home, userData, PORT, {
      fetchImpl,
      probeChip: async () => ({ vendor: null, gfxTarget: null }),
      supervisorOpts: { pidOnPort: () => 4242, exeForPid: () => null, readyDeadlineMs: 2_000, readyPollMs: 5 },
      configApplyPollMs: 2,
      // Longer than any wait in this file, and than waitFor's 15 s default: a short bound would let "applied
      // without waiting" pass as "applied". The bound test sets its own.
      configApplyMaxWaitMs: 60_000,
      // The real save-time flag check SPAWNS llama-server; there is no binary here.
      checkFlags: async () => ({ ok: true as const }),
      ...extra,
    });
  }

  // Spelled out rather than imported from model-presets: this file asserts WHERE
  // the preset lands, and reusing the function under test to say where to look
  // would make that assertion vacuous.
  const engineSection = () => ((home.readJson('config.json') as any)?.engine ?? {});
  const storedFor = (id: string) => engineSection().models?.[id];


  async function plantConfig(models: Record<string, unknown> = {}) {
    await home.mutateJson('config.json', () => ({
      v: 1, engine: { cacheDir, contextSize: 32_768, models },
    }));
  }

  // ---------------------------------------------------------------------------
  // A streaming reply for a NAMED model, held open by the test.
  // ---------------------------------------------------------------------------


  describe('models:set-settings — the save writes config, and NOTHING else', () => {

    it('refuses a value out of range and saves nothing', async () => {
      plantInstall();
      await plantConfig();
      mgr = makeManager(makeFetch());
      await expect(mgr.setModelSettings('alpha', { topP: 7 })).rejects.toThrow('number from 0 to 1');
      await expect(mgr.setConfig({ speed: { threads: 100_000 } })).rejects.toThrow('Processor threads');
      await expect(mgr.setConfig({ speed: { compress: 'both' } })).rejects.toThrow("isn't available");
      expect(storedFor('alpha')).toBeUndefined();
      expect(engineSection().speed).toBeUndefined();
    });

    it('an every-model change the engine refuses is thrown in its words and saves nothing', async () => {
      plantInstall();
      await plantConfig();
      mgr = makeManager(makeFetch(), { checkFlags: async () => ({ ok: false as const, message: 'invalid device: Bogus0' }) });
      await expect(mgr.setConfig({ contextSize: 8_192, speed: { chunk: 'large' } })).rejects.toThrow('invalid device: Bogus0');
      expect(engineSection().contextSize).toBe(32_768);
      expect(engineSection().speed).toBeUndefined();
    });

    it('records only what a save changed, and undo puts it back without leaving a new change', async () => {
      plantInstall();
      await plantConfig({ alpha: { topK: 5, lastChange: { at: 1, before: { topK: null } } } });
      mgr = makeManager(makeFetch());
      const saved = await mgr.setModelSettings('alpha', { topK: 5, temperature: 0.3 });
      // Merged with what was already waiting to be undone: the oldest value of each field.
      expect(saved.lastChange?.before).toEqual({ temperature: null, topK: null });
      const undone = await mgr.undoLastChange('alpha');
      expect(undone.temperature).toBeNull();
      expect(undone.topK).toBeNull();
      expect(undone.lastChange).toBeUndefined();
      await expect(mgr.undoLastChange('alpha')).rejects.toThrow('nothing to undo');
    });

    it('keeps the oldest value across saves, and an engine-changing save drops the old failure note', async () => {
      plantInstall();
      await plantConfig({ alpha: { lastLoadError: 'old words' } });
      mgr = makeManager(makeFetch());
      const first = await mgr.setModelSettings('alpha', { contextLength: 8_192 });
      expect(first.lastLoadError).toBeUndefined();
      await mgr.setModelSettings('alpha', { contextLength: 4_096 });
      const third = await mgr.setModelSettings('alpha', { temperature: 0.4 });
      expect(third.lastChange?.before).toEqual({ contextLength: null, temperature: null });
      const undone = await mgr.undoLastChange('alpha');
      expect(undone.contextLength).toBeNull();
      expect(undone.temperature).toBeNull();
      expect(undone.lastChange).toBeUndefined();
    });

    it('two saves at once both land, and neither writes over the other', async () => {
      plantInstall();
      await plantConfig();
      mgr = makeManager(makeFetch(), {
        checkFlags: async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true as const }; },
      });
      await Promise.all([mgr.setModelSettings('alpha', { temperature: 0.3 }), mgr.setModelSettings('alpha', { topK: 9 })]);
      expect(storedFor('alpha')).toMatchObject({ temperature: 0.3, topK: 9 });
      expect(storedFor('alpha').lastChange.before).toEqual({ temperature: null, topK: null });
    });

    it('a check the engine never answers saves nothing and says so', async () => {
      plantInstall();
      await plantConfig();
      mgr = makeManager(makeFetch(), {
        checkFlags: async () => ({ ok: false as const, unanswered: true as const, message: 'no answer after 15 seconds' }),
      });
      const words = 'The local engine did not answer the check, so nothing was changed. (no answer after 15 seconds)';
      await expect(mgr.setModelSettings('alpha', { topK: 9 })).rejects.toThrow(words);
      await expect(mgr.setConfig({ contextSize: 8_192 })).rejects.toThrow(words);
      expect(storedFor('alpha')).toBeUndefined();
      expect(engineSection().contextSize).toBe(32_768);
    });

    it('refuses a context length above the cap', async () => {
      plantInstall();
      await plantConfig();
      mgr = makeManager(makeFetch());
      await expect(mgr.setModelSettings('alpha', { contextLength: 3_000_000_000 })).rejects.toThrow('at most 1048576 tokens');
      await expect(mgr.setConfig({ contextSize: 3_000_000_000 })).rejects.toThrow('at most 1048576 tokens');
      expect(storedFor('alpha')).toBeUndefined();
    });

    it('without an engine, typed options are refused and the other controls still save', async () => {
      await plantConfig();
      mgr = makeManager(makeFetch());
      await expect(mgr.setModelSettings('alpha', { extraFlags: '--mlock' })).rejects.toThrow("isn't installed");
      await mgr.setModelSettings('alpha', { topK: 9 });
      expect(storedFor('alpha')).toMatchObject({ topK: 9 });
    });

    it('a saved chip the engine no longer lists does not block other every-model changes', async () => {
      plantInstall();
      await plantConfig();
      await home.mutateJson('config.json', (c: any) => ({ ...c, engine: { ...c.engine, speed: { device: 'CUDA0' } } }));
      const seen: (readonly string[] | undefined)[] = [];
      mgr = makeManager(makeFetch(), {
        listDevices: async () => ({ devices: [{ backend: 'Vulkan0', name: 'Chip', isGpu: true }] }),
        checkFlags: async (o: { args?: readonly string[] }) => { seen.push(o.args); return { ok: true as const }; },
      });
      await mgr.setConfig({ contextSize: 8_192 });
      expect(seen[0]).not.toContain('--device');
      expect((await mgr.engineSettingsFacts()).storedDevice).toBe('CUDA0');
      await mgr.registryHook().ensureRunning();
      expect(mockSpawn.mock.calls.at(-1)![1]).not.toContain('--device');
    });

    it('marks a speed test stale when an every-model setting is saved during it, warm-up first', async () => {
      plantInstall();
      await plantConfig();
      const bodies: string[] = [];
      const fetchImpl: any = makeFetch();
      fetchImpl.streamFor = (url: string, init: any) => {
        if (!url.includes('/chat/completions')) return undefined;
        bodies.push(String(init.body));
        const reply = () => new Response(JSON.stringify({ timings: { prompt_per_second: 1, predicted_per_second: 1 } }), { status: 200 });
        // The every-model save lands while the measured request is out: the reply waits for it, or the order is a race.
        return bodies.length === 2
          ? Promise.resolve(updateEngineSettings(home, { speed: { chunk: 'large' } })).then(reply)
          : reply();
      };
      mgr = makeManager(fetchImpl);
      const saved = await mgr.speedTest('alpha');
      expect(bodies).toHaveLength(2);
      expect(JSON.parse(bodies[0]).messages[0].content).not.toBe(JSON.parse(bodies[1]).messages[0].content);
      expect(saved.speedTest?.settingsChanged).toBe(true);
    });

    it('a speed test keeps the previous result only across a settings change', async () => {
      plantInstall();
      await plantConfig();
      let speed = 10;
      const fetchImpl: any = makeFetch();
      fetchImpl.streamFor = (url: string) => (url.includes('/chat/completions')
        ? new Response(JSON.stringify({ timings: { prompt_per_second: speed, predicted_per_second: speed } }), { status: 200 })
        : undefined);
      mgr = makeManager(fetchImpl);
      const first = await mgr.speedTest('alpha');
      expect(first.speedTest?.previous).toBeUndefined();
      speed = 20;
      expect((await mgr.speedTest('alpha')).speedTest?.previous).toBeUndefined();
      await mgr.setModelSettings('alpha', { temperature: 0.3 });
      await vi.waitFor(() => { expect(mgr!.modelSettings('alpha').pendingApply).toBeFalsy(); });
      speed = 30;
      const after = (await mgr.speedTest('alpha')).speedTest!;
      expect(JSON.stringify(after.previous)).toContain('20');
      expect(JSON.stringify(after.latest)).toContain('30');
      expect(after.settingsChanged).toBeUndefined();
    });
  });
});

// `engine:set-config`, the one write for every engine-wide setting, and the wait that keeps it from killing a
// reply: `EngineSupervisor.stop()` has no in-flight guard, so an immediate restart SIGTERMs llama-server
// mid-answer. A model in use reloads on its next message.
describe('engine:set-config', () => {
  const children: any[] = [];
  function makeFakeChild(): ChildProcess {
    const ee = new EventEmitter() as any;
    ee.stdout = new EventEmitter();
    ee.stderr = new EventEmitter();
    ee.kill = vi.fn(() => { setImmediate(() => ee.emit('exit', 0)); return true; });
    ee.pid = 4242;
    children.push(ee);
    return ee;
  }

  const PORT = 9999;
  let root: string;
  let userData: string;
  let cacheDir: string;
  let home: NativeHome;
  let mgr: EngineManager | undefined;

  beforeEach(() => {
    mockSpawn.mockReset();
    children.length = 0;
    mockSpawn.mockImplementation(() => makeFakeChild());
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-set-config-'));
    userData = path.join(root, 'userData');
    cacheDir = path.join(root, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    home = new NativeHome(root);
  });
  afterEach(async () => {
    await mgr?.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function plantInstall(backend = 'cpu') {
    const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-${backend}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'),
      JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server.exe' }));
  }

  /** Every URL the manager or the supervisor fetched, in order. */
  let urls: string[];

  /** /health answers ok; everything else answers an empty JSON body. A caller can
   *  hand back its own Response for one URL prefix (the streaming reply below). */
  function makeFetch(special?: (url: string) => Response | undefined) {
    urls = [];
    const f: any = vi.fn(async (input: any, _init?: any) => {
      const url = String(input);
      urls.push(url);
      const own = special?.(url);
      if (own) return own as any;
      if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) } as any;
      // A test can make the reload fail the way the engine really fails it: the
      // router answers 500 and goes on serving the OLD presets.
      if (url.includes('reload=1') && f.reloadFails) return f.reloadFails as any;
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
    });
    return f;
  }

  function makeManager(fetchImpl: any, extra: Record<string, unknown> = {}) {
    return new EngineManager(home, userData, PORT, {
      fetchImpl,
      // A chip probe that answers instantly: status() warms it, and the real one
      // shells out to nvidia-smi / ldconfig.
      probeChip: async () => ({ vendor: null, gfxTarget: null }),
      supervisorOpts: { pidOnPort: () => 4242, exeForPid: () => null, readyDeadlineMs: 2_000, readyPollMs: 5 },
      // A suite cannot spend the real ten minutes proving the bound exists.
      configApplyPollMs: 2,
      configApplyMaxWaitMs: 5_000,
      // The real save-time check SPAWNS llama-server; spawn here is the engine's own fake.
      checkFlags: async () => ({ ok: true as const }),
      ...extra,
    });
  }

  // Spelled out rather than imported from model-presets: this test is asserting
  // WHERE the engine's preset file lands, and reusing the function under test to
  // say where to look would make that assertion vacuous.
  const presetPath = () => path.join(root, '.youcoded', 'engine', 'models.ini');
  const engineSection = () => ((home.readJson('config.json') as any)?.engine ?? {});
  const settled = () => new Promise((r) => setTimeout(r, 40));

  // ---------------------------------------------------------------------------
  // A streaming reply held open by the test.
  // ---------------------------------------------------------------------------
  /** Boots the engine and holds a tracked streaming request until `finish()`; returns what the caller
   *  received, to prove the reply survived. */
  async function startStreamingReply(m: EngineManager, fetchImpl: any) {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    // The chat request answers with that stream; everything else keeps the
    // default behaviour above.
    (fetchImpl as any).streamFor = (url: string) => (url.includes('/chat/completions')
      ? new Response(source, { status: 200 })
      : undefined);

    const hook = m.registryHook();
    await hook.ensureRunning();
    const tracked = hook.fetchImpl();
    const res = await tracked(`http://127.0.0.1:${PORT}/v1/chat/completions`, { method: 'POST' } as any);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let text = '';
    const decoder = new TextDecoder();
    const drain = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += decoder.decode(value);
      }
    })();
    controller.enqueue(encoder.encode('the first half '));
    await vi.waitFor(() => { expect(text).toBe('the first half '); });
    return {
      received: () => text,
      finish: async () => {
        controller.enqueue(encoder.encode('and the second.'));
        controller.close();
        await drain;
      },
    };
  }

  describe('engine:set-config — a speed switch waits for the reply to finish', () => {
    it('does not kill a streaming reply, and restarts the moment it ends', async () => {
      plantInstall();
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir, contextSize: 32_768 } }));
      let stream: ((url: string) => Response | undefined) | undefined;
      const fetchImpl: any = makeFetch((url) => stream?.(url));
      stream = (url) => (fetchImpl.streamFor ? fetchImpl.streamFor(url) : undefined);
      mgr = makeManager(fetchImpl);

      const reply = await startStreamingReply(mgr, fetchImpl);
      expect(children).toHaveLength(1);
      const firstChild = children[0];

      await mgr.setConfig({ speed: { speculative: false } });

      // The VALUE is saved immediately — waiting to apply it is not waiting to
      // save it, or a crash in between would lose the user's answer.
      expect(engineSection().speed).toEqual({ speculative: false });
      expect(mgr.status().configApplyPending).toBe(true);
      expect(mgr.status().speed).toEqual({ ...DEFAULT_ENGINE_SPEED, speculative: false });

      // Long enough for ~20 poll intervals to have passed.
      await settled();
      expect(firstChild.kill).not.toHaveBeenCalled();
      expect(mgr.status().configApplyPending).toBe(true);

      // The reply arrives whole — this is the thing the restart would have cut.
      await reply.finish();
      expect(reply.received()).toBe('the first half and the second.');

      await vi.waitFor(() => { expect(mgr!.status().configApplyPending).toBe(false); });
      expect(firstChild.kill).toHaveBeenCalled();
      // It was RUNNING, so it comes back — the user's next message must not pay
      // for a boot they did not ask for.
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      expect(mgr.status().state).toBe('running');
      expect(mgr.status().configApplyError).toBeNull();
    });

    it('applies anyway once the wait runs out — a stream that never ends cannot park a setting forever', async () => {
      plantInstall();
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir, contextSize: 32_768 } }));
      let stream: ((url: string) => Response | undefined) | undefined;
      const fetchImpl: any = makeFetch((url) => stream?.(url));
      stream = (url) => (fetchImpl.streamFor ? fetchImpl.streamFor(url) : undefined);
      // 30 ms stands in for the shipped ten minutes (design §C2's bound).
      mgr = makeManager(fetchImpl, { configApplyMaxWaitMs: 30 });

      await startStreamingReply(mgr, fetchImpl);   // deliberately never finished
      const firstChild = children[0];

      await mgr.setConfig({ speed: { compress: 'half' } });
      await vi.waitFor(() => { expect(mgr!.status().configApplyPending).toBe(false); });
      expect(firstChild.kill).toHaveBeenCalled();
    });
  });

  describe('engine:set-config — one action per wait, however many changes', () => {
    /** Boot, hold a reply open, and hand back the fixtures the probes need. */
    async function bootWithStream() {
      plantInstall();
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir, contextSize: 32_768 } }));
      let stream: ((url: string) => Response | undefined) | undefined;
      const fetchImpl: any = makeFetch((url) => stream?.(url));
      stream = (url) => (fetchImpl.streamFor ? fetchImpl.streamFor(url) : undefined);
      mgr = makeManager(fetchImpl);
      const reply = await startStreamingReply(mgr, fetchImpl);
      return { fetchImpl, reply };
    }

    it('a context length and a switch in ONE patch cost one restart and NO reload', async () => {
      const { reply } = await bootWithStream();
      urls.length = 0;

      await mgr!.setConfig({ contextSize: 8_192, speed: { compress: 'half' } });
      await reply.finish();
      await vi.waitFor(() => { expect(mgr!.status().configApplyPending).toBe(false); });
      await settled();      // same reason as the probe above

      // The preset carries the new context length…
      expect(fs.readFileSync(presetPath(), 'utf8')).toBe('[*]\nctx-size = 8192\nsleep-idle-seconds = 900\n');
      // …and the fresh process reads it on the way up, so asking the router that
      // is about to be torn down to re-read it would be work for nothing.
      expect(urls.filter((u) => u.includes('reload=1'))).toEqual([]);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      expect(engineSection()).toMatchObject({ contextSize: 8_192, speed: { compress: 'half' } });
    });
  });
});
