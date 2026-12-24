// Antigravity chats sync and move between a person's devices like the assistant's own. What differs: agy must be installed, signed
// in and its notice accepted on the device that takes one, it cannot run without the project, and only our saved copy travels.
// (The start of such a chat asking the Mesh the same questions is tested on the real wiring in ../agy-ipc-wiring.test.ts.)
import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { AgyStore } from '../../src/main/agy/store';
import { serviceWorld } from './service-world';
import { makeMeshHostApp, type MeshHostAppDeps } from '../../src/main/mesh-host-app';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import { sharesWithDevices, resolveResumeMode } from '../../src/main/carried-start';
import { splitChatId, findChatFile, defaultProjectFolder } from '../../src/main/mesh/transcript-place';
import { analyseLine, replyEndStep } from '../../src/main/mesh/store/classify';
import { chatsOverUploadCap } from '../../src/main/mesh/switchover/lane';
import { checkPeerCall } from '../../src/main/mesh/watch/policy';
import { chatIdOf } from '../../src/renderer/components/mesh/session-chat';
import { nativeStoreSlug } from '../../src/main/slug-encoding';
import type { PastSession } from '../../src/shared/types';
import type { MeshChatFact } from '../../src/shared/mesh-devices-types';
import { MESH_CHAT_KINDS, phoneCannotRun, travellingKind, writtenByYouCoded } from '../../src/shared/mesh-chat-kind';

const host = () => makeMeshHostApp({
  runtime: () => null, isLive: () => true,
  providerOf: (id: string) => (id === 'tab-agy' ? 'antigravity' : id === 'tab-shell' ? 'shell' : 'claude'),
  claudeIdOf: (id: string) => `conv-${id}`,
  claudePairs: () => [['tab-agy', 'conv-tab-agy'], ['tab-cc', 'conv-tab-cc']],
  broadcast: () => {},
} as unknown as MeshHostAppDeps);

const fact = (over: Partial<MeshChatFact>): MeshChatFact => ({
  chatId: 'antigravity:a1', sessionId: 'a1', title: 'Synced', cwd: '/home/u/proj', lastUsedMs: 1, model: null, runtime: 'antigravity',
  device: 'aa', deviceName: 'Laptop', isThisDevice: false, deviceOnline: true, contents: 'here', bytesHere: 1, bytesTotal: 2, heldOn: null, ...over,
});

describe('Antigravity chats and the Mesh', () => {
  it('have a Mesh id of their own kind, and only the Antigravity session answers to it', () => {
    const app = host();
    expect(app.chatIdForSession('tab-agy')).toBe('antigravity:tab-agy');
    expect(app.sessionIdForChat('antigravity:tab-agy')).toBe('tab-agy');
    // never taken for a Claude Code or assistant chat
    expect(app.sessionIdForChat('claude-code:conv-tab-agy')).toBeNull();
    expect(app.sessionIdForChat('native:tab-agy')).toBeNull();
    expect(app.sessionIdForChat('antigravity:tab-cc')).toBeNull();
    expect(app.chatIdForSession('tab-cc')).toBe('claude-code:conv-tab-cc');
    expect(app.chatIdForSession('tab-shell')).toBeNull();
    expect(chatIdOf({ provider: 'antigravity', resumeSessionId: 'a1' })).toBe('antigravity:a1');
  });

  it('are listed on another device as Antigravity chats', () => {
    const [row] = mergeMeshRows([], [fact({})]);
    expect(row).toMatchObject({ sessionId: 'a1', provider: 'antigravity', projectSlug: nativeStoreSlug('/home/u/proj') });
  });

  it('gain the facts on their own row', () => {
    const row = { sessionId: 'a1', name: 'An Antigravity chat', projectSlug: 'p', projectPath: '/p', lastModified: 5, size: 9, provider: 'antigravity' } as PastSession;
    expect(mergeMeshRows([row], [fact({ isThisDevice: true })])[0].mesh).toMatchObject({ chatId: 'antigravity:a1' });
  });

  it('read their lines by the assistant’s rules, from their own folder', async () => {
    expect(splitChatId('antigravity:a1')).toEqual({ runtime: 'antigravity', id: 'a1' });
    expect(splitChatId('antigravity:../a1')).toBeNull();
    expect(defaultProjectFolder('antigravity', '/home/u/proj')).toBe(nativeStoreSlug('/home/u/proj'));
    const found = await findChatFile({ readdir: async () => ['slug'], exists: async () => true } as never, [{ runtime: 'native', dir: '/n' }, { runtime: 'antigravity', dir: '/a' }], 'antigravity:a1');
    expect(found).toBe(path.join('/a', 'slug', 'a1.jsonl'));
    const info = analyseLine('antigravity', Buffer.from(`${JSON.stringify({ type: 'turn-complete', data: {} })}\n`));
    expect(info.conversation).toBe(true);
    expect(replyEndStep('antigravity', null, info, 3).confirmed).toEqual([3]);
    // a change line is not part of the conversation
    expect(analyseLine('antigravity', Buffer.from('{"type":"agy-set","set":{"title":"x"}}\n')).conversation).toBe(false);
  });

  it('come back without the app’s remembered permission mode (agy keeps its own in the chat’s file)', async () => {
    expect([sharesWithDevices('antigravity'), sharesWithDevices('shell'), sharesWithDevices('native'), sharesWithDevices(undefined)]).toEqual([true, false, true, true]);
    const read = vi.fn(async () => null);
    const opts = { provider: 'antigravity', resumeSessionId: 'a1', cwd: '/p' };
    expect(await resolveResumeMode(opts, { takeover: read, recorded: read, transcript: read }, {} as never)).toBe(opts);
    expect(read).not.toHaveBeenCalled();
  });

  it('are never named as missing from GitHub: GitHub never gets them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mesh-'));
    try {
      for (const kind of ['native', 'antigravity']) { fs.mkdirSync(path.join(dir, kind, 'p'), { recursive: true }); fs.writeFileSync(path.join(dir, kind, 'p', 'big.jsonl'), 'x'.repeat(100)); }
      expect(await chatsOverUploadCap([{ runtime: 'native', dir: path.join(dir, 'native') }, { runtime: 'antigravity', dir: path.join(dir, 'antigravity') }], 10)).toEqual(['native:big']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('what another device may send for an Antigravity chat', () => {
  const change = (binding: unknown, extra: object = {}) => checkPeerCall('native:switch-model', { binding, ...extra });
  const agy = { providerId: 'antigravity', modelId: '' };

  it('a model, a thinking level, or a mode: one at a time, rebuilt', () => {
    expect(change({ providerId: 'antigravity', modelId: 'gemini-pro' }, { summarize: false })).toEqual({ ok: true, payload: { binding: { providerId: 'antigravity', modelId: 'gemini-pro' }, summarize: false } });
    expect(change({ ...agy, effort: 'high' })).toEqual({ ok: true, payload: { binding: { ...agy, effort: 'high' } } });
    expect(change({ ...agy, mode: 'accept-edits' })).toEqual({ ok: true, payload: { binding: { ...agy, mode: 'accept-edits' } } });
  });

  it.each([
    ['neither', agy],
    ['both at once', { ...agy, effort: 'high', mode: 'plan' }],
    ['a model and a mode', { providerId: 'antigravity', modelId: 'gemini-pro', mode: 'auto' }],
    ['another provider with an empty model', { providerId: 'openai', modelId: '', mode: 'auto' }],
    ['a mode that is not a word', { ...agy, mode: { value: 'auto' } }],
    ['a mode with spaces or control bytes', { ...agy, mode: 'auto\u001b[Z' }],
    ['a path as the level', { ...agy, effort: '../../x' }],
    ['a very long level', { ...agy, effort: 'x'.repeat(41) }],
    ['an empty level', { ...agy, effort: '' }],
    ['a list', [agy]],
  ])('refuses %s', (_name, binding) => {
    expect(change(binding)).toEqual({ ok: false, refusal: 'bad-request' });
  });

  it('a field this build does not know is refused as a newer build\'s, never dropped from the command', () => {
    expect(change({ ...agy, mode: 'plan', cwd: '/etc' })).toEqual({ ok: false, refusal: 'update-needed' });
  });

  it('answers its asks: the ids are one unguessable word; the old colon form stays refused', () => {
    const id = 'agy-9b2f4c1e-7a3d-4e58-9c10-2f6b8d0a1e44';
    expect(checkPeerCall('permission:respond', { requestId: id, decision: { decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'] } }).ok).toBe(true);
    expect(checkPeerCall('prompt:answer', { request: { kind: 'question', requestId: id, reply: { kind: 'answers', answers: { 'Which?': 'A' } } } }).ok).toBe(true);
    expect(checkPeerCall('permission:respond', { requestId: 'agy:chat-under-test-0123456789:1', decision: { decision: { behavior: 'allow' } } }).ok).toBe(false);
  });
});

describe('the kind of a chat', () => {
  it('is named for each provider that travels, and a shell or an unknown provider does not travel', () => {
    expect(['claude', undefined, 'native', 'antigravity', 'shell', 'something-new'].map((p) => travellingKind(p))).toEqual(['claude-code', 'claude-code', 'native', 'antigravity', null, null]);
    expect(MESH_CHAT_KINDS.map((k) => [k, writtenByYouCoded(k)])).toEqual([['claude-code', false], ['native', true], ['antigravity', true]]);
  });
});

describe('whether a device can take an Antigravity chat', () => {
  it('is never a phone, which can still take the other kinds', () => {
    expect(['android', 'ios', 'phone', 'linux', 'win32', 'darwin'].map((p) => phoneCannotRun(p, 'antigravity'))).toEqual([true, true, true, false, false, false]);
    expect([phoneCannotRun('android', 'native'), phoneCannotRun('android', 'claude-code')]).toEqual([false, false]);
  });

  const host = (over: Partial<MoveHostDeps> = {}) => makeMoveHost({ modelsFor: async () => ({ provider: 'antigravity', native: [], claude: [] }), claudeSignIn: async () => 'signed-out', talkOnlyDir: async () => os.tmpdir(), ...over } as unknown as MoveHostDeps);
  const chat = { chat: 'antigravity:a1', cwd: os.tmpdir(), runtime: 'antigravity' as const, model: 'gemini-pro', provider: null };

  it.each(['agy-missing', 'agy-signed-out', 'agy-notice'] as const)('answers %s before anything else, and every takeover asks the same', async (why) => {
    const h = host({ antigravityRefusal: async () => why });
    expect(await h.canStart({ ...chat, cwd: path.join(os.tmpdir(), 'not-there-agy') })).toBe(why);
    expect(await h.signInRefusal!('antigravity')).toBe(why);
  });

  it('asks nothing of Claude’s sign-in, needs the project folder, and never talks without the files', async () => {
    const h = host({ antigravityRefusal: async () => null });
    expect(await h.canStart(chat)).toBeNull();
    expect(await h.canStart({ ...chat, cwd: path.join(os.tmpdir(), 'not-there-agy') })).toBe('project-missing');
    expect(await h.canStart({ ...chat, talkOnly: true })).toBe('cannot-start');
  });
});

describe('moving an Antigravity chat', () => {
  let W: ReturnType<typeof serviceWorld>;
  afterEach(async () => { bindMoveHost(null); bindMeshHost(null); await W?.stopAll(); });

  it('there and back: each device reopens the whole chat in its own folder, and never an agy conversation that missed turns', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    for (const [d, other] of [[A, B], [B, A]]) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [other.svc.status().deviceId];
    const cwd = os.tmpdir(); const chat = 'antigravity:a1';
    const [onA, onB] = [new AgyStore(A.home), new AgyStore(B.home)];
    let n = 0;
    const say = async (store: AgyStore, text: string) => {
      await store.append(cwd, { type: 'user-message', sessionId: 'a1', uuid: `u${++n}`, timestamp: n, data: { text } } as never);
      await store.append(cwd, { type: 'turn-complete', sessionId: 'a1', uuid: `t${n}`, timestamp: n, data: {} } as never);
    };
    const texts = async (store: AgyStore) => (await store.readEvents(cwd, 'a1')).flatMap((e) => (e.type === 'user-message' ? [(e.data as { text: string }).text] : []));
    let runs = 'A';
    const started: Array<{ runtime: string; cwd: string | null; sessionId: string }> = [];
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, instanceOf: () => null, closeChat: async () => undefined } as never);
    bindMoveHost({
      hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
      endSession: async () => ({ windowId: 7 }), canStart: async () => null,
      startSession: async (a) => { started.push(a); runs = runs === 'A' ? 'B' : 'A'; return true; },
    } as MoveHostApp);
    await onA.create({ v: 1, provider: 'antigravity', sessionId: 'a1', acpSessionId: 'agy-on-A', cwd, createdAt: 1 });
    await say(onA, 'tides');
    const move = async (from: typeof A, to: typeof A, lines: number) => {
      await from.svc.chatFeedPoke();
      await W.until(async () => (await to.svc.chats()).find((x) => x.chatId === chat)?.lines === lines, `${to.name} holds the chat`, 60_000);
      await W.inSync(60_000);
      let done = false; const going = from.svc.moveChatTo(to.svc.status().deviceId, chat).finally(() => { done = true; });
      await W.until(() => done, `the move to ${to.name} finishes`, 120_000, 250);
      expect(await going).toMatchObject({ ok: true });
      await W.until(() => runs === to.name, `it starts on ${to.name}`, 60_000);
    };

    await move(A, B, 3);
    expect(started.at(-1)).toMatchObject({ runtime: 'antigravity', cwd, sessionId: 'a1' });
    expect(await texts(onB)).toEqual(['tides']);
    expect((await onB.readHeader(cwd, 'a1'))!.acpSessionId).toBeNull();   // A's agy conversation means nothing here
    await onB.updateHeader(cwd, 'a1', { acpSessionId: 'agy-on-B' });
    await say(onB, 'moons');

    await move(B, A, 5);
    await W.until(async () => (await texts(onA)).length === 2, 'A has the newer turn', 60_000);
    expect((await onA.readHeader(cwd, 'a1'))!.acpSessionId).toBeNull();   // agy on A never saw 'moons'
  }, 180_000);
});
