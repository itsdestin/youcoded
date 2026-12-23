// Antigravity chats sync between a person's devices like the assistant's own (decided 2026-12-22), but do not move yet: they can be
// listed, watched and typed into from another device, and no screen or call carries one on there.
// (The start of such a chat asking the Mesh the same questions is tested on the real wiring in ../agy-ipc-wiring.test.ts.)
import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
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
import { MESH_CHAT_KINDS, canMove, travellingKind, writtenByYouCoded } from '../../src/shared/mesh-chat-kind';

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
    ['an extra key', { ...agy, mode: 'plan', cwd: '/etc' }],
    ['a mode that is not a word', { ...agy, mode: { value: 'auto' } }],
    ['a mode with spaces or control bytes', { ...agy, mode: 'auto\u001b[Z' }],
    ['a path as the level', { ...agy, effort: '../../x' }],
    ['a very long level', { ...agy, effort: 'x'.repeat(41) }],
    ['an empty level', { ...agy, effort: '' }],
    ['a list', [agy]],
  ])('refuses %s', (_name, binding) => {
    expect(change(binding)).toEqual({ ok: false, refusal: 'bad-request' });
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
    expect(MESH_CHAT_KINDS.map((k) => [k, canMove(k), writtenByYouCoded(k)])).toEqual([['claude-code', true, false], ['native', true, true], ['antigravity', false, true]]);
  });
});
