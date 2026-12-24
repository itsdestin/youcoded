// Starting a new chat on another device, through the REAL services: two devices (in-memory relay, virtual clock). Device A is the one asked: its app is the real
// `makeMoveHost` over a recording stand-in for the session manager. Device B asks, then watches what A started.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { createPublish } from '../../src/main/publish';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { bindMeshHost, notifyPublish } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { makeMoveHost, type MoveHostDeps, type NewChatOwn } from '../../src/main/mesh-move-host';
import { newChatWish } from '../../src/main/mesh/watch/policy';
import { NO_FOLDER_CWD } from '../../src/shared/no-folder';
import type { MeshNewChatWish } from '../../src/shared/mesh-devices-types';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); });

const CONVERSATION = '7a1d0c52-1b2e-4c3d-9e8f-0a1b2c3d4e5f';
const CHAT = `claude-code:${CONVERSATION}`;
const REQUEST = 'request0000000001';
const wish = (more: Partial<MeshNewChatWish> = {}): MeshNewChatWish => ({ kind: 'claude-code', project: null, model: 'sonnet', provider: null, preset: null, effort: 'high', fast: false, mode: 'plan', ...more });

/** The app on A: every start is recorded; the new session reports its conversation id at once (unless `silent`). */
function appOnA(folder: string, o: { silent?: boolean; signIn?: string } = {}) {
  const records = new SessionRecords();
  const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined, toMesh: (sid, seq, push) => notifyPublish(sid, seq, push) });
  const started: Array<{ opts: Record<string, unknown>; own: NewChatOwn }> = []; const ended: string[] = [];
  const live = new Set<string>();
  bindMeshHost({
    sessionIdForChat: (c) => (c === CHAT && live.has('app-1') ? 'app-1' : null),
    chatIdForSession: (s) => (s === 'app-1' && live.has(s) && !o.silent ? CHAT : null),
    open: (sid) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
    call: async () => ({ status: 'accepted' }),
  });
  const deps: Partial<MoveHostDeps> = {
    claudeSignIn: async () => o.signIn ?? 'signed-in',
    modelsFor: async (rt) => ({ provider: rt === 'claude-code' ? 'claude' : rt, claudeAliases: rt === 'claude-code' ? ['sonnet', 'haiku'] : [], native: [], providerLabels: {}, binding: null }),
    projects: () => [{ path: folder, nickname: 'Notes' }, { path: path.join(folder, 'gone'), nickname: 'Gone' }],
    deviceModes: async () => ({ effort: 'medium', fast: true }),
    createNewSession: async (opts, own) => { started.push({ opts, own }); live.add('app-1'); records.open('app-1'); return { id: 'app-1' }; },
    isLive: (id) => live.has(id),
    destroySession: async (id) => { ended.push(id); live.delete(id); return true; },
    newChatWaitMs: 300,
    busy: () => ({ reply: false, waiting: false }),
  };
  bindMoveHost(makeMoveHost(deps as MoveHostDeps));
  return { publish, started, ended };
}

async function setup(o: Parameters<typeof appOnA>[1] = {}) {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const folder = path.join(A.dir, 'notes'); fs.mkdirSync(folder);
  const app = appOnA(folder, o);
  return { A, B, app, folder, a: A.svc.status().deviceId };
}
/** Run `p` while the world's clock moves (the engine waits on timers). */
async function settled<T>(p: Promise<T>): Promise<T> {
  let done = false; const q = p.finally(() => { done = true; });
  for (let i = 0; i < 400 && !done; i++) await W.elapse(1_000, 250);
  return q;
}

describe('starting a new chat on another device', () => {
  it('tells the asking device that device\'s own folders, models and what is signed in', async () => {
    const { B, a, folder } = await setup();
    const r = await settled(B.svc.newChats!.offer(a));
    expect(r).toMatchObject({ ok: true, offer: { projects: [{ path: folder, name: 'Notes' }], claudeModels: ['sonnet', 'haiku'], defaults: { effort: 'medium', fast: true } } });
    expect((r as { offer: { kinds: unknown[] } }).offer.kinds[0]).toEqual({ kind: 'claude-code', refusal: null });
  }, 120_000);

  it('starts it there with the choices made, takes it as that device\'s chat, and it can be watched before the first message', async () => {
    const { A, B, app, a, folder } = await setup();
    const r = await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: folder })));
    expect(r).toMatchObject({ ok: true, chatId: CHAT });
    expect(app.started).toEqual([{ opts: { name: 'Notes', cwd: folder, skipPermissions: false, provider: 'claude', model: 'sonnet' }, own: { mode: 'plan', effort: 'high', fast: false } }]);
    const version = (r as { version: string }).version;
    const proxy = B.svc.watchChat(a, version);
    const got: Array<{ type: string }> = []; proxy.subscribe({ onPush: (x) => got.push(x) });
    await W.until(() => proxy.state === 'live', 'B watches the new chat', 10_000);
    // nothing said yet: no row for it anywhere
    expect((await B.svc.chats()).find((x) => x.chatId === CHAT)?.empty ?? true).toBe(true);
    // the first message: the file appears, is copied into the SAME version, and the chat is listed as A's
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${CONVERSATION}.jsonl`), Buffer.concat([cc.user('first words', { sessionId: CONVERSATION }), cc.block('w1', 'end_turn', 'text', { sessionId: CONVERSATION })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => { const row = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!row && !row.empty && row.lines > 0 && row.hostDevice === a && row.versions.length === 1 && row.versions[0].version === version; }, 'B lists it as A\'s, one copy', 30_000);
    app.publish('app-1', 'transcript:event', { type: 'assistant-text', seq: 1, text: 'hello' });
    await W.until(() => got.some((g) => g.type === 'transcript:event'), 'the reply streams to B', 10_000);
  }, 120_000);

  it('cannot be moved or continued elsewhere before anything is said: refused by name, and it keeps running where it is', async () => {
    const { A, B, app, a } = await setup();
    const b = B.svc.status().deviceId;
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: true });
    await W.until(async () => (await B.svc.chats()).some((x) => x.chatId === CHAT && x.hostDevice === a), 'B knows the chat', 30_000);
    expect(await settled(B.svc.moveChatTo(b, CHAT, true))).toEqual({ ok: false, reason: 'nothing-said' });
    expect(await settled(B.svc.moveChatTo(b, CHAT, false))).toEqual({ ok: false, reason: 'nothing-said' });
    expect(await settled(new MeshDevicesUi(B.svc).continueHere({ chatId: CHAT }))).toEqual({ ok: false, failure: { reason: 'nothing-said' } });
    expect(await settled(A.svc.moveChatTo(b, CHAT, false))).toEqual({ ok: false, reason: 'nothing-said' });
    expect(app.ended).toEqual([]);
  }, 120_000);

  it('asking again with the same request never starts a second chat, also after that device restarted', async () => {
    const { B, app, a } = await setup();
    const first = await settled(B.svc.newChats!.start(a, REQUEST, wish()));
    const again = await settled(B.svc.newChats!.start(a, REQUEST, wish()));
    expect(again).toEqual(first);
    expect(app.started).toHaveLength(1);
    expect(app.started[0].opts).toMatchObject({ cwd: NO_FOLDER_CWD, name: 'No folder' });
    await W.stop('A'); await W.boot('A');
    await W.quiet(); await W.elapse(30_000, 1_000);
    expect(W.devs.A.svc.newChats).toBeTruthy();
    const after = await settled(B.svc.newChats!.start(a, REQUEST, wish()));
    expect(after).toEqual(first);
    expect(app.started).toHaveLength(1);
  }, 120_000);

  it('refuses by name, and starts nothing, for a folder it did not offer, a model it lacks, or no sign-in', async () => {
    const { B, app, a, folder } = await setup();
    const n = B.svc.newChats!;
    expect(await settled(n.start(a, 'request0000000002', wish({ project: '/etc' })))).toMatchObject({ ok: false, reason: 'project-missing' });
    expect(await settled(n.start(a, 'request0000000003', wish({ project: path.join(folder, 'gone') })))).toMatchObject({ ok: false, reason: 'project-missing' });
    expect(await settled(n.start(a, 'request0000000004', wish({ model: 'opus' })))).toMatchObject({ ok: false, reason: 'model-missing' });
    expect(app.started).toHaveLength(0);
  }, 120_000);

  it('says signed out when that device is signed out', async () => {
    const { B, app, a } = await setup({ signIn: 'signed-out' });
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: false, reason: 'signed-out' });
    expect(app.started).toHaveLength(0);
  }, 120_000);

  it('ends a start that never reports its conversation, and says it could not start', async () => {
    const { B, app, a } = await setup({ silent: true });
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: false, reason: 'cannot-start' });
    expect(app.ended).toEqual(['app-1']);
  }, 120_000);

  it('answers, and does not wait for ever, when that device is off', async () => {
    const { B, app, a } = await setup();
    await W.stop('A');
    const r = await settled(B.svc.newChats!.start(a, REQUEST, wish()));
    expect(r.ok).toBe(false);
    expect(['no-answer', 'device-offline']).toContain((r as { reason: string }).reason);
    expect(app.started).toHaveLength(0);
  }, 120_000);

  it('accepts only named choices: nothing extra, no path tricks, no command-line flags', () => {
    expect(newChatWish(wish())).toEqual(wish());
    expect(newChatWish(wish({ mode: 'bypass' }))).not.toBeNull();
    for (const bad of [{ ...wish(), resumeSessionId: 'x' }, { ...wish(), initialInput: 'rm' }, { ...wish(), cwd: '/' }, wish({ model: '--settings' }), wish({ mode: 'full-auto' }), wish({ kind: 'shell' as never }),
      wish({ effort: 'extreme' as never }), wish({ kind: 'native', mode: null }), wish({ project: '' })]) expect(newChatWish(bad)).toBeNull();
  });
});
