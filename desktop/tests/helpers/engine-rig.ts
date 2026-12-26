// Shared rig for the EngineManager scenario tests (engine-lifecycle / engine-routing): a temp home that is cleaned up
// after each test, a planted engine install, a fake llama-server child and a fake router (fetch) that records what it
// was asked. vi.mock('child_process') cannot live here (it is hoisted per test file), so the routing file owns the
// spawn mock and hands children out from fakeChild().
import { vi, expect } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { NativeHome } from '../../src/main/native-home';
import { EngineManager } from '../../src/main/engine/engine-manager';
import { ENGINE_VERSION } from '../../src/main/engine/engine-pin';

export interface Rig {
  root: string; userData: string; cacheDir: string; home: NativeHome;
  /** The router's preset file. Spelled out here (not imported) because tests assert WHERE it lands. */
  presetPath: string;
  cleanup(): Promise<void>;
}
export function makeRig(prefix: string): Rig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  return {
    root, cacheDir, userData: path.join(root, 'userData'), home: new NativeHome(root),
    presetPath: path.join(root, '.youcoded', 'engine', 'models.ini'),
    // A background write the manager started (drive scans, status files) can land mid-delete. rmSync's own retries only
    // repeat the last rmdir, so a file that lands then stays: start the whole delete over, after letting the write finish.
    cleanup: async () => {
      for (let tries = 1; ; tries++) {
        try { fs.rmSync(root, { recursive: true, force: true }); return; } catch (e) { if (tries === 40) throw e; }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}

/** Plant a usable install (so nothing is downloaded); `version` is a parameter because update tests need a mismatch. */
export function plantInstall(userData: string, backend = 'cpu', opts: { version?: string; devices?: unknown } = {}): string {
  const version = opts.version ?? ENGINE_VERSION;
  const dir = path.join(userData, 'engine', `${version}-${backend}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
  fs.writeFileSync(path.join(dir, '.complete'),
    JSON.stringify({ version, backend, binaryRelPath: 'llama-server.exe', devices: opts.devices }));
  return dir;
}

export function fakeChild(): ChildProcess {
  const ee = new EventEmitter() as any;
  ee.stdout = new EventEmitter(); ee.stderr = new EventEmitter();
  ee.kill = vi.fn(() => { setImmediate(() => ee.emit('exit', 0)); return true; });
  ee.pid = 4242;
  return ee;
}

export const PORT = 9999;
export const routerRow = (id: string, status: string) => ({ id, status: { value: status } });

/** A router that answers /health, lists models, records every URL and every unload, and can be told (by setting
 *  fields on it) to hold a chat reply open (streamFor), refuse a reload (reloadFails) or answer /props. */
export function routerFetch() {
  const f: any = vi.fn(async (input: any, init?: any) => {
    const url = String(input);
    f.urls.push(url);
    const own = f.streamFor?.(url, init);
    if (own) return own;
    if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
    if (url.includes('/models/unload')) {
      try { f.unloaded.push(JSON.parse(String(init?.body)).model); } catch { f.unloaded.push('?'); }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes('reload=1') && f.reloadFails) return f.reloadFails;
    if (url.includes('/props')) {
      const named = new URL(url).searchParams.has('model');
      // The bare answer is what the real router gives: nothing described, n_ctx 0, no slot field.
      return { ok: true, status: 200, json: async () => (named ? f.namedProps : { model_path: 'none', default_generation_settings: { n_ctx: 0 } }) };
    }
    if (url.includes('/models')) return { ok: true, status: 200, json: async () => ({ data: f.models }) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  });
  f.urls = [] as string[]; f.unloaded = [] as string[];
  // Both listed, so ensureServable never fires a rescan of its own (a stray reload would be counted as ours).
  f.models = [routerRow('alpha', 'unloaded'), routerRow('beta', 'unloaded')] as unknown[];
  f.namedProps = {} as unknown;
  f.reloads = () => (f.urls as string[]).filter((u) => u.includes('reload=1'));
  return f;
}

/** A manager wired to the fake router. The apply wait's bound is deliberately far longer than any wait in the tests:
 *  vi.waitFor defaults to 15 s, so a short bound would make "it applied" true for a probe that meant "applied WITHOUT
 *  waiting". Tests about the bound pass their own. */
export function routerManager(rig: Rig, fetchImpl: unknown, extra: Record<string, unknown> = {}, port = PORT) {
  return new EngineManager(rig.home, rig.userData, port, {
    fetchImpl: fetchImpl as any,
    probeChip: async () => ({ vendor: null, gfxTarget: null }),
    supervisorOpts: { pidOnPort: () => 4242, exeForPid: () => null, readyDeadlineMs: 2_000, readyPollMs: 5 },
    configApplyPollMs: 2,
    configApplyMaxWaitMs: 60_000,
    checkFlags: async () => ({ ok: true as const }), // the real save-time flag check spawns llama-server
    ...extra,
  });
}

/** Start a tracked chat request (naming `modelId` in its body, or none) whose answer is held open until finish(). */
export async function streamingReply(m: EngineManager, f: any, modelId: string | null, port = PORT) {
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const prior = f.streamFor;
  f.streamFor = (url: string, init: any) => (url.includes('/chat/completions')
    && String(init?.body ?? '').includes(modelId === null ? '' : `"model":"${modelId}"`)
    ? new Response(source, { status: 200 }) : prior?.(url, init));
  const hook = m.registryHook();
  await hook.ensureRunning();
  // A request with no body at all is the shape requestModelId cannot read a model out of.
  const res = await hook.fetchImpl()(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', ...(modelId === null ? {} : { body: JSON.stringify({ model: modelId, messages: [] }) }),
  } as any);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  let text = ''; const dec = new TextDecoder();
  const drain = (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; text += dec.decode(value); } })();
  controller.enqueue(enc.encode('the first half '));
  await vi.waitFor(() => { expect(text).toBe('the first half '); });
  return {
    received: () => text,
    finish: async () => { controller.enqueue(enc.encode('and the second.')); controller.close(); await drain; },
  };
}
