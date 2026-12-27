// EngineManager against a running router (child_process.spawn faked): the context window and slot count it reads off
// /props, per-model settings, engine-wide settings, what is held back while a reply streams, and the vision flag.
// Real-spawn behaviour (install, folders, downloads) lives in tests/engine-lifecycle.test.ts.
import { DEFAULT_ENGINE_SPEED } from '../src/shared/engine-types';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import { EngineManager, resolveSlotCount } from '../src/main/engine/engine-manager';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';
import { makeRig, plantInstall, fakeChild, routerFetch, routerRow, routerManager, streamingReply, PORT, type Rig } from './helpers/engine-rig';

const mockSpawn = vi.fn();
vi.mock('child_process', async (orig) => ({ ...(await orig() as any), spawn: (...a: any[]) => mockSpawn(...a) }));

let rig: Rig; let m: EngineManager | undefined; const children: any[] = [];
beforeEach(() => {
  mockSpawn.mockReset(); children.length = 0;
  mockSpawn.mockImplementation(() => { const c = fakeChild(); children.push(c); return c; });
  rig = makeRig('engine-route-'); fs.writeFileSync(path.join(rig.cacheDir, 'alpha.gguf'), 'x'); fs.writeFileSync(path.join(rig.cacheDir, 'beta.gguf'), 'x');
});
afterEach(async () => { await m?.stopAll(); m = undefined; await rig.cleanup(); });

const readPreset = () => { try { return fs.readFileSync(rig.presetPath, 'utf8'); } catch { return ''; } };
const engineCfg = () => ((rig.home.readJson('config.json') as any)?.engine ?? {});
const storedFor = (id: string) => engineCfg().models?.[id];
const settled = () => new Promise((r) => setTimeout(r, 40));
const BARE = '[*]\nctx-size = 32768\nsleep-idle-seconds = 900\n'; // what a freshly booted engine writes when no model has settings
const plantConfig = (models: Record<string, unknown> = {}, extra: object = {}) =>
  rig.home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir: rig.cacheDir, contextSize: 32_768, models, ...extra } }));
const plant = () => plantInstall(rig.userData);
const pendingFalse = () => vi.waitFor(() => { expect(m!.status().configApplyPending).toBe(false); });
/** Boot with both models on disk and a reply streaming for `modelId` (null: a request that names no model). */
async function boot(modelId: string | null, extra: Record<string, unknown> = {}) {
  plant(); await plantConfig();
  const f = routerFetch(); m = routerManager(rig, f, extra);
  return { f, reply: await streamingReply(m, f, modelId) };
}
/** First child dies reading the preset; the supervisor retries without it (or without the offending section). */
async function bootAfterCrash(models: Record<string, unknown>, stderrLine: string) {
  plant(); await plantConfig(models);
  const first = fakeChild(), second = fakeChild();
  mockSpawn.mockReset(); mockSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
  let dead = false; const f = routerFetch(); const inner = f.getMockImplementation()!;
  f.mockImplementation(async (i: any, init?: any) => { if (!dead) throw new Error('ECONNREFUSED'); return inner(i, init); });
  m = routerManager(rig, f, { supervisorOpts: { pidOnPort: () => 4242, exeForPid: () => null, readyDeadlineMs: 5_000, readyPollMs: 5 } });
  const booting = m.registryHook().ensureRunning();
  // WHY staged once the first child EXISTS: the supervisor reads model headers before it spawns.
  void vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1)).then(() => { first.stderr!.emit('data', Buffer.from(stderrLine)); dead = true; first.emit('exit', 1); });
  await booting;
  expect(mockSpawn).toHaveBeenCalledTimes(2);
  return f;
}

describe('the context window and slot count the engine reports', () => {
  it('resolveSlotCount: a positive integer is read, anything absent, zero, negative or non-numeric is unknown', () => {
    expect([resolveSlotCount(4), resolveSlotCount(1)]).toEqual([4, 1]);
    for (const bad of [undefined, 0, '4', NaN, null, -1]) expect(resolveSlotCount(bad as never)).toBeNull();
  });

  // WHY the router is asked GET /models first: naming a model in /props?model= AUTOLOADS it (gigabytes into memory, and
  // possibly evicting the model a live chat uses). So only a `loaded` model is named; every other case takes the instant
  // model-less /props (n_ctx 0 -> the configured -c, no slot field -> unknown).
  const named = (id: string) => `http://127.0.0.1:${PORT}/props?model=${encodeURIComponent(id)}`;
  const BARE_PROPS = `http://127.0.0.1:${PORT}/props`;
  const body = (n_ctx: number, slots: object = { total_slots: 4 }) => ({ default_generation_settings: { n_ctx }, ...slots });
  it.each([
    // [what the case shows, listed models, /props?model body, config, asked id, expected, props URLs fetched]
    ['a LOADED model: both numbers from one named read (full -c, 4 slots)', [routerRow('Q', 'loaded')], body(16_384), { contextSize: 16_384 }, 'Q', { contextLength: 16_384, totalSlots: 4 }, [named('Q')]],
    ['under --parallel the engine\'s own n_ctx is passed through, not second-guessed', [routerRow('Q', 'loaded')], body(4096), { contextSize: 16_384 }, 'Q', { contextLength: 4096, totalSlots: 4 }, [named('Q')]],
    ['an UNLOADED model never gets the named read', [routerRow('Q', 'unloaded')], body(16_384), { contextSize: 128_000 }, 'Q', { contextLength: 128_000, totalSlots: null }, [BARE_PROPS]],
    ['a SLEEPING model is treated like an unloaded one (naming it would wake it)', [routerRow('Q', 'sleeping')], body(16_384), { contextSize: 128_000 }, 'Q', { contextLength: 128_000, totalSlots: null }, [BARE_PROPS]],
    ['a model the router never listed takes the model-less path', [routerRow('other', 'loaded')], body(16_384), { contextSize: 128_000 }, 'never-scanned', { contextLength: 128_000, totalSlots: null }, [BARE_PROPS]],
    ['an id with spaces and slashes is URL-encoded; an older build\'s string status and n_slots still read', [{ id: 'gemma 4/E2B-it-Q8_0', status: 'loaded' }], body(16_384, { n_slots: 4 }), { contextSize: 32_768 }, 'gemma 4/E2B-it-Q8_0', { contextLength: 16_384, totalSlots: 4 }, [named('gemma 4/E2B-it-Q8_0')]],
    ['total_slots wins over a stray n_slots', [routerRow('Q', 'loaded')], body(16_384, { total_slots: 4, n_slots: 1 }), { contextSize: 16_384 }, 'Q', { contextLength: 16_384, totalSlots: 4 }, [named('Q')]],
    ['no slot field at all is unknown, not a guess, while context still resolves', [routerRow('Q', 'loaded')], body(64_000, {}), { contextSize: 64_000 }, 'Q', { contextLength: 64_000, totalSlots: null }, [named('Q')]],
    ['a literal total_slots: 0 is unknown, like n_ctx 0', [routerRow('Q', 'loaded')], { model_path: 'none', n_ctx: 0, total_slots: 0 }, { contextSize: 128_000 }, 'Q', { contextLength: 128_000, totalSlots: null }, [named('Q')]],
    ['an unloaded model falls back to ITS OWN configured length (sizing a 128k model at the default empties the window)', [], {}, { contextSize: 32_768, models: { big: { contextLength: 131_072 } } }, 'big', { contextLength: 131_072, totalSlots: null }, [BARE_PROPS]],
    ['a model with no setting of its own uses the engine-wide length', [], {}, { contextSize: 64_000, models: { other: { contextLength: 131_072 } } }, 'plain', { contextLength: 64_000, totalSlots: null }, [BARE_PROPS]],
    ['a live reading beats what was configured (the server clamped for memory)', [routerRow('clamped', 'loaded')], body(8_192, {}), { contextSize: 32_768, models: { clamped: { contextLength: 131_072 } } }, 'clamped', { contextLength: 8_192, totalSlots: null }, [named('clamped')]],
  ])('%s', async (_n, models, namedProps, cfg, id, expected, propsUrls) => {
    plant(); await plantConfig((cfg as any).models ?? {}, { contextSize: (cfg as any).contextSize });
    const f = routerFetch(); f.models = models; f.namedProps = namedProps; m = routerManager(rig, f);
    expect(await m.effectiveContextWindow(id as string)).toEqual(expected);
    expect(f.urls.filter((u: string) => new URL(u).pathname === '/props')).toEqual(propsUrls);
    expect(f.reloads()).toEqual([]); // ?reload=1 forces a disk rescan: the engine rule forbids it on this path
  });

  it('no engine installed yet: the conservative unknown default', async () => {
    m = new EngineManager(rig.home, rig.userData, 9999);
    expect(await m.effectiveContextWindow('some-model')).toEqual({ contextLength: 32_768, totalSlots: null });
  });
});

// `models.ini` is ONE file shared by every model and `GET /models?reload=1` unloads every model whose section changed.
// So writing a model's new settings at save time (or on someone else's reload) would cut the reply being read.
describe('per-model settings: saved at once, applied after that model\'s reply', () => {
  it('a save writes config only; the engine file is untouched until the reply ends, then the model reloads once and the reply arrives whole', async () => {
    const { f, reply } = await boot('alpha');
    expect(readPreset()).toBe(BARE); f.urls.length = 0;
    const saved = await m!.setModelSettings('alpha', { contextLength: 8_192, keepLoaded: true });
    expect(saved).toMatchObject({ contextLength: 8_192, keepLoaded: true, pendingApply: true }); // a crash now must not lose the answer
    expect(storedFor('alpha')).toMatchObject({ contextLength: 8_192, pendingApply: true });
    expect([readPreset(), f.reloads(), f.unloaded]).toEqual([BARE, [], []]); // whole file, not a substring
    await reply.finish();
    await vi.waitFor(() => { expect(readPreset()).toBe(`${BARE}\n[alpha]\nctx-size = 8192\nsleep-idle-seconds = -1\n`); }, { timeout: 2_000 });
    expect(storedFor('alpha').pendingApply).toBeUndefined();
    expect([f.reloads(), f.unloaded, reply.received()]).toEqual([expect.any(Array), ['alpha'], 'the first half and the second.']);
    expect(f.reloads()).toHaveLength(1);
  });

  it('the apply waits for THIS model\'s reply only: a quiet model lands while another streams, an unnamed request holds nothing, two saves cost one apply', async () => {
    // WHY: gating on the engine-wide busy count would park alpha behind beta's reply.
    let { f, reply } = await boot('beta'); f.urls.length = 0;
    await m!.setModelSettings('alpha', { contextLength: 4_096 });
    await vi.waitFor(() => { expect(readPreset()).toBe(`${BARE}\n[alpha]\nctx-size = 4096\n`); }, { timeout: 2_000 });
    expect(f.unloaded).toEqual(['alpha']);
    expect(storedFor('alpha').pendingApply).toBeUndefined();
    await reply.finish();
    expect([reply.received(), f.unloaded]).toEqual(['the first half and the second.', ['alpha']]); // beta was never unloaded
    await m!.stopAll(); await rig.cleanup(); rig = makeRig('engine-route-'); fs.writeFileSync(path.join(rig.cacheDir, 'alpha.gguf'), 'x'); fs.writeFileSync(path.join(rig.cacheDir, 'beta.gguf'), 'x');

    ({ f, reply } = await boot(null)); // the request's body names no model, so alpha's count is 0
    await m!.setModelSettings('alpha', { contextLength: 4_096 });
    await vi.waitFor(() => { expect(readPreset()).toBe(`${BARE}\n[alpha]\nctx-size = 4096\n`); }, { timeout: 2_000 });
    await reply.finish();
    await m!.stopAll(); await rig.cleanup(); rig = makeRig('engine-route-'); fs.writeFileSync(path.join(rig.cacheDir, 'alpha.gguf'), 'x');

    ({ f, reply } = await boot('alpha')); f.urls.length = 0;
    await m!.setModelSettings('alpha', { keepLoaded: true });
    await m!.setModelSettings('alpha', { keepLoaded: false }); // toggled back: net zero
    await settled();
    expect([f.reloads(), f.unloaded, readPreset()]).toEqual([[], [], BARE]); // its own reply is streaming: nothing yet
    await reply.finish();
    await vi.waitFor(() => { expect(f.reloads()).toHaveLength(1); }, { timeout: 2_000 });
    await settled(); // settle: a SECOND apply would land just after the first
    expect([f.reloads().length, f.unloaded, readPreset(), storedFor('alpha').pendingApply]).toEqual([1, ['alpha'], BARE, undefined]);
  });

  it('each model gets its own full wait, re-saving does not push the deadline out, and a stream that never ends cannot park a setting forever', async () => {
    // WHY long bound and gap: a missing per-model deadline must be what fails this, never machine speed.
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f, { configApplyMaxWaitMs: 2_000 });
    await streamingReply(m, f, 'alpha'); await streamingReply(m, f, 'beta'); // both wedged, never finished
    await m.setModelSettings('alpha', { contextLength: 4_096 });
    await new Promise((r) => setTimeout(r, 1_000));
    await m.setModelSettings('alpha', { contextLength: 5_120 }); // joins the wait the first save bought
    await m.setModelSettings('beta', { contextLength: 8_192 });  // starts its own
    await vi.waitFor(() => { expect(f.unloaded).toContain('alpha'); }, { timeout: 5_000 });
    expect(f.unloaded).not.toContain('beta'); // with one shared deadline beta's reply would be cut early
    expect(readPreset()).toContain('[alpha]\nctx-size = 5120'); // one apply, carrying the LAST value
    await vi.waitFor(() => { expect(f.unloaded).toContain('beta'); }, { timeout: 5_000 });
  });

  it('what a save may change: no-ops never mark pending, models are isolated, a dismissal records the resolved length, forged fields are ignored', async () => {
    plant(); await plantConfig({ alpha: { contextLength: 8_192, keepLoaded: false, gpuLayers: 'auto', extraFlags: '' } });
    m = routerManager(rig, routerFetch());
    expect((await m.setModelSettings('alpha', { contextLength: 8_192, keepLoaded: false })).pendingApply).toBeUndefined();
    await settled(); expect(readPreset()).toBe(''); // never booted, never written
    await m.setModelSettings('beta', { keepLoaded: true });
    expect(storedFor('alpha')).toMatchObject({ contextLength: 8_192 }); // WHY: the old writer replaced the whole section
    await m.setModelSettings('beta', { dismissMemoryWarning: true });
    expect(storedFor('beta').memoryWarningDismissed).toMatchObject({ contextLength: 32_768 }); // no own length: the engine-wide one
    await m.setModelSettings('alpha', { dismissMemoryWarning: true });
    expect(storedFor('alpha').memoryWarningDismissed).toMatchObject({ contextLength: 8_192 });
    await m.setModelSettings('alpha', { dismissMemoryWarning: false });
    expect(storedFor('alpha').memoryWarningDismissed).toBeNull();
    // WHY: a remote client is a browser on the network; the patch arrives untyped, so forged app-owned fields must not stick.
    const saved = await m.setModelSettings('gamma', { keepLoaded: true, pendingApply: true, lastLoadError: 'never said', memoryWarningDismissed: { at: 1, contextLength: 999_999 } } as never);
    expect([saved.lastLoadError, saved.memoryWarningDismissed, saved.keepLoaded]).toEqual([undefined, null, true]);
    await plantConfig({ alpha: { pendingApply: true, lastLoadError: 'failed to load model: out of device memory' } });
    expect(m.modelSettings('alpha')).toMatchObject({ pendingApply: true, lastLoadError: 'failed to load model: out of device memory' }); // the dialog reads these
  });

  it('refuses a too-small context, malformed flags, app-owned flags and a flag the binary rejects, writing nothing', async () => {
    plant(); await plantConfig();
    m = routerManager(rig, routerFetch());
    for (const [patch, re] of [[{ contextLength: 512 }, /1024/], [{ extraFlags: 'not-a-flag' }, /not-a-flag/], [{ extraFlags: '--ctx-size 999' }, /--ctx-size/]] as const) {
      await expect(m.setModelSettings('alpha', patch)).rejects.toThrow(re);
    }
    const strict = routerManager(rig, routerFetch(), { checkFlags: async () => ({ ok: false as const, message: "option 'not-a-real-flag' not recognized in preset 'alpha'" }) });
    await expect(strict.setModelSettings('alpha', { extraFlags: '--not-a-real-flag 7' })).rejects.toThrow(/not-a-real-flag.*not recognized/);
    expect(storedFor('alpha')).toBeUndefined();
  });
});

describe('an engine-wide change cannot ride out on somebody else\'s reload', () => {
  it('a finished download does not apply a deferred context change; a quiet model\'s apply does not smuggle it either; it lands after the reply', async () => {
    const { f, reply } = await boot('alpha');
    await m!.setConfig({ contextSize: 65_536 }); // correctly deferred behind the streaming reply
    expect([engineCfg().contextSize, m!.status().configApplyPending]).toEqual([65_536, true]);
    f.urls.length = 0;
    await m!.refreshModels(); // what a finished download calls
    // WHY: `[*]` is inherited by every model with no section; writing it here would cut the reply with nothing tying it to the setting.
    expect([readPreset(), f.reloads().length, f.unloaded]).toEqual([BARE, 1, []]);
    await m!.setModelSettings('beta', { contextLength: 4_096 }); // quiet: lands now, but with the OLD engine-wide value
    await vi.waitFor(() => { expect(f.unloaded).toEqual(['beta']); }, { timeout: 2_000 });
    expect(readPreset()).toBe(`${BARE}\n[beta]\nctx-size = 4096\n`);
    await reply.finish();
    expect(reply.received()).toBe('the first half and the second.');
    await vi.waitFor(() => { expect(readPreset()).toMatch(/^\[\*\]\nctx-size = 65536\nsleep-idle-seconds = 900\n/); }, { timeout: 2_000 });
  });

  it('refreshModels lands only IDLE models\' changes; the busy one stays pending', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f, { configApplyPollMs: 60_000 }); // the waiter sleeps: what lands is what refresh merged
    const a = await streamingReply(m, f, 'alpha'); const b = await streamingReply(m, f, 'beta');
    await m.setModelSettings('alpha', { contextLength: 4_096 }); await m.setModelSettings('beta', { contextLength: 16_384 });
    expect(readPreset()).toBe(BARE);
    await b.finish(); f.urls.length = 0; f.unloaded.length = 0;
    await m.refreshModels();
    expect(storedFor('beta').pendingApply).toBeUndefined();
    expect(f.unloaded).toEqual(['beta']);
    expect(readPreset()).toBe(`${BARE}\n[beta]\nctx-size = 16384\n`); // alpha's section absent, so the router's diff leaves it loaded
    expect(storedFor('alpha').pendingApply).toBe(true);
    await a.finish(); expect(a.received()).toBe('the first half and the second.');
  });
});

describe('an engine running without its preset file, and a fresh engine reading saved changes', () => {
  it('a fallback boot applies nothing, keeps pending changes, and tells the card why (the engine\'s reason)', async () => {
    const f = await bootAfterCrash({ alpha: { contextLength: 4_096, pendingApply: true } }, '0.00.050.247 E srv    llama_server: failed to parse server config file: models.ini');
    expect(m!.status()).toMatchObject({ modelSettingsInForce: false, modelSettingsError: 'failed to parse server config file: models.ini' });
    f.urls.length = 0;
    await m!.setModelSettings('beta', { contextLength: 4_096 }); await settled();
    // WHY: this engine never opened models.ini, so a reload could not read the change and the unload would cost a model load for nothing.
    expect([f.reloads(), f.unloaded, storedFor('beta').pendingApply, storedFor('alpha').pendingApply]).toEqual([[], [], true, true]);
  });

  it('a preset the app could not WRITE carries the OS error to the card; a normal boot reports in force, a stopped engine reports nothing, and a restart clears a stale pending flag', async () => {
    plant(); await plantConfig();
    const err = "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'";
    const bad = routerManager(rig, routerFetch(), { supervisorOpts: { pidOnPort: () => 4242, exeForPid: () => null, readyDeadlineMs: 2_000, readyPollMs: 5, writePresetImpl: () => { throw new Error(err); } } });
    await bad.registryHook().ensureRunning();
    expect(bad.status()).toMatchObject({ modelSettingsInForce: false, modelSettingsError: err });
    await bad.stopAll();

    await plantConfig({ alpha: { contextLength: 4_096, pendingApply: true } }); // an app restart: saved during a reply, process gone before the wait ended
    const f = routerFetch(); m = routerManager(rig, f);
    expect(m.status().modelSettingsInForce).toBeUndefined(); // `false` would claim a run that has not happened
    await m.registryHook().ensureRunning();
    expect([m.status().modelSettingsInForce, m.status().modelSettingsError]).toEqual([true, null]);
    expect(readPreset()).toBe(`${BARE}\n[alpha]\nctx-size = 4096\n`);
    await vi.waitFor(() => { expect(storedFor('alpha').pendingApply).toBeUndefined(); });
    expect(f.unloaded).toEqual([]); // the new process already has the settings
  });

  it('stopAll abandons pending applies: nothing is written, reloaded or spawned afterwards, and the change stays pending for the next launch', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f, { configApplyMaxWaitMs: 150 });
    await streamingReply(m, f, 'alpha');
    // WHY only Date is frozen: both deadlines read Date.now(), and a slow runner passed one before stopAll on real time.
    vi.useFakeTimers({ toFake: ['Date'] }); onTestFinished(() => { vi.useRealTimers(); });
    await m.setConfig({ contextSize: 65_536 }); await m.setModelSettings('alpha', { contextLength: 4_096 }); // two separate waiters
    expect([m.status().configApplyPending, storedFor('alpha').pendingApply]).toEqual([true, true]);
    await m.stopAll();
    vi.setSystemTime(Date.now() + 60 * 60_000);
    const after = { preset: readPreset(), spawns: mockSpawn.mock.calls.length, urls: f.urls.length };
    expect(m.status().configApplyPending).toBe(false);
    await new Promise((r) => setTimeout(r, 400)); // settle: past the deadline nothing may write, reload or spawn
    expect([readPreset(), mockSpawn.mock.calls.length, f.urls.length, f.unloaded]).toEqual([after.preset, after.spawns, after.urls, []]);
    expect(storedFor('alpha').pendingApply).toBe(true);
    expect(() => fs.rmSync(rig.root, { recursive: true })).not.toThrow(); // nothing writes after stop
    fs.mkdirSync(rig.root, { recursive: true });
  });
});

describe('closing the app and replacing the engine with another build', () => {
  it('after stopAll() no request starts the engine again', async () => {
    plant(); await plantConfig();
    m = routerManager(rig, routerFetch());
    const hook = m.registryHook();
    await hook.ensureRunning();
    await m.stopAll();
    const spawns = mockSpawn.mock.calls.length;
    await expect(hook.ensureRunning()).rejects.toThrow(/closing/);
    expect(mockSpawn.mock.calls.length).toBe(spawns);
  });

  it('an engine still running when the app process exits is killed with it, and only while it runs', async () => {
    plant(); await plantConfig();
    m = routerManager(rig, routerFetch());
    const before = new Set(process.listeners('exit'));
    const added = () => process.listeners('exit').filter((l) => !before.has(l));
    await m.registryHook().ensureRunning();
    for (const atExit of added()) atExit(0);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    await m.stopAll();
    expect(added()).toEqual([]);
  });

  const spawned = () => mockSpawn.mock.calls.map((c) => path.basename(path.dirname(c[0] as string)));
  const names = [`${ENGINE_VERSION}-cpu`, `${ENGINE_VERSION}-vulkan`];
  async function runningDuringASwitch() {
    plantInstall(rig.userData, 'cpu'); plantInstall(rig.userData, 'vulkan');
    await plantConfig({}, { backend: 'cpu' });
    m = routerManager(rig, routerFetch());
    const hook = m.registryHook();
    await hook.ensureRunning();
    const next = (m as any).acquisition.installed('vulkan');
    (m as any).trying = true; // as during an update or a switch
    return { hook, next, old: (m as any).supervisor };
  }

  it('a request made while the old engine is stopping waits for the new one', async () => {
    const { hook, next } = await runningDuringASwitch();
    const swap = (m as any).verifyBoot(next);
    await Promise.resolve(); // the swap is now stopping the old engine
    await Promise.all([swap, hook.ensureRunning()]);
    expect(spawned()).toEqual(names);
  });

  it('a request already queued on the old engine is sent on to the new one', async () => {
    const { next, old } = await runningDuringASwitch();
    const stopping = old.stop(); // an idle shutdown under way
    const queued = old.ensureRunning();
    await Promise.all([stopping, (m as any).verifyBoot(next), queued]);
    expect(spawned()).toEqual(names);
  });
});

describe('keeping a model loaded, deleting, loading and load errors', () => {
  it('a model that is only loading can be deleted, while a reply streaming beside the warm-up still refuses', async () => {
    plant(); await plantConfig();
    const f = routerFetch();
    f.streamFor = (url: string) => (url.includes('/chat/completions') ? new Promise(() => {}) : undefined);
    m = routerManager(rig, f);
    await m.loadModel('alpha');
    await m.deleteModel('alpha');
    expect(fs.existsSync(path.join(rig.cacheDir, 'alpha.gguf'))).toBe(false);

    const g = routerFetch(); await m.stopAll(); m = routerManager(rig, g);
    const reply = await streamingReply(m, g, 'beta');
    const prior = g.streamFor;
    g.streamFor = (url: string, init: any) => (String(init?.body ?? '').includes('max_tokens') ? new Promise(() => {}) : prior(url, init));
    await m.loadModel('beta');
    await expect(m.deleteModel('beta')).rejects.toThrow(/beta/);
    await reply.finish();
  });

  it('the last-session release skips a keep-loaded model and frees another; an explicit unload still means it', async () => {
    plant(); await plantConfig({ alpha: { keepLoaded: true }, beta: { keepLoaded: false } });
    const f = routerFetch(); m = routerManager(rig, f); await m.registryHook().ensureRunning(); f.unloaded.length = 0;
    await m.releaseModel('alpha'); expect(f.unloaded).toEqual([]);
    await m.releaseModel('beta'); await m.unloadModel('alpha');
    expect(f.unloaded).toEqual(['beta', 'alpha']);
  });

  it('deleting a model takes its settings with it (even with a change still queued) and leaves the others', async () => {
    plant(); await plantConfig({ beta: { contextLength: 8_192 } });
    const f = routerFetch(); m = routerManager(rig, f, { configApplyPollMs: 60_000 }); // the waiter sleeps, so the change is still queued
    const reply = await streamingReply(m, f, 'alpha');
    await m.setModelSettings('alpha', { contextLength: 4_096 });
    await reply.finish();
    await m.deleteModel('alpha');
    // WHY: delete refreshes the router, which folds in idle models' pending changes: without dropping alpha first it
    // would recreate the entry a line after removing it.
    expect(storedFor('alpha')).toBeUndefined();
    expect(storedFor('beta')).toMatchObject({ contextLength: 8_192 });
    expect(readPreset()).toBe(`${BARE}\n[beta]\nctx-size = 8192\n`);
  });

  it('loading a model sends its request to the spare slot, never a chat\'s', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f);
    await m.loadModel('alpha');
    await vi.waitFor(() => { const c = f.mock.calls.find((x: any[]) => String(x[0]).includes('/chat/completions')); expect(JSON.parse(c[1].body).id_slot).toBe(3); });
    expect(m.registryHook().slotFor!('alpha', 'a-chat')).not.toBe(3);
  });

  it('lastLoadError: set from the router when a load fails (and cleared by an explicit reload), or from the startup rejection for a model that never got a row', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); let failing = true;
    f.streamFor = (url: string) => (url.includes('/chat/completions')
      ? (failing ? { ok: false, status: 500, text: async () => '{"error":{"message":"failed to load model: unable to allocate buffer"}}' } : { ok: true, status: 200, text: async () => '' }) : undefined);
    m = routerManager(rig, f);
    await m.loadModel('alpha');
    await vi.waitFor(() => { expect(storedFor('alpha')?.lastLoadError).toContain('failed to load model: unable to allocate buffer'); }); // the engine's own words stay verbatim
    expect(storedFor('beta')).toBeUndefined();
    failing = false; await m.loadModel('alpha'); // a plain chat send would not clear it; an explicit load does
    await vi.waitFor(() => { expect(storedFor('alpha').lastLoadError).toBeUndefined(); }, { timeout: 10_000 }); // WHY 10 s: the default 1 s ran out on a loaded Linux runner

    // WHY: explaining a failure can wait ~250 ms for the engine's own words. A successful reload that lands in that gap
    // must win; the late failure note used to overwrite it, leaving a red "failed to load" on a model that loads fine.
    const explaining = m.explainLoadFailure('alpha', 500, '{"error":{"message":"failed to load model: unable to allocate buffer"}}');
    await (m as any).noteLoadError('alpha', null); // the reload's clear arrives first
    await explaining; await (m as any).loadNoteChain.get('alpha');
    expect(storedFor('alpha')?.lastLoadError).toBeUndefined();

    await m.stopAll(); await rig.cleanup(); rig = makeRig('engine-route-'); fs.writeFileSync(path.join(rig.cacheDir, 'alpha.gguf'), 'x');
    await bootAfterCrash({ alpha: { extraFlags: '--not-a-real-flag 7' } },
      "0.00.050.247 E srv    llama_server: failed to initialize router models: option 'not-a-real-flag' not recognized in preset 'alpha'");
    // The retry without alpha's section means alpha has no router row to fail on: this event is its only visible failure.
    await vi.waitFor(() => { expect(storedFor('alpha')?.lastLoadError).toBe("failed to initialize router models: option 'not-a-real-flag' not recognized in preset 'alpha'"); });
  });
});

// restart() would SIGTERM llama-server mid-answer (stop() has no in-flight guard), so a speed switch waits for the reply.
describe('engine-wide settings: speed switches wait, context changes reload', () => {
  const settle = async () => { await pendingFalse(); await settled(); }; // settle: a second waiter would clear the flag and restart just after
  async function bootStream(extra: Record<string, unknown> = {}) { plant(); await plantConfig(); const f = routerFetch(); m = routerManager(rig, f, extra); return { f, reply: await streamingReply(m, f, null) }; }

  it('a speed switch does not kill a streaming reply; toggled twice it still costs ONE restart; the engine comes back running', async () => {
    const { reply } = await bootStream(); const first = children[0];
    await m!.setConfig({ speed: { speculative: false } });
    expect(engineCfg().speed).toEqual({ speculative: false }); // saved at once (cache compression is off unless asked for)
    expect([m!.status().configApplyPending, m!.status().speed]).toEqual([true, { ...DEFAULT_ENGINE_SPEED, speculative: false }]);
    await m!.setConfig({ speed: { speculative: true } });
    await settled(); expect(first.kill).not.toHaveBeenCalled();
    await reply.finish(); expect(reply.received()).toBe('the first half and the second.');
    await settle();
    expect([mockSpawn.mock.calls.length, first.kill.mock.calls.length, m!.status().state, m!.status().configApplyError]).toEqual([2, 1, 'running', null]);
    expect(engineCfg().speed).toEqual({ speculative: true });
  });

  it('changes made while the wait runs join it (one deadline), apply after the bound if the stream never ends, and a context+switch patch costs one restart and no reload', async () => {
    // WHY 1 s: the pause must land INSIDE the first change's wait on a loaded runner (60 ms failed on Windows CI).
    const { f } = await bootStream({ configApplyMaxWaitMs: 1_000 }); f.urls.length = 0; // the stream never finishes
    await m!.setConfig({ speed: { speculative: false } });
    await new Promise((r) => setTimeout(r, 20));
    await m!.setConfig({ contextSize: 8_192, speed: { compress: 'half' } });
    await settle();
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(readPreset()).toBe('[*]\nctx-size = 8192\nsleep-idle-seconds = 900\n');
    expect(f.reloads()).toEqual([]); // the fresh process reads it on the way up; reloading the one being torn down is wasted work
    expect(engineCfg()).toMatchObject({ contextSize: 8_192, speed: { compress: 'half', speculative: false } });
  });

  it('a context length changed WHILE a restart is running still gets applied afterwards', async () => {
    const { reply } = await bootStream();
    const inner = m as any; const realApplySpeed = inner.applySpeed.bind(inner); let injected = false;
    inner.applySpeed = async () => {
      // The user changes the context length mid-restart.
      if (!injected) { injected = true; await m!.setConfig({ contextSize: 8_192 }); }
      return realApplySpeed();
    };
    await m!.setConfig({ speed: { speculative: false } });
    await reply.finish(); await settle();
    expect(inner.settingsApply.needsReload).toBe(false);
    expect(readPreset()).toBe('[*]\nctx-size = 8192\nsleep-idle-seconds = 900\n');
  });

  it('an engine that was NOT running is left stopped: a setting does not boot one', async () => {
    plant(); await plantConfig(); m = routerManager(rig, routerFetch());
    await m.setConfig({ speed: { speculative: false } }); await pendingFalse();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(engineCfg().speed).toEqual({ speculative: false });
  });

  it('a context change (via setConfig or the older setContext) rewrites [*] and asks the router to re-read it, with no new process', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f); await m.registryHook().ensureRunning(); f.urls.length = 0;
    await m.setConfig({ contextSize: 8_192 }); await pendingFalse();
    expect(readPreset()).toBe('[*]\nctx-size = 8192\nsleep-idle-seconds = 900\n'); // the whole file
    expect(f.urls).toContain(`http://127.0.0.1:${PORT}/models?reload=1`); // `/models` alone does NOT re-read the preset
    await m.setContext(65_536); await pendingFalse();
    expect([engineCfg().contextSize, m.status().contextSize]).toEqual([65_536, 65_536]);
    expect(readPreset()).toBe('[*]\nctx-size = 65536\nsleep-idle-seconds = 900\n');
    expect([children[0].kill.mock.calls.length, mockSpawn.mock.calls.length]).toEqual([0, 1]);
    for (const bad of [() => m!.setConfig({ contextSize: 512 }), () => m!.setContext(1_023)]) await expect(bad()).rejects.toThrow(/1024/);
    expect(engineCfg().contextSize).toBe(65_536);
  });

  it('the settings file has a section for a model with its own settings and none for one without, or one no longer on disk', async () => {
    fs.writeFileSync(path.join(rig.cacheDir, 'tuned-model.gguf'), 'x'); plant();
    await plantConfig({ 'tuned-model': { contextLength: 16_384, keepLoaded: true, gpuLayers: 24, extraFlags: '' }, 'deleted-model': { contextLength: 4_096 } });
    m = routerManager(rig, routerFetch());
    await m.setConfig({ contextSize: 65_536 }); await pendingFalse();
    expect(readPreset()).toBe('[*]\nctx-size = 65536\nsleep-idle-seconds = 900\n\n[tuned-model]\nctx-size = 16384\nn-gpu-layers = 24\nsleep-idle-seconds = -1\n');
  });

  it('a refused or failed reload is REPORTED with what the engine said, and a later successful change clears it', async () => {
    plant(); await plantConfig();
    const f = routerFetch(); m = routerManager(rig, f); await m.registryHook().ensureRunning();
    f.reloadFails = { ok: false, status: 500, statusText: 'Internal Server Error', json: async () => ({}) };
    await m.setConfig({ contextSize: 8_192 }); await pendingFalse();
    expect(m.status().configApplyError).toMatch(/500/);
    f.reloadFails = undefined; const inner = f.getMockImplementation()!;
    f.mockImplementation(async (i: any, init?: any) => { if (String(i).includes('reload=1')) throw new Error('connect ECONNREFUSED 127.0.0.1:9999'); return inner(i, init); });
    await m.setConfig({ contextSize: 16_384 }); await pendingFalse();
    expect(m.status().configApplyError).toContain('ECONNREFUSED'); // that, not a guess
    f.mockImplementation(inner);
    await m.setConfig({ contextSize: 32_768 }); await pendingFalse();
    expect(m.status().configApplyError).toBeNull();
  });
});

// The router reports what a model can see in GET /models; the app must carry that to CatalogModel.supportsVision, where
// "cannot see" (false) and "nobody asked" (undefined) are DIFFERENT answers.
describe('the vision flag in the catalog', () => {
  const MODALITIES = (input: string[]) => ({ architecture: { input_modalities: input, output_modalities: ['text'] } });
  const visionFolder = (id: string, projector = 'mmproj-F16.gguf') => {
    fs.mkdirSync(path.join(rig.cacheDir, id), { recursive: true }); fs.writeFileSync(path.join(rig.cacheDir, id, `${id}.gguf`), Buffer.alloc(8));
    if (projector) fs.writeFileSync(path.join(rig.cacheDir, id, projector), Buffer.alloc(4));
  };
  /** Leaves the engine RUNNING: catalogModels only reaches the router then (otherwise it answers from the disk scan). */
  async function running(models: unknown[]) {
    plant(); await plantConfig({}, { contextSize: 8192 });
    const f = routerFetch(); f.models = models; await m?.stopAll(); m = routerManager(rig, f);
    await m.registryHook().ensureRunning();
    return Object.fromEntries((await m.catalogModels()).map((r) => [r.id, r]));
  }

  it('reads ["text","image"] as true, ["text"] as false, and no architecture as UNKNOWN; a just-downloaded folder the router has not rescanned is true, but the router\'s explicit "text only" wins', async () => {
    const r = await running([
      { id: 'seeing', status: { value: 'unloaded' }, ...MODALITIES(['text', 'image']) },
      { id: 'blind', status: { value: 'unloaded' }, ...MODALITIES(['text']) },
      { id: 'no-arch-Q4_K_M', status: { value: 'unloaded' } },
    ]);
    expect([r.seeing.supportsVision, r.blind.supportsVision]).toEqual([true, false]);
    expect('supportsVision' in r['no-arch-Q4_K_M']).toBe(false); // "don't know" read as false would tell a vision model it cannot see
    expect(r.seeing).toMatchObject({ providerId: 'local', contextLength: 8192 });
    visionFolder('gemma-3-4b-it-Q4_K_M'); visionFolder('listed-Q4_K_M');
    const r2 = await running([{ id: 'older-Q4_K_M', status: { value: 'unloaded' } }, { id: 'listed-Q4_K_M', status: { value: 'unloaded' }, ...MODALITIES(['text']) }]);
    expect(r2['gemma-3-4b-it-Q4_K_M'].supportsVision).toBe(true); // arrives through the disk union, with no modalities
    expect([r2['older-Q4_K_M'].supportsVision, r2['listed-Q4_K_M'].supportsVision]).toEqual([undefined, false]);
  });

  it('with the engine off, the disk scan knows nothing (unknown) except a projector beside the weights; one still downloading is not a yes', async () => {
    plant(); fs.writeFileSync(path.join(rig.cacheDir, 'tiny-Q4_K_M.gguf'), Buffer.alloc(4));
    visionFolder('gemma-3-4b-it-Q4_K_M'); visionFolder('arriving-Q4_K_M', 'mmproj-F16.gguf.partial');
    await plantConfig({}, { contextSize: 8192 });
    m = new EngineManager(rig.home, rig.userData, 9999);
    const r = Object.fromEntries((await m.catalogModels()).map((x) => [x.id, x]));
    expect([r['tiny-Q4_K_M'].supportsVision, r['gemma-3-4b-it-Q4_K_M'].supportsVision]).toEqual([undefined, true]);
    expect(r['arriving-Q4_K_M'].supportsVision).not.toBe(true);
  });
});
