// Native, permission, specialist, model and handoff channels in the channel table. channel-table-families.test.ts
// covers one handler per entry; this pins what a phone may do or is refused, and where the doors differ.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const noteModelUsed = vi.fn();
vi.mock('../src/main/conversations/service', () => ({ noteModelUsed: (...a: unknown[]) => noteModelUsed(...a) }));

import { IPC } from '../src/shared/backend-contract';
import { CHANNEL_TABLE, findChannel, serveRemoteChannel } from '../src/main/ipc/channel-table';
import { bindPermissionHooks } from '../src/main/ipc/permissions';
import { bindHandoffRoute } from '../src/main/ipc/handoff';
import { bindSkillsDeps } from '../src/main/ipc/skills';

// A runtime with no Antigravity chats: native:send / native:interrupt check `agy.has(id)` first.
const NO_AGY = { has: () => false, respondPermission: () => false };

const FAMILY = /^(native|permission|permissions|specialists|model|handoff):/;
// Pushes and the capability flag are never entries.
const NOT_ENTRIES = new Set<string>([
  IPC.NATIVE_SUPPORTED, IPC.NATIVE_PERMISSION_MODE, IPC.NATIVE_SESSION_CONTEXT, IPC.NATIVE_MODEL_STATE, IPC.NATIVE_SHELL_EVENT, IPC.SPECIALISTS_EVENT,
]);
const desktopCtx = (runtime: any, extra: any = {}): any => ({ door: 'desktop', runtime, broadcast: () => {}, ...extra });
const phoneCtx = (runtime: any, extra: any = {}): any => ({ door: 'remote', runtime, broadcast: () => {}, clientId: 'phone-a', ...extra });
const call = (name: string, payload: unknown, ctx: any) => findChannel(name)!.handler(payload, ctx);
// A handler may throw synchronously (Electron turns that into a rejected invoke); this makes both shapes a rejection.
const callAsync = (name: string, payload: unknown, ctx: any) => Promise.resolve().then(() => call(name, payload, ctx));

afterEach(() => { noteModelUsed.mockReset(); bindPermissionHooks(undefined); bindHandoffRoute(undefined); vi.restoreAllMocks(); });

describe('what is in the table and who may call it', () => {
  it('every native, permission(s), specialists, model and handoff request name in the contract has an entry', () => {
    const inTable = new Set(CHANNEL_TABLE.map((d) => d.name));
    const names = Object.values(IPC).filter((v) => FAMILY.test(v) && !NOT_ENTRIES.has(v));
    // 28 native + permission:respond + 3 permissions + 8 specialists + 3 model + 7 handoff; a new one must be decided here.
    expect(names.length).toBe(50);
    expect(names.filter((n) => !inTable.has(n))).toEqual([]);
  });

  it('a phone may use every native channel, /clear and /skill-name included, and the old refusal is gone', async () => {
    const refused = CHANNEL_TABLE.filter((d) => FAMILY.test(d.name) && (d.desktopOnly || d.remoteAllowed === false)).map((d) => d.name).sort();
    // The specialist editor writes files that decide what a helper may do: the computer's own window only.
    expect(refused).toEqual(['specialists:delete', 'specialists:read', 'specialists:save']);
    // The old refusal is gone: the phone's door now reaches the assistant host for both.
    const clear = vi.fn(() => ({ ok: true }));
    const invokeSkill = vi.fn(async () => ({ ok: true }));
    const rt = { agy: NO_AGY, nativeHost: { clear, invokeSkill } };
    expect(await serveRemoteChannel(findChannel('native:clear')!, { sessionId: 's' }, phoneCtx(rt))).toEqual({ reply: true, payload: { ok: true } });
    expect(await serveRemoteChannel(findChannel('native:invoke-skill')!, { sessionId: 's', skill: 'x', args: 'a' }, phoneCtx(rt))).toEqual({ reply: true, payload: { ok: true } });
    expect(clear).toHaveBeenCalledWith('s');
    expect(invokeSkill).toHaveBeenCalledWith('s', 'x', 'a');
  });

  it('native:switch-model sets an Antigravity chat\'s FAMILY, or only its thinking level when the binding carries an effort (no extra channel)', async () => {
    const setModel = vi.fn(async () => ({ status: 'switched' })); const setEffort = vi.fn(async () => ({ status: 'switched' }));
    const rt: any = { agy: { has: () => true, setModel, setEffort }, nativeHost: {} };
    await call('native:switch-model', { sessionId: 'a', binding: { providerId: 'antigravity', modelId: 'claude-opus-5-5' } }, desktopCtx(rt));
    expect(setModel).toHaveBeenCalledWith('a', 'claude-opus-5-5');
    expect(setEffort).not.toHaveBeenCalled();
    await call('native:switch-model', { sessionId: 'a', binding: { providerId: 'antigravity', modelId: '', effort: 'xhigh' } }, phoneCtx(rt));
    expect(setEffort).toHaveBeenCalledWith('a', 'xhigh');
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it('native:switch-model with a mode sets only Antigravity\'s own mode, from the computer and a phone, and never the app\'s permission mode', async () => {
    const setMode = vi.fn(async () => ({ status: 'switched' })); const setModel = vi.fn(); const setEffort = vi.fn(); const setPermissionMode = vi.fn();
    const rt: any = { agy: { has: () => true, setMode, setModel, setEffort }, nativeHost: { setPermissionMode } };
    for (const ctx of [desktopCtx(rt), phoneCtx(rt)]) await call('native:switch-model', { sessionId: 'a', binding: { providerId: 'antigravity', modelId: '', mode: 'auto' } }, ctx);
    expect(setMode.mock.calls).toEqual([['a', 'auto'], ['a', 'auto']]);
    expect([setModel, setEffort, setPermissionMode].every((f) => f.mock.calls.length === 0)).toBe(true);
  });

  it('the push channels and the capability flag are not entries', () => {
    for (const n of NOT_ENTRIES) expect(findChannel(n)).toBeUndefined();
  });
});

describe('cancelling a queued message from a phone (one-core R5-4a)', () => {
  it('the phone may cancel and send-now a waiting message, with the same host call the computer makes', async () => {
    for (const name of ['native:queue-remove', 'native:queue-send-now']) {
      const def = findChannel(name)!;
      expect(def.desktopOnly, name).toBeFalsy();
      expect(def.remoteAllowed, name).not.toBe(false);
    }
    const removeQueued = vi.fn(() => true);
    const rt: any = { agy: NO_AGY, nativeHost: { removeQueued } };
    expect(await call('native:queue-remove', { sessionId: 's', queueId: 'q1' }, phoneCtx(rt))).toBe(true);
    expect(await call('native:queue-remove', { sessionId: 's', queueId: 'q1' }, desktopCtx(rt))).toBe(true);
    expect(removeQueued).toHaveBeenNthCalledWith(1, 's', 'q1');
    expect(removeQueued).toHaveBeenNthCalledWith(2, 's', 'q1');
  });
});

const admissionToken = {};
const readyAdmission = { inputAdmission: () => admissionToken, inputAdmissionCurrent: () => true };

describe('native:send', () => {
  it('refuses a startup-window request before attachment preparation or send-chain waiting', async () => {
    const send = vi.fn(() => ({ status: 'sent' }));
    const prepare = vi.fn(async () => ({ kind: 'unchanged' }));
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, inputAdmission: () => undefined, startupStateFor: () => ({ phase: 'connecting' }) },
      records: { noteSend: vi.fn() }, imagePreparer: { prepare, preparedPathFor: () => null } };
    expect(await call('native:send', { sessionId: 'opening', text: 'still a draft', attachments: ['/a.png'] }, desktopCtx(rt)))
      .toEqual({ status: 'failed', reason: 'initializing' });
    expect(prepare).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
    expect(rt.records.noteSend).not.toHaveBeenCalled();
  });

  it('never submits prepared input to a replacement session generation', async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    let current = true;
    const send = vi.fn(() => ({ status: 'sent' }));
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, inputAdmission: () => admissionToken, inputAdmissionCurrent: () => current,
      imageLimitsFor: () => ({ maxEdgePx: 8192, maxPatches: 30000 }) }, records: { noteSend: vi.fn() },
      imagePreparer: { preparedPathFor: () => null, prepare: async () => { entered(); await gate; return { kind: 'unchanged' }; } } };
    const pending = call('native:send', { sessionId: 'replaced', text: 'old generation', attachments: ['/a.png'] }, desktopCtx(rt));
    await preparing; current = false; release();
    expect(await pending).toEqual({ status: 'failed', reason: 'changed' });
    expect(send).not.toHaveBeenCalled(); expect(rt.records.noteSend).not.toHaveBeenCalled();
  });
  it('hands the host only text paths, for a window and for a phone alike', async () => {
    const send = vi.fn(() => ({ status: 'sent' }));
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send } };
    await call('native:send', { sessionId: 's', text: 'hi', attachments: ['/a.png', 7, null, '/b.txt'] }, desktopCtx(rt));
    await call('native:send', { sessionId: 's', text: 'hi', attachments: '/not-an-array' }, phoneCtx(rt));
    expect(send).toHaveBeenNthCalledWith(1, 's', 'hi', ['/a.png', '/b.txt'], ['/a.png', '/b.txt']);
    expect(send).toHaveBeenNthCalledWith(2, 's', 'hi', [], []);
  });
  it('prepares every picture attachment against the session limits and hands the host the model-facing paths', async () => {
    const send = vi.fn(() => ({ status: 'sent' }));
    const prepare = vi.fn(async (p: string, _limits: unknown) => p.endsWith('huge.png')
      ? { kind: 'prepared', path: '/cache/abc-huge.png', width: 2904, height: 17528, preparedWidth: 1221, preparedHeight: 7372 } : { kind: 'unchanged' });
    const limits = { maxEdgePx: 8192, maxPatches: 30_000 };
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, imageLimitsFor: () => limits }, records: { noteSend: vi.fn() }, imagePreparer: { prepare, preparedPathFor: () => null } };
    expect(await call('native:send', { sessionId: 's', text: 'hi', attachments: ['/a/huge.png', 7, '/b.txt', '/c/ok.png'] }, desktopCtx(rt))).toEqual({ status: 'sent' });
    expect(prepare.mock.calls.map((c: any[]) => c[0])).toEqual(['/a/huge.png', '/c/ok.png']);   // only deliverable images are prepared
    expect(prepare.mock.calls[0][1]).toBe(limits);
    // A prepared picture carries its original's path and size (for the "downscaled" note); the rest stay bare paths, byte-identical.
    expect(send).toHaveBeenCalledWith('s', 'hi', ['/a/huge.png', '/b.txt', '/c/ok.png'],
      [{ path: '/cache/abc-huge.png', original: { path: '/a/huge.png', width: 2904, height: 17528 } }, '/b.txt', '/c/ok.png']);
  });
  it('a refused preparation reaches the host as a marker carrying the reason, so the note says what really happened', async () => {
    const send = vi.fn(() => ({ status: 'sent' }));
    const reason = 'is 20000×20000 px — too large to downscale for the model (over 80 megapixels). Crop or shrink it with Bash (e.g. magick in.png -resize 4000x4000 out.png) and Read the copy.';
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, imageLimitsFor: () => ({ maxEdgePx: 8192, maxPatches: 30_000 }) }, records: { noteSend: vi.fn() },
      imagePreparer: { prepare: async () => ({ kind: 'refused', reason, width: 20000, height: 20000 }), preparedPathFor: () => null } };
    await call('native:send', { sessionId: 's', text: 'hi', attachments: ['/vast.png'] }, desktopCtx(rt));
    expect(send).toHaveBeenCalledWith('s', 'hi', ['/vast.png'], [{ path: '/vast.png', prepareFailed: reason }]);
  });
  it('a preparer that throws never blocks the send; the original path is used', async () => {
    const send = vi.fn(() => ({ status: 'sent' }));
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, imageLimitsFor: () => ({ maxEdgePx: 1, maxPatches: 1 }) }, records: { noteSend: vi.fn() }, imagePreparer: { prepare: async () => { throw new Error('boom'); }, preparedPathFor: () => null } };
    expect(await call('native:send', { sessionId: 's', text: 'hi', attachments: ['/a.png'] }, desktopCtx(rt))).toEqual({ status: 'sent' });
    expect(send).toHaveBeenCalledWith('s', 'hi', ['/a.png'], ['/a.png']);
  });
  it('sends to one session are serialised: a plain follow-up waits behind a message whose picture is still being prepared', async () => {
    const order: string[] = [];
    const send = vi.fn((_s: string, text: string) => { order.push(text); return { status: 'sent' }; });
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const preparing = new Promise<void>((r) => { entered = r; });   // resolved the moment the preparer is entered — no microtask guessing
    const rt: any = { agy: NO_AGY, nativeHost: { ...readyAdmission, send, imageLimitsFor: () => ({ maxEdgePx: 8192, maxPatches: 30_000 }) }, records: { noteSend: vi.fn() },
      imagePreparer: { prepare: async () => { entered(); await gate; return { kind: 'prepared', path: '/cache/x.png' }; }, preparedPathFor: () => null } };
    const first = call('native:send', { sessionId: 's', text: 'with picture', attachments: ['/a.png'] }, desktopCtx(rt));
    const second = call('native:send', { sessionId: 's', text: 'plain follow-up' }, desktopCtx(rt));
    const other = call('native:send', { sessionId: 'other', text: 'another session' }, desktopCtx(rt));
    await preparing;
    await other;
    expect(order).toEqual(['another session']);          // the picture is still being prepared; the follow-up waits; another session is not held back
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['another session', 'with picture', 'plain follow-up']);
  });
  it('a phone that arrives before the runtime exists is told "not live", as before', async () => {
    expect(await call('native:send', { sessionId: 's', text: 'x' }, phoneCtx(null))).toEqual({ status: 'failed', reason: 'not-live' });
    expect(await call('native:queue-remove', { sessionId: 's', queueId: 'q' }, phoneCtx(null))).toBe(false);
    expect(await call('native:get-permission-mode', { sessionId: 's' }, phoneCtx(null))).toBe('ask');
    expect(await call('native:sessions-list', undefined, phoneCtx(null))).toEqual([]);
  });
});

describe('model swaps record the model used, for a phone too', () => {
  const rt = (extra: any = {}): any => ({
    agy: NO_AGY, nativeHost: { setBinding: vi.fn(async () => true), switchModel: vi.fn(async () => ({ status: 'switched' })) },
    resolvePortableModel: vi.fn(async () => ({ modelId: 'm1' })), ...extra,
  });
  it('set-binding and switch-model write through on both doors; a failed swap writes nothing', async () => {
    for (const ctx of [desktopCtx(rt()), phoneCtx(rt())]) {
      await call('native:set-binding', { sessionId: 's', binding: { providerId: 'p', modelId: 'm1' } }, ctx);
      await call('native:switch-model', { sessionId: 's', binding: { providerId: 'p', modelId: 'm1' } }, ctx);
    }
    expect(noteModelUsed).toHaveBeenCalledTimes(4);
    noteModelUsed.mockClear();
    const failing = rt();
    failing.nativeHost.setBinding = vi.fn(async () => false);
    failing.nativeHost.switchModel = vi.fn(async () => ({ status: 'needs-summary' }));
    await call('native:set-binding', { sessionId: 's', binding: { providerId: 'p', modelId: 'm' } }, phoneCtx(failing));
    await call('native:switch-model', { sessionId: 's', binding: { providerId: 'p', modelId: 'm' } }, phoneCtx(failing));
    expect(noteModelUsed).not.toHaveBeenCalled();
  });
  it('switch-model keeps its coded failure answers (never throws across the bridge)', async () => {
    const boom = rt();
    boom.nativeHost.switchModel = vi.fn(async () => { throw new Error('gone'); });
    expect(await call('native:switch-model', { sessionId: 's', binding: { providerId: 'p', modelId: 'm' } }, phoneCtx(boom)))
      .toEqual({ status: 'failed', reason: 'error', detail: 'gone' });
    expect(await call('native:switch-model', { sessionId: 's', binding: { providerId: 'p', modelId: 'm' } }, phoneCtx(null)))
      .toEqual({ status: 'failed', reason: 'not-live' });
  });
  it("switch-model on an Antigravity chat goes to agy (not the native host), on both doors, with agy's own failure text", async () => {
    const setModel = vi.fn(async (_id: string, m: string) => (m === 'bad' ? { status: 'failed', reason: 'error', detail: 'unknown model' } : { status: 'switched' }));
    const switchModel = vi.fn();
    const runtime = { agy: { ...NO_AGY, has: (id: string) => id === 'agy-1', setModel }, nativeHost: { switchModel }, resolvePortableModel: async () => null };
    for (const ctx of [desktopCtx(runtime), phoneCtx(runtime)]) {
      expect(await call('native:switch-model', { sessionId: 'agy-1', binding: { providerId: 'antigravity', modelId: 'm-2' } }, ctx)).toEqual({ status: 'switched' });
      expect(await call('native:switch-model', { sessionId: 'agy-1', binding: { providerId: 'antigravity', modelId: 'bad' } }, ctx)).toEqual({ status: 'failed', reason: 'error', detail: 'unknown model' });
    }
    expect(setModel).toHaveBeenCalledWith('agy-1', 'm-2');
    expect(switchModel).not.toHaveBeenCalled();
  });
});

describe('permission mode and settings', () => {
  it('an unknown permission mode is a thrown failure; on a phone it becomes the table\'s failure answer, which the page turns into an error', async () => {
    const host = { setPermissionMode: vi.fn(() => { throw new Error('unknown mode'); }) };
    await expect(callAsync('native:set-permission-mode', { sessionId: 's', mode: 'x' }, desktopCtx({ agy: NO_AGY, nativeHost: host }))).rejects.toThrow();
    const out: any = await serveRemoteChannel(findChannel('native:set-permission-mode')!, { sessionId: 's', mode: 'x' }, phoneCtx({ agy: NO_AGY, nativeHost: host }));
    expect(out.payload).toMatchObject({ ok: false, error: 'unknown mode', tableHandlerFailed: true });
  });
  it('context preferences refuse an absent runtime and the YOUCODED_NATIVE=0 kill switch on both doors, with the old sentence', async () => {
    for (const ctx of [desktopCtx(null), phoneCtx(null)]) {
      await expect(callAsync('native:get-context-preferences', undefined, ctx)).rejects.toThrow('Native context preferences are not supported');
    }
    vi.stubEnv('YOUCODED_NATIVE', '0');
    try {
      const rt: any = { contextSettings: { read: vi.fn(), update: vi.fn() } };
      await expect(callAsync('native:set-context-preferences', { patch: {} }, phoneCtx(rt))).rejects.toThrow('Native context preferences are not supported');
      expect(rt.contextSettings.update).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('native:session-context-text: one entry, two honest bodies', () => {
  const desktop = (host: any, read = vi.fn()) => desktopCtx({ agy: NO_AGY, nativeHost: host }, { desktop: { sessionManager: { getSession: () => ({ cwd: os.tmpdir() }) } } });
  it('a phone with no session folder to consult still gets the assistant host\'s answer only (the instruction-file read needs one; see phone-abilities.test.ts)', async () => {
    const host = { sessionContextText: vi.fn(() => ({ error: 'not-live' })) };
    expect(await call('native:session-context-text', { sessionId: 's', kind: 'project' }, phoneCtx({ agy: NO_AGY, nativeHost: host }))).toEqual({ error: 'not-live' });
    expect(await call('native:session-context-text', { sessionId: 's', kind: 'user' }, phoneCtx({ agy: NO_AGY, nativeHost: host }))).toEqual({ error: 'not-live' });
    expect(await call('native:session-context-text', { sessionId: 's', kind: 'project' }, phoneCtx(null))).toEqual({ error: 'not-live' });
  });
  it('the computer asks the host first and falls back to the file read only when the host says not-live', async () => {
    const live = { sessionContextText: vi.fn(() => ({ path: '/p', text: 'a', full: 'a', truncated: false })) };
    expect(await call('native:session-context-text', { sessionId: 's', kind: 'project' }, desktop(live))).toMatchObject({ text: 'a' });
    const notLive = { sessionContextText: vi.fn(() => ({ error: 'not-live' })) };
    const out: any = await call('native:session-context-text', { sessionId: 's', kind: 'project' }, desktop(notLive));
    expect(notLive.sessionContextText).toHaveBeenCalled();
    expect(out.text ?? out.error).toBeDefined(); // the plain read of the temp folder's (absent) instruction file
  });
});

describe('native:submit-admin-password', () => {
  it('refuses a missing, empty or non-string password without reaching the host, and passes a real one straight through', async () => {
    const host = { submitAdminPassword: vi.fn(() => true) };
    for (const bad of [undefined, '', 12, null]) expect(await call('native:submit-admin-password', { requestId: 'r', password: bad }, phoneCtx({ agy: NO_AGY, nativeHost: host }))).toBe(false);
    expect(host.submitAdminPassword).not.toHaveBeenCalled();
    expect(await call('native:submit-admin-password', { requestId: 'r', password: 'pw' }, phoneCtx({ agy: NO_AGY, nativeHost: host }))).toBe(true);
    expect(host.submitAdminPassword).toHaveBeenCalledWith('r', 'pw');
  });
  it('never prints the password, even when the host throws', async () => {
    const host = { submitAdminPassword: vi.fn(() => { throw new Error('askpass closed'); }) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await serveRemoteChannel(findChannel('native:submit-admin-password')!, { requestId: 'r', password: 'hunter2-secret' }, phoneCtx({ agy: NO_AGY, nativeHost: host }));
    expect(JSON.stringify([...warn.mock.calls, ...log.mock.calls])).not.toContain('hunter2-secret');
  });
});

describe('an Antigravity chat on the native channels', () => {
  // WHY these pin routing: native:send / native:interrupt / permission:respond are shared with the native host, and an Antigravity
  // chat must reach AgyManager and never the native host (which would say not-live, or interrupt nothing).
  const nativeHost = () => new Proxy({}, { get: (_t, name) => { throw new Error(`the native host must not be touched: ${String(name)}`); } });
  const agy = (over: Record<string, unknown> = {}) => ({ has: (id: string) => id === 'agy-1', send: vi.fn(), stop: vi.fn(), respondPermission: vi.fn(() => true), ...over });

  it('native:send goes to AgyManager: delivered is sent, not-sent is failed, and a send that may have landed rejects', async () => {
    const noteSend = vi.fn();
    const a = agy({ send: vi.fn().mockResolvedValueOnce({ status: 'delivered', steered: false }).mockResolvedValueOnce({ status: 'not-sent', reason: 'x' }).mockResolvedValueOnce({ status: 'uncertain', reason: 'died' }) });
    const ctx = desktopCtx({ agy: a, nativeHost: nativeHost(), records: { noteSend } });
    expect(await call('native:send', { sessionId: 'agy-1', text: 'hi', sendId: 's1' }, ctx)).toEqual({ status: 'sent' });
    expect(noteSend).toHaveBeenCalledWith('agy-1', 's1');
    expect(await call('native:send', { sessionId: 'agy-1', text: 'hi', sendId: 's2' }, ctx)).toEqual({ status: 'failed', reason: 'not-live' });
    await expect(callAsync('native:send', { sessionId: 'agy-1', text: 'hi', sendId: 's3' }, ctx)).rejects.toThrow('died');
    expect(noteSend).toHaveBeenCalledTimes(1); // only the delivered one is noted
    expect(a.send).toHaveBeenCalledWith('agy-1', 'hi', []);
  });

  it('native:interrupt is session/cancel for an Antigravity chat', async () => {
    const a = agy();
    await call('native:interrupt', { sessionId: 'agy-1' }, desktopCtx({ agy: a, nativeHost: nativeHost() }));
    expect(a.stop).toHaveBeenCalledWith('agy-1');
  });

  it('permission:respond tries the native broker first, then AgyManager, and never the hook relay for an Antigravity card', async () => {
    const respond = vi.fn(() => true);
    bindPermissionHooks({ respond } as any);
    const a = agy();
    expect(await call('permission:respond', { requestId: 'agy-1', decision: { d: 1 } }, desktopCtx({ agy: a, nativeHost: { respondPermission: () => false } }))).toBe(true);
    expect(a.respondPermission).toHaveBeenCalledWith('agy-1', { d: 1 });
    expect(respond).not.toHaveBeenCalled();
  });
});

describe('permission:respond', () => {
  it('the native broker answers first; otherwise the hook relay does; with neither the answer is false', async () => {
    const respond = vi.fn(() => true);
    bindPermissionHooks({ respond } as any);
    expect(await call('permission:respond', { requestId: 'native-1', decision: { d: 1 } }, phoneCtx({ agy: NO_AGY, nativeHost: { respondPermission: () => true } }))).toBe(true);
    expect(respond).not.toHaveBeenCalled();
    expect(await call('permission:respond', { requestId: 'hook-1', decision: { d: 2 } }, desktopCtx({ agy: NO_AGY, nativeHost: { respondPermission: () => false } }))).toBe(true);
    expect(respond).toHaveBeenCalledWith('hook-1', { d: 2 });
    bindPermissionHooks(undefined);
    expect(await call('permission:respond', { requestId: 'hook-2', decision: {} }, phoneCtx(null))).toBe(false);
  });
  it('permissions:remove revokes through the host (live memory), never the disk-only store', async () => {
    const rt: any = { agy: NO_AGY, nativeHost: { revokeRule: vi.fn(async () => true), revokeProject: vi.fn(async () => true) }, permissionStore: { list: vi.fn(async () => []), remove: vi.fn() } };
    await call('permissions:remove', { slug: 'p', rule: { tool: 'Bash', action: 'allow' } }, phoneCtx(rt));
    await call('permissions:remove-project', { slug: 'p' }, desktopCtx(rt));
    expect(rt.nativeHost.revokeRule).toHaveBeenCalledTimes(1);
    expect(rt.nativeHost.revokeProject).toHaveBeenCalledWith('p');
    expect(rt.permissionStore.remove).not.toHaveBeenCalled();
    expect(await call('permissions:list', undefined, phoneCtx(null))).toEqual([]);
  });
});

describe('specialists with no runtime answer what a phone always got', () => {
  it('empty roster, empty tiers, and the plain "isn\'t connected" sentence for a write', async () => {
    expect(await call('specialists:list', {}, phoneCtx(null))).toEqual({ definitions: [], skipped: [], folders: { personal: '', claudeUser: '' } });
    expect(await call('specialists:delegated-get', undefined, phoneCtx(null))).toEqual({ budget: null, frontier: null });
    const refusal = { ok: false, error: 'The assistant runtime isn’t connected.' };
    expect(await call('specialists:steer', { sessionId: 's', childId: 'c', text: 't' }, phoneCtx(null))).toEqual(refusal);
    expect(await call('specialists:interrupt', { sessionId: 's', childId: 'c' }, phoneCtx(null))).toEqual(refusal);
    expect(await call('specialists:delegated-set', { tier: 'budget', binding: null }, phoneCtx(null))).toEqual(refusal);
  });
});

describe('model preference files', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'r35-model-')); vi.spyOn(os, 'homedir').mockReturnValue(home); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
  it('defaults to sonnet, round-trips a choice, and reads the last model only from inside the projects folder', async () => {
    expect(await call('model:get-preference', undefined, phoneCtx(null))).toBe('sonnet');
    expect(await call('model:set-preference', { model: 'opus' }, desktopCtx(null))).toBe(true);
    expect(await call('model:get-preference', undefined, phoneCtx(null))).toBe('opus');
    const projects = path.join(home, '.claude', 'projects', 'p');
    fs.mkdirSync(projects, { recursive: true });
    const transcript = path.join(projects, 't.jsonl');
    fs.writeFileSync(transcript, [JSON.stringify({ type: 'assistant', message: { model: 'claude-x' } }), 'not json'].join('\n'));
    expect(await call('model:read-last', { transcriptPath: transcript }, phoneCtx(null))).toBe('claude-x');
    expect(await call('model:read-last', transcript, phoneCtx(null))).toBe('claude-x'); // the bare-string form is still accepted
    const outside = path.join(home, 'secret.jsonl');
    fs.writeFileSync(outside, JSON.stringify({ type: 'assistant', message: { model: 'leak' } }));
    expect(await call('model:read-last', { transcriptPath: outside }, phoneCtx(null))).toBeNull();
    expect(await call('model:read-last', { transcriptPath: 7 }, phoneCtx(null))).toBeNull();
  });
});

// The screen writes preferences without waiting: quick writes must land in order, and a read mid-write sees a whole file.
describe('model preference writes are atomic and in order', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'r36-model-')); vi.spyOn(os, 'homedir').mockReturnValue(home); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
  it('two quick sets leave the LATER choice on disk even when the first write is the slow one', async () => {
    const real = fs.promises.writeFile.bind(fs.promises);
    let n = 0;
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (...args: Parameters<typeof real>) => {
      if (n++ === 0) await new Promise((r) => setTimeout(r, 40)); // the first write takes longer than the second
      return real(...args);
    }) as any);
    const first = call('model:set-preference', { model: 'opus' }, desktopCtx(null));
    const second = call('model:set-preference', { model: 'haiku' }, desktopCtx(null));
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(await call('model:get-preference', undefined, phoneCtx(null))).toBe('haiku');
  });
  it('a read in the middle of a write sees the old whole file, never half of the new one, and no temp file is left', async () => {
    expect(await call('model:set-preference', { model: 'opus' }, desktopCtx(null))).toBe(true);
    const real = fs.promises.writeFile.bind(fs.promises);
    let midRead: unknown;
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (file: any, data: any, ...rest: any[]) => {
      await (real as any)(file, String(data).slice(0, 4), ...rest); // the file as a reader could catch it mid-write
      midRead = await call('model:get-preference', undefined, phoneCtx(null));
      return (real as any)(file, data, ...rest);
    }) as any);
    expect(await call('model:set-preference', { model: 'sonnet-5' }, desktopCtx(null))).toBe(true);
    expect(midRead).toBe('opus');
    expect(await call('model:get-preference', undefined, phoneCtx(null))).toBe('sonnet-5');
    expect(fs.readdirSync(path.join(home, '.claude')).filter((f) => f.includes('.tmp.'))).toEqual([]);
  });
});

// One shared helper (main/atomic-write.ts): a private copy would drift.
describe('the model preference uses the one shared atomic write', () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', rel), 'utf8');
  it('model.ts and sync-state.ts import it, and neither renames a temp file itself', () => {
    for (const file of ['ipc/model.ts', 'sync-state.ts']) {
      expect(src(file), `${file} must use the shared helper`).toMatch(/from '\.\.?\/atomic-write'/);
      expect(src(file), `${file} carries its own temp-file-and-rename`).not.toContain('fs.promises.rename(');
    }
  });
});

describe('handoff attempts are owned by the connection that began them', () => {
  it('a window owns its attempt as window:<id>, a phone as remote:<client id>', async () => {
    const route: any = vi.fn(async () => ({ id: 'a', status: 'waiting' }));
    bindHandoffRoute(route);
    await call('handoff:begin', { conversationId: 'c', provider: 'native' }, desktopCtx(null, { windowId: 4 }));
    await call('handoff:force', { id: 'a', consent: true, expectedHolderId: 'h' }, phoneCtx(null));
    expect(route).toHaveBeenNthCalledWith(1, 'window:4', 'begin', { conversationId: 'c', provider: 'native' });
    expect(route).toHaveBeenNthCalledWith(2, 'remote:phone-a', 'force', { id: 'a', consent: true, expectedHolderId: 'h' });
  });
  it('a failure rejects for the computer and answers {ok:false,error} (the old wording) for a phone', async () => {
    bindHandoffRoute((async () => { throw new Error('Invalid handoff attempt id.'); }) as any);
    await expect(call('handoff:status', { id: 'x' }, desktopCtx(null, { windowId: 1 }))).rejects.toThrow('Invalid handoff attempt id.');
    expect(await serveRemoteChannel(findChannel('handoff:status')!, { id: 'x' }, phoneCtx(null))).toEqual({ reply: true, payload: { ok: false, error: 'Invalid handoff attempt id.' } });
    bindHandoffRoute(undefined);
    expect(await serveRemoteChannel(findChannel('handoff:status')!, { id: 'x' }, phoneCtx(null))).toEqual({ reply: true, payload: { ok: false, error: 'Handoff attempts are unavailable.' } });
  });
});

describe('native:invoke-skill for a built-in skill that is not there yet', () => {
  const run = async (skill: string, answer: object) => {
    const ensureBundledPluginsInstalled = vi.fn(async () => {});
    bindSkillsDeps({ skillProvider: { ensureBundledPluginsInstalled }, sessionManager: {} } as any);
    await call('native:invoke-skill', { sessionId: 's', skill }, desktopCtx({ nativeHost: { invokeSkill: async () => answer } }));
    return ensureBundledPluginsInstalled;
  };
  it('starts the download, so Try again can work', async () => {
    expect(await run('page-builder', { ok: false, reason: 'not-a-skill' })).toHaveBeenCalledTimes(1);
  });
  it('downloads nothing for anyone else’s skill or a Claude Code command file', async () => {
    expect(await run('review', { ok: false, reason: 'not-a-skill' })).not.toHaveBeenCalled();
    expect(await run('other:page-builder', { ok: false, reason: 'not-a-skill' })).not.toHaveBeenCalled();
    expect(await run('page-builder', { ok: false, reason: 'not-a-skill', detail: 'claude-code-only' })).not.toHaveBeenCalled();
  });
});
