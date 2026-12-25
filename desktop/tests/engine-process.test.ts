// The supervisor that starts, watches and restarts the on-device model engine process (llama-server). The child process
// and the router's HTTP answers are fakes; everything between them (spawn flags, the preset file, the retry ladder,
// crash strikes, idle stop, model polling, load progress) is the real EngineSupervisor.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import {
  EngineSupervisor, parseSsListenerPid, parseLsofPid, parseNetstatListenerPid, rejectedPresetModel,
  isPresetStartupFailure, presetErrorLine, requestModelId, findModelChildRss, type ProcFs,
} from '../src/main/engine/engine-supervisor';
import { scanGgufCacheAsync } from '../src/main/engine/cache-scan';
import { REAL_MODELS_RESPONSE } from './helpers/engine-models-response';

const mockSpawn = vi.fn();
vi.mock('child_process', async (orig) => ({ ...(await orig() as any), spawn: (...a: any[]) => mockSpawn(...a) }));
// mkdirSync is a spy: the supervisor makes the models folder before spawning and tests must not create 'C:/fake/cache'.
const mockMkdir = vi.fn();
vi.mock('fs', async (orig) => ({ ...(await orig() as any), mkdirSync: (...a: any[]) => mockMkdir(...a) }));

const PRESET_PATH = 'C:/fake/home/.youcoded/engine/models.ini';
const FAKE_CACHE = 'C:/fake/cache';
const ROOT = 'http://127.0.0.1:9999';
const enoent = () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
const emptyProcFs: ProcFs = { readFile: enoent, readdir: enoent };

let presetStore: Map<string, string>; // the preset file, in memory
let children: any[];                  // every fake engine process spawned, in order
let sup: EngineSupervisor;

function makeFakeChild(): ChildProcess {
  const ee = new EventEmitter() as any;
  ee.stdout = new EventEmitter(); ee.stderr = new EventEmitter();
  ee.kill = vi.fn(() => { setImmediate(() => ee.emit('exit', 0)); return true; });
  ee.pid = 4242;
  return ee;
}
beforeEach(() => {
  mockSpawn.mockReset(); mockMkdir.mockReset(); presetStore = new Map(); children = [];
  mockSpawn.mockImplementation(() => { const c = makeFakeChild(); children.push(c); return c; });
});
afterEach(async () => { await sup?.stop(); });

/** `extra` takes CONFIG values (cacheDir, contextSize, speed, models...) and supervisor options alike. */
function makeSupervisor(fetchImpl: any, extra: Record<string, any> = {}) {
  const { cacheDir, contextSize, sleepIdleSeconds, speed, models, ...opts } = extra;
  return new EngineSupervisor({
    binaryPath: 'C:/fake/llama-server.exe', port: 9999,
    readConfig: () => ({ cacheDir: cacheDir ?? FAKE_CACHE, contextSize: contextSize ?? 32768, sleepIdleSeconds, speed, models }),
    presetPath: PRESET_PATH,
    writePresetImpl: (p: string, c: string) => { presetStore.set(p, c); },
    readPresetImpl: (p: string) => {
      const v = presetStore.get(p);
      if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return v;
    },
    fetchImpl, readyDeadlineMs: 2_000, readyPollMs: 10, idleMs: 25 * 60_000, idleCheckMs: 60_000,
    procFs: emptyProcFs,        // never depend on the real machine's processes
    pidOnPort: () => null,      // unknown = the identity guard passes
    // The placeholder folder does not exist; answer instantly so fake-timer tests need not wait on disk I/O.
    scanCacheImpl: (d: string) => (d === FAKE_CACHE ? Promise.resolve([]) : scanGgufCacheAsync(d)),
    ...opts,
  });
}

const OK = (body: unknown = {}) => ({ ok: true, status: 200, json: async () => body }) as any;
const row = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, status: { value: state }, ...extra });

/** A fake router. `rows` can be edited mid-test; `mode` makes /models answer an error or drop the connection;
 *  `reloadAdds` are models a `?reload=1` rescan makes visible; `chat` answers everything that is not health or /models. */
function router(o: { rows?: any[]; payload?: unknown; reloadAdds?: string[]; reloadDelayMs?: number; chat?: (u: string, i: any) => any } = {}) {
  const r: any = vi.fn(async (url: string, init?: any) => {
    const u = String(url);
    r.calls.push(`${init?.method ?? 'GET'} ${u.slice(u.indexOf('/', 8))}`);
    if (u.endsWith('/health')) return OK({ status: 'ok' });
    if (u.includes('/models/unload')) return OK();
    if (u.includes('/models')) {
      if (r.mode === 'throw') throw new Error('ECONNRESET');
      if (r.mode === 'error') return { ok: false, status: 500, json: async () => ({}) };
      if (u.includes('reload=1')) {
        if (o.reloadDelayMs) await new Promise((res) => setTimeout(res, o.reloadDelayMs));
        for (const id of o.reloadAdds ?? []) if (!r.rows.some((x: any) => x.id === id)) r.rows.push(row(id, 'unloaded'));
      }
      return OK(o.payload !== undefined ? o.payload : { data: r.rows });
    }
    return o.chat?.(u, init) ?? new Response(JSON.stringify({ choices: [] }), { status: 200 });
  });
  r.calls = [] as string[]; r.mode = 'ok'; r.rows = o.rows ?? [];
  r.reloads = () => r.calls.filter((c: string) => c.includes('reload'));
  return r;
}

async function boot(fetchImpl: any = router(), extra: Record<string, any> = {}) {
  sup = makeSupervisor(fetchImpl, extra);
  await sup.ensureRunning();
  return sup;
}
/** Make the next spawns die at once, saying `text`; with `up` set the engine instead comes up. */
function diesOnStart(text: string) {
  mockSpawn.mockImplementation(() => {
    const c = makeFakeChild(); children.push(c);
    setImmediate(() => { if (text) (c as any).stderr.emit('data', Buffer.from(text)); c.emit('exit', 1); });
    return c;
  });
}
const refusing = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
const spawnArgs = (n = 0): string[] => mockSpawn.mock.calls[n][1];
const spawnEnv = (n = 0): Record<string, string> => mockSpawn.mock.calls[n][2].env;
/** Read a tracked response to the end: the supervisor releases its counts when the BODY ends. */
async function drain(res: Response) { const rd = res.body!.getReader(); while (!(await rd.read()).done); }
/** A chat body held open until its gate is called (gates[i] belongs to the i-th chat request). */
function heldChat(gates: Array<() => void>) {
  return (_u: string, init: any) => {
    const body = String(init?.body ?? '');
    if (body.includes('boom')) throw new Error('ECONNRESET');
    if (body.includes('fine')) return new Response('{}', { status: 200 });
    if (body.includes('broken')) return new Response('bad', { status: 500 });
    const held = new Promise<void>((r) => gates.push(r));
    return new Response(new ReadableStream<Uint8Array>({ async pull(c) { await held; c.close(); } }), { status: 200 });
  };
}

/** The command line a spawn should carry. The preset carries ctx/sleep; without one they come back onto the command line. */
function expectedArgs(o: { dir?: string; spec?: boolean; comp?: boolean; preset?: boolean; ctx?: number; sleep?: number } = {}) {
  const { dir = FAKE_CACHE, spec = true, comp = false, preset = true, ctx = 32768, sleep = 900 } = o;
  return [
    '--host', '127.0.0.1', '--port', '9999', '--no-webui', '--jinja', '--models-dir', dir, '--models-max', '2', '--no-cache-idle-slots',
    ...(spec ? ['--spec-default'] : []), ...(comp ? ['--cache-type-k', 'q8_0'] : []),
    ...(preset ? ['--models-preset', PRESET_PATH] : ['--sleep-idle-seconds', String(sleep), '-c', String(ctx)]),
  ];
}

describe('starting the engine', () => {
  it('first start makes the model folder, spawns router-mode llama-server with the pinned flags and a fresh password, and puts settings in the preset', async () => {
    const r = router();
    sup = makeSupervisor(r, { contextSize: 16384, sleepIdleSeconds: 77 });
    const [a, b] = await Promise.all([sup.ensureRunning(), sup.ensureRunning()]);
    expect(a).toBe(`${ROOT}/v1`); expect(b).toBe(a);
    expect(mockSpawn).toHaveBeenCalledTimes(1);                       // two callers share one start
    expect(sup.status()).toBe('running');
    // WHY the order: router mode dies on a missing --models-dir, which is what a fresh install's first boot has.
    expect(mockMkdir).toHaveBeenCalledWith(FAKE_CACHE, { recursive: true });
    expect(mockMkdir.mock.invocationCallOrder[0]).toBeLessThan(mockSpawn.mock.invocationCallOrder[0]);
    expect(mockSpawn.mock.calls[0][0]).toBe('C:/fake/llama-server.exe');
    // No -m (router mode), and -c / --sleep-idle-seconds live in the preset: on the command line they would outrank every per-model value.
    expect(spawnArgs()).toEqual(expectedArgs({ ctx: 16384 }));
    expect(spawnArgs()).not.toContain('--cache-type-v'); // a quantized V cache refuses to load when flash attention is off
    expect(spawnEnv().LLAMA_CACHE).toBe(FAKE_CACHE);
    expect(presetStore.get(PRESET_PATH)).toBe('[*]\nctx-size = 16384\nsleep-idle-seconds = 77\n');
    expect(sup.presetInForce()).toBe(true);

    // The password goes in the environment (argv is readable by other users), differs per start, and rides on every request.
    const key = spawnEnv().LLAMA_API_KEY;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(spawnArgs().join(' ')).not.toContain(key);
    r.mockClear();
    await sup.trackedFetch(`${ROOT}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await sup.authedFetch(`${ROOT}/props`);
    await sup.listModels();
    await sup.unloadModel('m');
    expect(r.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const c of r.mock.calls) expect(new Headers(c[1]?.headers).get('authorization'), String(c[0])).toBe(`Bearer ${key}`);
    expect(new Headers(r.mock.calls[0][1].headers).get('content-type')).toBe('application/json'); // caller headers survive
    await sup.stop();
    await sup.ensureRunning();
    expect(spawnEnv(1).LLAMA_API_KEY).not.toBe(key);
  });

  it.each([
    // Key compression is opt-in (slower on every GPU build measured); speculative decoding is on.
    ['no speed section: speculative on, cache compression off', undefined, true, false],
    ['both off', { speculative: false, compressCache: false }, false, false],
    ['compress-cache off keeps speculative', { speculative: true, compressCache: false }, true, false],
    ['speculative off keeps compress-cache', { speculative: false, compressCache: true }, false, true],
  ])('speed switches are independent: %s', async (_n, speed, spec, comp) => {
    await boot(router(), { speed });
    expect(spawnArgs()).toEqual(expectedArgs({ spec, comp }));
  });

  it('re-reads settings at EVERY spawn: a switch flipped between runs reaches the second command line and the preset', async () => {
    // A fresh object per call, as the real file read gives: one shared object would look the same to a supervisor that cached it.
    let onDisk = { contextSize: 32768, speed: { speculative: true, compressCache: true } };
    await boot(router(), { readConfig: () => ({ cacheDir: FAKE_CACHE, contextSize: onDisk.contextSize, speed: { ...onDisk.speed } }) });
    expect(spawnArgs(0)).toEqual(expectedArgs({ comp: true }));
    await sup.stop();
    onDisk = { contextSize: 8192, speed: { speculative: false, compressCache: true } };
    await sup.ensureRunning();
    expect(spawnArgs(1)).toEqual(expectedArgs({ spec: false, comp: true }));
    expect(presetStore.get(PRESET_PATH)).toContain('ctx-size = 8192');
  });

  // WHY: a missing or unreadable --models-preset is itself FATAL for the engine, so a preset we could not write must never be pointed at.
  it.each([
    ['cannot be written', { writePresetImpl: () => { throw new Error('EACCES: permission denied'); } }],
    ['cannot be read back', { writePresetImpl: () => { /* pretends to succeed */ }, readPresetImpl: () => '' }],
  ])('falls back to the old command line, and says so, when the preset %s', async (_n, opts) => {
    await boot(router(), { ...opts, contextSize: 4096, sleepIdleSeconds: 42 });
    expect(spawnArgs()).toEqual(expectedArgs({ preset: false, ctx: 4096, sleep: 42 }));
    expect(sup.presetInForce()).toBe(false);
    expect(sup.presetProblem()).toBeTruthy();
  });

  it('a launch failure (binary vanished) is reported with its real reason, not an uncaught crash or a timeout', async () => {
    // WHY: Node emits 'error' (never 'exit') when the program cannot be launched; unhandled, it kills the app.
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn C:/fake/llama-server.exe ENOENT'), { code: 'ENOENT' })));
      return child;
    });
    sup = makeSupervisor(refusing, { readyDeadlineMs: 2000 });
    const started = Date.now();
    await expect(sup.ensureRunning()).rejects.toThrow(/ENOENT/);
    expect(Date.now() - started).toBeLessThan(1500); // did not wait out the ready deadline
  });

  it('stop() while the engine is still preparing to start means no engine is ever spawned', async () => {
    let releasePrep!: () => void;
    sup = makeSupervisor(router(), { beforeSpawn: () => new Promise<void>((r) => { releasePrep = r; }) });
    const ensureP = sup.ensureRunning();
    ensureP.catch(() => {});
    await Promise.resolve();
    expect(sup.status()).toBe('starting');
    const stopP = sup.stop();
    releasePrep();
    await stopP;
    await expect(ensureP).rejects.toThrow();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(sup.status()).toBe('stopped');
  });

  it('a folder that cannot be created is reported as that, and nothing is spawned', async () => {
    mockMkdir.mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });
    sup = makeSupervisor(router());
    await expect(sup.ensureRunning()).rejects.toThrow(/EACCES/);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(sup.status()).toBe('stopped');
  });

  it.each([
    // The router wraps a bad preset in this sentence, so ONE retry without the preset is spent first.
    ["the router's own wrapper", "failed to initialize router models: error: '/x/.cache/llama.cpp' does not exist or is not a directory", 2, /does not exist or is not a directory/],
    ['something unrelated to the preset', 'ggml_vulkan: Device memory allocation of 4294967296 bytes failed', 1, /Device memory allocation/],
    ['nothing at all', '', 1, /./],
  ])('a start that dies saying %s surfaces the engine\'s own words after %i spawn(s)', async (_n, output, spawns, message) => {
    diesOnStart(output);
    // WHY a long deadline: a dead engine must be reported at once, not after the whole wait for /health.
    sup = makeSupervisor(refusing, { readyDeadlineMs: 60_000 });
    await expect(sup.ensureRunning()).rejects.toThrow(message);
    expect(mockSpawn).toHaveBeenCalledTimes(spawns);
    if (spawns === 2) expect(spawnArgs(1)).not.toContain('--models-preset');
    expect(sup.status()).toBe('stopped');
  });

  it('an engine that never answers /health is killed and reported as not started', async () => {
    sup = makeSupervisor(refusing, { readyDeadlineMs: 100 });
    await expect(sup.ensureRunning()).rejects.toThrow();
    expect(children[0].kill).toHaveBeenCalled();
    expect(sup.status()).toBe('stopped');
  });

  // The port is fixed, so a leftover engine from a crashed run can still hold it. holder = who the port lookup names.
  it.each([
    ['a foreign process answers /health: never adopted', { holder: () => 9999, exe: null, dies: true }, false, false],
    ['our own child holds the port: adopted', { holder: () => 4242, exe: null, dies: false }, true, false],
    ['a stale llama-server is killed before spawning, then our child takes the port', { holder: 'stale', exe: '/x/engine/llama-b9992/llama-server', dies: false }, true, true],
    ['a non-llama process is never killed', { holder: () => 9999, exe: '/usr/bin/nginx', dies: false, health: false }, false, false],
  ])('port owner: %s', async (_n, c: any, running, killed) => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const realFsp = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const pidFilePath = `${(await import('os')).tmpdir()}/yc-reap-record-${process.pid}.pid`;
    try {
      let stale = 9999;
      if (c.holder === 'stale') killSpy.mockImplementation(((pid: number, sig: string) => { if (pid === 9999 && sig === 'SIGKILL') stale = 4242; return true; }) as any);
      if (c.holder === 'stale') await realFsp.writeFile(pidFilePath, '9999'); // an earlier run of this copy recorded it
      sup = makeSupervisor(c.health === false ? refusing : router(), {
        pidFilePath: c.holder === 'stale' ? pidFilePath : undefined,
        pidOnPort: c.holder === 'stale' ? () => stale : c.holder, exeForPid: (pid: number) => (pid === 9999 ? c.exe : null),
        readyDeadlineMs: 300,
      });
      const p = sup.ensureRunning().then(() => true, () => false);
      if (c.dies) setImmediate(() => children[0].emit('exit', 1)); // the bind-failed child dies
      expect(await p).toBe(running);
      expect(sup.status()).toBe(running ? 'running' : 'stopped');
      expect(killSpy.mock.calls.some(([pid, sig]) => pid === 9999 && sig === 'SIGKILL')).toBe(killed);
    } finally { killSpy.mockRestore(); await realFsp.rm(pidFilePath, { force: true }); }
  });

  it('never stops a llama-server this copy did not start, and does stop its own leftover', async () => {
    const real = await vi.importActual<typeof import('child_process')>('child_process');
    const os = await import('os');
    const fsp = await import('fs/promises');
    const dir = await fsp.mkdtemp(`${os.tmpdir()}/yc-reaper-`);
    const standIn = () => real.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const [other, ours] = [standIn(), standIn()];
    const stopped = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
    const gone = (p: ChildProcess) => new Promise<void>((done) => { if (stopped(p)) done(); else p.once('exit', () => done()); });
    const attempt = async (holder: number) => {
      const child = makeFakeChild();
      mockSpawn.mockReturnValue(child);
      sup = makeSupervisor(vi.fn(async () => { throw new Error('ECONNREFUSED'); }), {
        pidFilePath: `${dir}/server.pid`, pidOnPort: () => holder,
        exeForPid: () => '/x/engine/llama-server', readyDeadlineMs: 50,
      });
      await expect(sup.ensureRunning()).rejects.toThrow();
    };
    try {
      // An earlier run of this copy started `ours` (and died without stopping it).
      const child = makeFakeChild();
      (child as any).pid = ours.pid;
      mockSpawn.mockReturnValue(child);
      sup = makeSupervisor(router(), { pidFilePath: `${dir}/server.pid` });
      await sup.ensureRunning();

      await attempt(other.pid!);
      await new Promise((r) => setTimeout(r, 200)); // settle: a signal would have landed by now
      expect(stopped(other)).toBe(false);

      expect(await fsp.readFile(`${dir}/server.pid`, 'utf8')).toBe(String(ours.pid)); // a failed start keeps it
      await attempt(ours.pid!);
      await gone(ours);
    } finally {
      other.kill('SIGKILL'); ours.kill('SIGKILL');
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  // No pid record (an engine left by an older version). Stand-in processes, and a made-up /proc describing them.
  it('stops an unrecorded leftover only when it is from this engine folder, on our port, and its starter is gone', async () => {
    const real = await vi.importActual<typeof import('child_process')>('child_process');
    const path = await import('path');
    const root = path.join(path.sep, 'profile', 'engine');
    const fsp = await import('fs/promises');
    const pidFilePath = path.join((await import('os')).tmpdir(), `yc-reap-recorded-${process.pid}.pid`);
    const started: ChildProcess[] = [];
    const stopped = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
    const gone = (p: ChildProcess) => new Promise<void>((done) => { if (stopped(p)) done(); else p.once('exit', () => done()); });
    const attempt = async (over: { exe?: string; port?: string; ppid?: number; parent?: string | null; platform?: string; unreadable?: boolean; recorded?: boolean }) => {
      const standIn = real.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      started.push(standIn);
      const files: Record<string, string> = {
        [`/proc/${standIn.pid}/cmdline`]: ['llama-server', '--port', over.port ?? '9999', ''].join('\0'),
        [`/proc/${standIn.pid}/status`]: `Name:\tllama-server\nPPid:\t${over.ppid ?? 77}\n`,
      };
      if (over.parent !== null) files['/proc/77/cmdline'] = over.parent ?? '/usr/lib/systemd/systemd\0--user\0';
      if (over.unreadable) delete files[`/proc/${standIn.pid}/cmdline`];
      mockSpawn.mockReturnValue(makeFakeChild());
      if (over.recorded) await fsp.writeFile(pidFilePath, String(standIn.pid));
      sup = makeSupervisor(vi.fn(async () => { throw new Error('ECONNREFUSED'); }), {
        pidFilePath: over.recorded ? pidFilePath : undefined, engineRoot: root, platform: over.platform ?? 'linux', procFs: fakeProcFs(files).procFs, pidOnPort: () => standIn.pid!,
        exeForPid: () => over.exe ?? path.join(root, 'b1-vulkan', 'llama-server'), readyDeadlineMs: 30,
      });
      await expect(sup.ensureRunning()).rejects.toThrow();
      return standIn;
    };
    try {
      const spared = [
        await attempt({ exe: path.join(path.sep, 'elsewhere', 'llama-server') }),
        await attempt({ exe: `${root}-other${path.sep}llama-server` }),
        await attempt({ port: '9970' }),
        await attempt({ parent: '/opt/YouCoded/youcoded\0' }),      // another running copy
        await attempt({ parent: '/usr/lib/systemd/systemd\0--switched-root\0' }),
        await attempt({ unreadable: true }),
        await attempt({ platform: 'darwin' }),
        await attempt({ platform: 'win32' }),
      ];
      await new Promise((r) => setTimeout(r, 200)); // settle: a signal would have landed by now
      expect(spared.filter(stopped)).toEqual([]);
      await gone(await attempt({}));                 // handed to the user session manager
      await gone(await attempt({ ppid: 1 }));        // handed to the first process
      await gone(await attempt({ parent: null }));   // parent no longer exists
      // Recorded: a second launch of this profile must not kill the running first copy's engine.
      const first = await attempt({ recorded: true, parent: '/opt/YouCoded/youcoded\0' });
      await new Promise((r) => setTimeout(r, 200)); // settle
      expect(stopped(first)).toBe(false);
      await gone(await attempt({ recorded: true, parent: null }));                      // the app crashed
      await gone(await attempt({ recorded: true, unreadable: true, parent: '/opt/YouCoded/youcoded\0', ppid: 0 }));
      await gone(await attempt({ recorded: true, platform: 'darwin', parent: '/opt/YouCoded/youcoded\0' }));
    } finally {
      for (const p of started) p.kill('SIGKILL');
      await fsp.rm(pidFilePath, { force: true });
    }
  });

});

// llama-server refuses to start on ANY bad preset key, naming the first bad model section. The ladder: drop that one
// model's section, else boot with no preset at all - never leave the user with no engine.
describe('a preset the engine refuses', () => {
  const NOT_RECOGNIZED = (id: string, flag = 'x') => `E srv llama_server: failed to initialize router models: option '${flag}' not recognized in preset '${id}'`;
  const bad = (flags: Record<string, string>) => (ini: string) => {
    const hit = Object.entries(flags).map(([id, flag]) => ({ id, flag, at: ini.indexOf(`[${id}]`) })).filter((e) => e.at >= 0).sort((a, b) => a.at - b.at)[0];
    return hit ? NOT_RECOGNIZED(hit.id, hit.flag) : null;
  };
  /** A fake engine that reads the preset the supervisor just wrote and refuses it as `refuse` says; null = it comes up. */
  function fakeEngine(refuse: (ini: string) => string | null) {
    let up = false;
    mockSpawn.mockImplementation((_b: string, args: string[]) => {
      const c = makeFakeChild(); children.push(c);
      const out = refuse(args.includes('--models-preset') ? presetStore.get(PRESET_PATH) ?? '' : '');
      if (out) setImmediate(() => { (c as any).stderr.emit('data', Buffer.from(out)); c.emit('exit', 1); });
      else up = true;
      return c;
    });
    return vi.fn(async (url: string) => { if (!up) throw new Error('ECONNREFUSED'); return String(url).endsWith('/health') ? OK() : OK({ data: [] }); });
  }

  it.each([
    ['one bad model: that section alone is dropped, the others keep theirs', { good: { contextLength: 8192 }, bad: { extraFlags: '--nope 7' } },
      bad({ 'bad-Q4_K_M': 'nope' }), 2, ['bad-Q4_K_M'], true],
    ['two bad models: omit one, then boot with no preset', { good: { extraFlags: '--one 7' }, bad: { extraFlags: '--two 7' } },
      bad({ 'bad-Q4_K_M': 'two', 'good-Q4_K_M': 'one' }), 3, ['bad-Q4_K_M'], false],
    ['the whole file is rejected: no model to drop, boot with no preset', {}, (ini: string) => (ini ? '0.00.050.247 E srv    llama_server: failed to parse server config file: /x/models.ini' : null), 2, [], false],
    ['a section we never wrote (another instance\'s): no model is blamed', {}, (ini: string) => (ini ? NOT_RECOGNIZED('someone-elses-Q4_K_M') : null), 2, [], false],
  ])('%s', async (_n, settings: any, refuse, spawns, rejectedIds, keepsPreset) => {
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const os = await import('os'); const path = await import('path');
    const dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'preset-retry-'));
    try {
      for (const id of ['good-Q4_K_M', 'bad-Q4_K_M']) realFs.writeFileSync(path.join(dir, `${id}.gguf`), Buffer.alloc(4));
      const models = Object.fromEntries(Object.entries(settings).map(([k, v]) => [`${k}-Q4_K_M`, v]));
      sup = makeSupervisor(fakeEngine(refuse), { cacheDir: dir, models, contextSize: 4096, sleepIdleSeconds: 42, readyDeadlineMs: 5_000 });
      const rejected: any[] = []; sup.on('preset-model-rejected', (e) => rejected.push(e));
      await sup.ensureRunning();
      expect(sup.status()).toBe('running');
      expect(mockSpawn).toHaveBeenCalledTimes(spawns);
      expect(rejected.map((e) => e.modelId)).toEqual(rejectedIds);
      expect(sup.presetInForce()).toBe(keepsPreset);
      if (keepsPreset) {
        const retry = presetStore.get(PRESET_PATH)!;
        expect(retry).not.toContain('[bad-Q4_K_M]'); expect(retry).not.toContain('nope');
        expect(retry).toContain('[good-Q4_K_M]\nctx-size = 8192');
        expect(spawnArgs(spawns - 1)).toContain('--models-preset');
        expect(rejected[0].message).toMatch(/nope.*bad-Q4_K_M/); // the engine's OWN sentence, becomes that model's load error
      } else {
        expect(spawnArgs(spawns - 1)).toEqual(expectedArgs({ dir, preset: false, ctx: 4096, sleep: 42 }));
        expect(sup.presetProblem()).toBeTruthy();
      }
    } finally { realFs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('crashes, strikes and stopping', () => {
  it('an unexpected exit is announced and the next request respawns; three in a row stop retries until reset', async () => {
    await boot();
    const crashed = vi.fn(); sup.on('crashed', crashed);
    children[0].emit('exit', 137);
    expect(crashed).toHaveBeenCalledWith({ exitCode: 137 });
    expect(sup.status()).toBe('stopped');
    await sup.ensureRunning();
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    for (let i = 1; i < 3; i++) { children[i].emit('exit', 1); if (i < 2) await sup.ensureRunning(); }
    expect(sup.status()).toBe('error');
    await expect(sup.ensureRunning()).rejects.toMatchObject({ engineFailure: 'crashed' });
    sup.resetStrikes();
    await sup.ensureRunning();
    expect(sup.status()).toBe('running');
  });

  it('a strike-out expires once the last crash is older than the window: the next message tries again', async () => {
    await boot();
    for (let i = 0; i < 3; i++) { children[i].emit('exit', 1); if (i < 2) await sup.ensureRunning(); }
    expect(sup.status()).toBe('error');
    const later = Date.now() + 6 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await sup.ensureRunning();
      expect(sup.status()).toBe('running');
    } finally { clock.mockRestore(); }
  });

  it('a crash says why the model left memory; a deliberate stop says nothing', async () => {
    await boot();
    const seen: Array<Array<{ unloadReason?: string }>> = [];
    sup.on('models-changed', (m) => seen.push(m));
    (sup as any).lastPolledModels = [{ id: 'm', state: 'loaded', loaded: true, sizeBytes: 1 }];
    children[0].emit('exit', 137);
    expect(seen.at(-1)).toEqual([expect.objectContaining({ state: 'unloaded', unloadReason: expect.any(String) })]);
    await sup.ensureRunning();
    (sup as any).lastPolledModels = [{ id: 'm', state: 'loaded', loaded: true, sizeBytes: 1 }];
    await sup.stop();
    expect(seen.at(-1)![0].unloadReason).toBeUndefined();
  });

  it('reports a model process the router says ended, once, even when the line arrives in two pieces', async () => {
    await boot();
    const exits = vi.fn();
    sup.on('model-exit', exits);
    const say = (text: string) => children[0].stderr.emit('data', Buffer.from(text));
    say('srv operator(): instance name=m exited with ');
    say('status 1\nmore\n');
    expect(exits.mock.calls).toEqual([[{ modelId: 'm', code: 1 }]]);
    await sup.stop();
    say('instance name=m exited with status 1\n');
    expect(exits).toHaveBeenCalledTimes(1);
  });

  it('asking for the engine while it is stopping waits for the stop, then starts a fresh one', async () => {
    await boot();
    const first = children[0]; let releaseExit!: () => void;
    first.kill = vi.fn(() => { new Promise<void>((r) => { releaseExit = r; }).then(() => first.emit('exit', 0)); return true; });
    const stopP = sup.stop(); const ensureP = sup.ensureRunning();
    let ensured = false; void ensureP.then(() => { ensured = true; });
    await Promise.resolve();
    expect(ensured).toBe(false);          // must not hand back the URL of the dying server
    releaseExit();
    await stopP; await ensureP;
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(sup.status()).toBe('running');
  });

  it('a child that ignores SIGTERM is killed with SIGKILL', async () => {
    vi.useFakeTimers();
    try {
      await boot();
      const calls: string[] = [];
      children[0].kill = vi.fn((sig: string) => { calls.push(sig); if (sig === 'SIGKILL') setImmediate(() => children[0].emit('exit', 137)); return true; });
      const stopP = sup.stop();
      await vi.advanceTimersByTimeAsync(1_700); // past the TERM grace window, then let the KILL exit land
      await stopP;
      expect(calls).toEqual(['SIGTERM', 'SIGKILL']);
      expect(sup.status()).toBe('stopped');
    } finally { vi.useRealTimers(); }
  });
});

describe('idle stop', () => {
  afterEach(() => { vi.useRealTimers(); });
  const idleOpts = { idleMs: 1_000, idleCheckMs: 100, modelPollMs: 10, readyPollMs: 1 };

  it('stops after the idle time, but never while a reply is still streaming', async () => {
    vi.useFakeTimers();
    const gates: Array<() => void> = [];
    await boot(router({ chat: heldChat(gates) }), idleOpts);
    const res = await sup.trackedFetch(`${ROOT}/v1/chat/completions`, {});
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sup.status()).toBe('running');
    gates[0](); await res.body!.getReader().read();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sup.status()).toBe('stopped');
  });

  // "Keep loaded" must keep the engine up (stopping it would take the model with it); the setting is read fresh each tick,
  // and an unreadable config file must not throw out of the timer (that would crash the whole app).
  it.each([
    ['a resident keep-loaded model holds the engine, until the setting is turned off', 'loaded', true, false, true],
    ['a keep-loaded model that is not resident does not hold it', 'unloaded', true, false, false],
    ['an unreadable config does not hold it, and does not throw', 'loaded', true, true, false],
  ])('%s', async (_n, state, keep, broken, holds) => {
    vi.useFakeTimers();
    let keepLoaded = keep; let unreadable = false;
    const readConfig = () => {
      if (unreadable) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return { cacheDir: FAKE_CACHE, contextSize: 32768, models: { 'a-Q4_K_M': { keepLoaded } } };
    };
    await boot(router({ rows: [row('a-Q4_K_M', state)] }), { readConfig, ...idleOpts });
    unreadable = broken;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sup.status()).toBe(holds ? 'running' : 'stopped');
    if (holds) { keepLoaded = false; await vi.advanceTimersByTimeAsync(5_000); expect(sup.status()).toBe('stopped'); }
  });
});

describe('requests in flight', () => {
  it('counts requests per model, releases on finish, failure or abort, and warm-ups report their outcome', async () => {
    const gates: Array<() => void> = [];
    await boot(router({ chat: heldChat(gates) }));
    const post = (model: string, init: object = {}) =>
      sup.trackedFetch(`${ROOT}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model }), ...init } as any);
    const [a1, a2, b1] = [await post('a-Q4_K_M'), await post('a-Q4_K_M'), await post('b-Q4_K_M')];
    expect([sup.inFlightFor('a-Q4_K_M'), sup.inFlightFor('b-Q4_K_M'), sup.inFlightFor('c-Q4_K_M')]).toEqual([2, 1, 0]);
    expect(sup.busy()).toBe(true);
    gates[0](); await drain(a1);
    expect(sup.inFlightFor('a-Q4_K_M')).toBe(1);
    gates[1](); await drain(a2); gates[2](); await drain(b1);
    expect([sup.inFlightFor('a-Q4_K_M'), sup.inFlightFor('b-Q4_K_M')]).toEqual([0, 0]);
    expect(sup.busy()).toBe(false);

    await expect(post('boom')).rejects.toThrow(/ECONNRESET/);   // a failed request releases its count
    expect([sup.inFlightFor('boom'), sup.busy()]).toEqual([0, false]);
    const ac = new AbortController();                            // an abandoned body is released by the abort
    await post('c-Q4_K_M', { signal: ac.signal });
    expect(sup.busy()).toBe(true);
    ac.abort();
    expect(sup.busy()).toBe(false);

    // Warm-ups: success and failure both read their body, so neither pins the engine busy.
    const results: any[] = []; sup.on('model-load-result', (e) => results.push(e));
    await sup.loadModel('fine-Q4_K_M'); await sup.loadModel('broken-Q4_K_M'); await sup.loadModel('boom-Q4_K_M');
    await vi.waitFor(() => expect(results).toHaveLength(3));
    const by = Object.fromEntries(results.map((e) => [e.modelId, e]));
    expect(by['fine-Q4_K_M']).toMatchObject({ ok: true });
    expect(by['broken-Q4_K_M']).toMatchObject({ ok: false, status: 500, body: 'bad' });
    expect(by['boom-Q4_K_M']).toMatchObject({ ok: false, status: null, body: expect.stringContaining('ECONNRESET') });
    await vi.waitFor(() => expect(sup.busy()).toBe(false));
  });
});

describe('listing models', () => {
  it('maps router states, drops split-file followers, adds sizes and unions in models downloaded after boot', async () => {
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const os = await import('os'); const path = await import('path');
    const cacheDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'k2-cache-'));
    try {
      const part = (n: number) => row(`Qwen-Q4_K_XL-0000${n}-of-00004`, 'unloaded');
      const r = router({ rows: [
        row('boot-model-Q4_K_M', 'loaded'), row('napping', 'sleeping'), row('arriving', 'loading'), row('cold', 'unloaded'),
        row('future', 'some-future-state'), part(1), part(2), part(3), part(4), { status: { value: 'loaded' } }, // the last has no id
      ] });
      await boot(r, { cacheDir });
      // The router only knows what it found at BOOT; these files land afterwards.
      realFs.writeFileSync(path.join(cacheDir, 'boot-model-Q4_K_M.gguf'), Buffer.alloc(4));
      realFs.writeFileSync(path.join(cacheDir, 'downloaded-later-Q4_K_M.gguf'), Buffer.alloc(8));
      const byId = Object.fromEntries((await sup.listModels()).map((m) => [m.id, m]));
      expect(Object.keys(byId).filter((id) => id.startsWith('Qwen'))).toEqual(['Qwen-Q4_K_XL-00001-of-00004']);
      expect(Object.values(byId).map((m) => m.state).sort()).toEqual(['loaded', 'loading', 'sleeping', 'unloaded', 'unloaded', 'unloaded', 'unloaded']);
      expect(byId['future'].state).toBe('unloaded');
      expect(byId['boot-model-Q4_K_M']).toMatchObject({ state: 'loaded', loaded: true, sizeBytes: 4 });
      expect(byId['downloaded-later-Q4_K_M']).toMatchObject({ state: 'unloaded', loaded: false, sizeBytes: 8 });
      // The engine going away mid-call degrades to the disk scan.
      r.mode = 'throw';
      expect((await sup.listModels()).map((m) => m.id).sort()).toEqual(['boot-model-Q4_K_M', 'downloaded-later-Q4_K_M']);
    } finally { realFs.rmSync(cacheDir, { recursive: true, force: true }); }
  });

  it('keeps the picture-ability a REAL router response reports and leaves it unset for anything it cannot read', async () => {
    const odd = (id: string, extra: object) => ({ id, status: { value: 'unloaded' }, ...extra });
    const malformed = [
      { architecture: null }, { architecture: 'image' }, { architecture: ['image'] }, { architecture: { output_modalities: ['text'] } },
      { architecture: { input_modalities: 'image' } }, { architecture: { input_modalities: [1, 2] } }, {},
    ];
    await boot(router({ payload: { ...REAL_MODELS_RESPONSE, data: [...REAL_MODELS_RESPONSE.data, ...malformed.map((m, i) => odd(`odd-${i}`, m))] } }));
    const byId = Object.fromEntries((await sup.listModels()).map((m) => [m.id, m]));
    // Exact arrays: "don't know" must never collapse into "text only", or a vision model would be told it cannot see.
    expect(byId['SmolVLM-256M-Instruct-Q8_0'].inputModalities).toEqual(['text', 'image']);
    expect(byId['SmolVLM-256M-TextOnly-Q8_0'].inputModalities).toEqual(['text']);
    for (let i = 0; i < malformed.length; i++) expect('inputModalities' in byId[`odd-${i}`]).toBe(false);
  });

  it('reports memory in use from LOADED rows only, nothing before it is asked, and drops it on stop', async () => {
    // Sizes make each wrong rule give a different total (loaded 1e9; +sleeping 3e9; +loading 3.4e9; all 11.4e9).
    sup = makeSupervisor(router({ rows: [
      row('awake', 'loaded', { size: 1e9 }), row('napping', 'sleeping', { size: 2e9 }), row('arriving', 'loading', { size: 4e8 }),
      row('cold', 'unloaded', { size: 8e9 }), row('unmeasured', 'loaded'),
    ] }));
    const changed: any[] = []; sup.on('models-changed', (m) => changed.push(m));
    expect(sup.loadedModelsBytes()).toBeUndefined();   // not zero: zero would claim "nothing loaded" about an unasked engine
    await sup.ensureRunning();
    await vi.waitFor(() => expect(changed.length).toBeGreaterThan(0)); // the per-chat banner is driven by this
    await sup.pollModelsNow();
    expect(sup.loadedModelsBytes()).toBe(1e9);
    await sup.stop();
    expect(sup.loadedModelsBytes()).toBeUndefined();
  });

  it('asking one model\'s state answers null (do not know) rather than "unloaded" whenever it cannot find out', async () => {
    const r = router({ rows: [row('obj', 'loaded'), { id: 'str', status: 'sleeping' }] });
    sup = makeSupervisor(r);
    expect(await sup.routerModelState('obj')).toBe(null);           // nobody to ask
    await sup.ensureRunning();
    expect(await sup.routerModelState('obj')).toBe('loaded');
    expect(await sup.routerModelState('str')).toBe('sleeping');     // the older bare-string shape
    expect(await sup.routerModelState('unlisted')).toBe('unloaded'); // unlisted cannot be resident
    expect(r.reloads()).toEqual([]);                                // a read, never the rescan write
    r.rows.push(row('odd', 'evicting'));
    expect(await sup.routerModelState('odd')).toBe(null);
    r.mode = 'error'; expect(await sup.routerModelState('obj')).toBe(null);
    r.mode = 'throw'; expect(await sup.routerModelState('obj')).toBe(null);
  });
});

// The router finds GGUFs at BOOT and re-scans only on GET /models?reload=1, which is a WRITE (it unloads models whose file changed).
describe('router rescan', () => {
  it('rescans only when asked, never from the background poll, and ensureServable fails open', async () => {
    const r = router({ rows: [row('boot-Q4_K_M', 'unloaded')], reloadAdds: ['later-Q4_K_M'], reloadDelayMs: 20 });
    sup = makeSupervisor(r, { modelPollMs: 5, modelPollLoadingMs: 5 });
    await sup.refreshModels();
    expect(r.calls).toEqual([]);                                     // stopped: the next boot scans anyway
    await sup.ensureRunning();
    await vi.waitFor(() => expect(r.calls.filter((c: string) => c.includes('/models')).length).toBeGreaterThan(2)); // it really polled
    expect(r.reloads()).toEqual([]);
    await sup.refreshModels();
    expect(r.reloads()).toEqual(['GET /models?reload=1']);

    r.rows.splice(1); r.calls.length = 0;
    expect(await sup.ensureServable('boot-Q4_K_M')).toBe(true);
    expect(r.reloads()).toEqual([]);                                 // already served: no rescan
    // Three sends picking the same fresh model cause ONE rescan.
    expect(await Promise.all([1, 2, 3].map(() => sup.ensureServable('later-Q4_K_M')))).toEqual([true, true, true]);
    expect(r.reloads()).toHaveLength(1);
    expect(await sup.ensureServable('never-existed-Q4_K_M')).toBe(false); // a real answer, so the caller can say something accurate
    r.mode = 'throw';
    expect(await sup.ensureServable('whatever-Q4_K_M')).toBe(true);  // a probe that cannot answer must not block a send
  });
});

describe('model poll cadence', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('polls every 10 s while nothing loads, and a load started mid-wait brings the poll forward to 400 ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const r = router({ rows: [row('m-Q4_K_M', 'loaded', { size: 1_000 })] });
    sup = makeSupervisor(r, { readyPollMs: 1, scanCacheImpl: async () => [] });
    const ready = sup.ensureRunning();
    await vi.advanceTimersByTimeAsync(50); await ready;
    await vi.advanceTimersByTimeAsync(0);                            // the boot-time poll lands
    const polls = () => r.calls.filter((c: string) => c.includes('/models')).length;
    const base = polls();
    expect(base).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(9_500);
    expect(polls()).toBe(base);                                      // the old 1.5 s cadence would have polled six times by now
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls()).toBe(base + 1);
    r.rows[0].status.value = 'loading';
    await sup.loadModel('m-Q4_K_M');                                 // the nudge sees 'loading'
    await vi.advanceTimersByTimeAsync(0);
    const afterNudge = polls();
    await vi.advanceTimersByTimeAsync(1_000);                        // the idle timer had ~9 s left; the loading cadence took over
    expect(polls()).toBeGreaterThanOrEqual(afterNudge + 2);
  });
});

const MODEL_CMD = 'llama-server\0--model\0/cache/m-Q4_K_M.gguf\0';
const statusWith = (kb: number) => `Name:\tllama-server\nVmRSS:\t   ${kb} kB\n`;
/** An in-memory /proc that records which paths were read. */
function fakeProcFs(files: Record<string, string>) {
  const reads: string[] = []; const dirs: string[] = [];
  const procFs: ProcFs = {
    readFile: async (p) => { reads.push(p); return p in files ? files[p] : enoent(); },
    readdir: async (d) => {
      dirs.push(d);
      const prefix = d.endsWith('/') ? d : `${d}/`;
      const names = new Set(Object.keys(files).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split('/')[0]));
      return names.size ? [...names] : enoent();
    },
  };
  return { procFs, reads, dirs };
}

describe('load progress', () => {
  it('finds the model child cheaply, cross-checks its command line, and reads memory and bytes read', async () => {
    let p = fakeProcFs({
      '/proc/100/task/100/children': '200 300', '/proc/200/cmdline': 'llama-server\0--model\0/cache/other.gguf\0', '/proc/200/status': statusWith(1),
      '/proc/300/cmdline': MODEL_CMD, '/proc/300/status': statusWith(2048), '/proc/999/cmdline': MODEL_CMD, // a stranger: never needed
    });
    expect(await findModelChildRss('m-Q4_K_M', 100, undefined, p.procFs)).toEqual({ pid: 300, bytes: 2048 * 1024 });
    expect(p.dirs).not.toContain('/proc'); expect(p.reads).not.toContain('/proc/999/cmdline');
    // A pid remembered from an earlier tick costs three small reads and no listing; bytes read is what climbs on a GPU load.
    p = fakeProcFs({ '/proc/300/cmdline': MODEL_CMD, '/proc/300/status': statusWith(160_000), '/proc/300/io': 'rchar: 30900000000\nwchar: 12\n' });
    expect(await findModelChildRss('m-Q4_K_M', 100, 300, p.procFs)).toEqual({ pid: 300, bytes: 160_000 * 1024, readBytes: 30_900_000_000 });
    expect(p.reads).toEqual(['/proc/300/cmdline', '/proc/300/status', '/proc/300/io']); expect(p.dirs).toEqual([]);
    // A remembered pid the kernel reused for another program is not reported; the search runs again.
    p = fakeProcFs({ '/proc/300/cmdline': 'bash\0', '/proc/300/status': statusWith(1), '/proc/100/task/100/children': '400', '/proc/400/cmdline': MODEL_CMD, '/proc/400/status': statusWith(8) });
    expect(await findModelChildRss('m-Q4_K_M', 100, 300, p.procFs)).toEqual({ pid: 400, bytes: 8 * 1024 });
    // No children file: fall back to the whole-/proc scan (non-numeric entries skipped). Nothing found, or unreadable: undefined.
    p = fakeProcFs({ '/proc/1/cmdline': 'init\0', '/proc/555/cmdline': MODEL_CMD, '/proc/555/status': statusWith(16), '/proc/self/cmdline': MODEL_CMD });
    expect(await findModelChildRss('m-Q4_K_M', 100, undefined, p.procFs)).toEqual({ pid: 555, bytes: 16 * 1024 });
    expect(p.dirs).toContain('/proc');
    expect(await findModelChildRss('m-Q4_K_M', 100, undefined, fakeProcFs({ '/proc/1/cmdline': 'init\0' }).procFs)).toBeUndefined();
    expect(await findModelChildRss('m-Q4_K_M', 100, 300, emptyProcFs)).toBeUndefined();
  });

  /** /proc for the fake engine (pid 4242) with one model child whose status read can be gated. */
  function procWith(opts: { gate?: Promise<void>; rss?: () => number; rchar?: () => number | null }) {
    let statusReads = 0;
    const procFs: ProcFs = {
      readdir: async (d) => (d === '/proc/4242/task' ? ['4242'] : enoent()),
      readFile: async (p) => {
        if (p === '/proc/4242/task/4242/children') return '5000';
        if (p === '/proc/5000/cmdline') return MODEL_CMD;
        if (p === '/proc/5000/status') { statusReads += 1; await opts.gate; return statusWith(opts.rss?.() ?? 500); }
        if (p === '/proc/5000/io' && opts.rchar?.() != null) return `rchar: ${opts.rchar()}\n`;
        return enoent();
      },
    };
    return { procFs, statusReads: () => statusReads };
  }
  const loadingRouter = () => router({ rows: [row('m-Q4_K_M', 'loaded', { size: 10_000_000 })] });
  const setState = (r: any, s: string) => { r.rows[0].status.value = s; };

  it('overlapping polls share one lookup; the bar follows bytes read when memory is flat; a wake from sleep counts only new reads', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let rchar: number | null = null;
    const proc = procWith({ gate, rss: () => 100, rchar: () => rchar });
    const r = loadingRouter();
    await boot(r, { procFs: proc.procFs, scanCacheImpl: async () => [] });
    setState(r, 'loading');
    const emitted: any[] = []; sup.on('models-changed', (ms) => emitted.push(ms));
    const a = sup.pollModelsNow(); const b = sup.pollModelsNow();
    await vi.waitFor(() => expect(proc.statusReads()).toBe(1));
    release(); await Promise.all([a, b]);
    expect(proc.statusReads()).toBe(1);                              // the second poll joined the first lookup
    expect(emitted.at(-1)?.[0]).toMatchObject({ id: 'm-Q4_K_M', state: 'loading', loadedBytes: 100 * 1024 });

    rchar = 4_000_000;                                               // memory flat (as on Vulkan), bytes read climbing
    await sup.pollModelsNow();
    expect(sup.latestModels()?.[0]).toMatchObject({ state: 'loading', loadedBytes: 4_000_000 });
    rchar = 9_800_000; await sup.pollModelsNow();
    setState(r, 'loaded'); await sup.pollModelsNow();
    setState(r, 'loading'); rchar = 9_800_000 + 1_500_000;           // same process wakes: its counter already holds the first load
    await sup.pollModelsNow();
    expect(sup.latestModels()?.[0]).toMatchObject({ state: 'loading', loadedBytes: 1_500_000 });
  });

  it('with no byte reading a load carries its expected time, and a finished load reports how long it took', async () => {
    const r = loadingRouter(); const expectedLoadMs = vi.fn(() => 12_000);
    await boot(r, { scanCacheImpl: async () => [], expectedLoadMs });
    const timed: any[] = []; sup.on('load-timed', (e) => timed.push(e));
    setState(r, 'loading');
    await sup.pollModelsNow();
    expect(sup.latestModels()?.[0]).toMatchObject({ state: 'loading', loadExpectedMs: 12_000 });
    expect(expectedLoadMs).toHaveBeenCalledWith('m-Q4_K_M', 10_000_000);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 9_000); // the load began 9 s ago
    try { setState(r, 'loaded'); await sup.pollModelsNow(); } finally { clock.mockRestore(); }
    expect(timed).toHaveLength(1);
    expect(timed[0]).toMatchObject({ modelId: 'm-Q4_K_M', sizeBytes: 10_000_000 });
    expect(timed[0].ms).toBeGreaterThanOrEqual(9_000);
  });

  it('stopping tells listeners every model is unloaded, and a lookup finishing after the stop leaves nothing behind', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const proc = procWith({ gate });
    const r = loadingRouter();
    await boot(r, { procFs: proc.procFs, scanCacheImpl: async () => [] });
    setState(r, 'loading');
    const emitted: any[] = []; sup.on('models-changed', (ms) => emitted.push(ms));
    const poll = sup.pollModelsNow();
    await vi.waitFor(() => expect(proc.statusReads()).toBe(1));
    await sup.stop();
    release(); await poll;
    // The stale reading must not become a "loading" tracker (it would hold the next run's poll at the fast cadence) or a memory figure.
    expect((sup as any).loadProgress.size).toBe(0);
    expect((sup as any).loadingPid.size).toBe(0);
    expect(sup.loadedModelsBytes()).toBeUndefined();
    expect(sup.latestModels()).toBeNull();
    expect(emitted).toEqual([[expect.objectContaining({ id: 'm-Q4_K_M', state: 'unloaded', loaded: false })]]); // only the stop's own notice
  });
});

describe('parsers', () => {
  it('reads which model section the engine refused, and which output means "the preset file is at fault"', () => {
    for (const [text, id] of [
      ["E srv llama_server: option 'not-a-real-flag' not recognized in preset 'gemma-4-E2B-it-Q8_0'", 'gemma-4-E2B-it-Q8_0'],
      ["option 'x' not recognized in preset 'it's-a-model-Q4_K_M'", "it's-a-model-Q4_K_M"],  // ids are FILENAMES: a quote survives
      ["option 'x' not recognized in preset '*'", null],                                     // the global section: nothing to drop
      ['ggml_vulkan: Device memory allocation failed', null],
    ] as const) expect(rejectedPresetModel(text), text).toBe(id);
    for (const [text, preset] of [
      ["option 'x' not recognized in preset 'y'", true], ['failed to parse server config file: /x/models.ini', true],
      ['preset file does not exist: /x/models.ini', true], ['failed to initialize router models: anything', true],
      ['ggml_vulkan: Device memory allocation failed', false], ['error: invalid argument: --models-dir', false],
    ] as const) expect(isPresetStartupFailure(text), text).toBe(preset);
    expect(presetErrorLine("0.00.050.247 E srv    llama_server: option 'q' not recognized in preset 'm-Q4_K_M'"))
      .toBe("option 'q' not recognized in preset 'm-Q4_K_M'");
  });

  it('reads the model a request names, and never guesses', () => {
    expect(requestModelId({ body: JSON.stringify({ model: 'a-Q4_K_M', messages: [] }) })).toBe('a-Q4_K_M');
    for (const req of [{ body: JSON.stringify({ messages: [] }) }, { body: 'not json' }, { body: '{ broken' }, {}, undefined, { body: JSON.stringify({ model: 42 }) }])
      expect(requestModelId(req as never)).toBeNull();
  });

  it('finds the process listening on a port from each platform\'s tool output, matching the port exactly', () => {
    const ss = [
      'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN 0      511    127.0.0.1:9920      0.0.0.0:*     users:(("llama-server",pid=111523,fd=20))',
      'LISTEN 0      511    127.0.0.1:9900      0.0.0.0:*     users:(("node",pid=777,fd=25))',
    ].join('\n');
    expect([parseSsListenerPid(ss, 9920), parseSsListenerPid(ss, 9900)]).toEqual([111523, 777]);
    for (const port of [1234, 992, 99]) expect(parseSsListenerPid(ss, port)).toBeNull(); // a PREFIX of a listening port must not match
    expect([parseLsofPid('p4821\nf3\n'), parseLsofPid(''), parseLsofPid('COMMAND  PID USER\n')]).toEqual([4821, null, null]);
    const net = [
      '  TCP    127.0.0.1:9920         0.0.0.0:0              LISTENING       22234',
      '  TCP    127.0.0.1:9920         127.0.0.1:55000        ESTABLISHED     999', // not LISTENING: ignored
      '  TCP    0.0.0.0:9900           0.0.0.0:0              LISTENING       5555',
    ].join('\n');
    expect([parseNetstatListenerPid(net, 9920), parseNetstatListenerPid(net, 9900), parseNetstatListenerPid(net, 4321)]).toEqual([22234, 5555, null]);
  });
});
