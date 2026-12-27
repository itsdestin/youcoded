// Starting a new chat on another device, through the REAL services: two devices (in-memory relay, virtual clock). Device A is the one asked: its app is the real
// `makeMoveHost` over a recording stand-in for the session manager. Device B asks, then watches what A started.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { NewChats } from '../../src/main/mesh/new-chat';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMeshHost(null); bindMoveHost(null); bindMeshWatcher(null); setActiveMeshUi(null); await W?.stopAll(); });

const CONVERSATION = '7a1d0c52-1b2e-4c3d-9e8f-0a1b2c3d4e5f';
const CHAT = `claude-code:${CONVERSATION}`;
const REQUEST = 'request0000000001';
const wish = (more: Partial<MeshNewChatWish> = {}): MeshNewChatWish => ({ kind: 'claude-code', project: null, model: 'sonnet', provider: null, preset: null, effort: 'high', fast: false, mode: 'plan', ...more });

/** The app on A: every start is recorded; the new session reports its conversation id at once (unless `silent`). */
function appOnA(folder: string, o: { silent?: boolean; signIn?: string; modelsFor?: MoveHostDeps['modelsFor'] } = {}) {
  const records = new SessionRecords();
  const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined, toMesh: (sid, seq, push) => notifyPublish(sid, seq, push) });
  const started: Array<{ opts: Record<string, unknown>; own: NewChatOwn }> = []; const ended: string[] = [];
  let toldEnded = (): void => undefined; const firstEnd = new Promise<void>((r) => { toldEnded = r; });
  const live = new Set<string>();
  const resumed: Array<{ opts: Record<string, unknown>; own?: NewChatOwn }> = [];
  let cwdNow: string | null = folder;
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
    createSession: async (opts, own) => { resumed.push({ opts, own }); live.add('app-1'); records.open('app-1'); return { id: 'app-1' }; },
    sessionFacts: async () => ({ cwd: cwdNow, model: 'haiku', effort: 'high', fast: true }),
    modeOf: () => 'plan',
    holdWaiting: async () => undefined,
    providerOf: () => 'claude',
    keepModes: async () => undefined,
    ownerOf: () => null,
    destroySession: async (id) => { ended.push(id); live.delete(id); toldEnded(); return true; },
    newChatWaitMs: 300,
    busy: () => ({ reply: false, waiting: false }),
  };
  if (o.modelsFor) Object.assign(deps, { modelsFor: o.modelsFor });
  const asAntigravity = (open: Set<string>): void => {
    Object.assign(deps, {
      providerOf: () => 'antigravity', antigravityRefusal: async () => null, modelsFor: async () => ({ provider: 'antigravity', claudeAliases: [], native: [], providerLabels: {}, binding: null }),
      sessionFacts: async () => ({ cwd: folder, model: null, effort: null, fast: null }), modeOf: () => null,
      destroySession: async (id: string) => { ended.push(id); open.delete(id); return true; },
      createSession: async (opts: Record<string, unknown>, own?: NewChatOwn) => { resumed.push({ opts, own }); open.add(CONVERSATION); return { id: CONVERSATION }; },
    });
    bindMoveHost(makeMoveHost(deps as MoveHostDeps));
  };
  bindMoveHost(makeMoveHost(deps as MoveHostDeps));
  return { asAntigravity, publish, started, ended, firstEnd, resumed, open: (cwd: string | null = folder) => { cwdNow = cwd; live.add('app-1'); records.open('app-1'); }, end: (id: string) => { live.delete(id); } };
}

const manyModels = () => Array.from({ length: 600 }, (_, i) => ({ providerId: `provider-${i % 4}`, modelId: `vendor-${i % 4}/a-rather-long-model-name-${i}-instruct`, label: `Vendor ${i % 4}: A Rather Long Model Name ${i} (Instruct)` }));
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

  it('offers that device\'s whole model list: 600 models over 4 providers, none cut', async () => {
    const native = manyModels();
    const { B, a } = await setup({ modelsFor: async () => ({ provider: 'claude', claudeAliases: ['sonnet'], native, providerLabels: {}, binding: null }) });
    const r = await settled(B.svc.newChats!.offer(a));
    const catalog = (r as { offer: { nativeModels: { catalog: Array<{ providerId: string }> } } }).offer.nativeModels.catalog;
    expect(catalog).toHaveLength(600);
    expect(new Set(catalog.map((c) => c.providerId)).size).toBe(4);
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

  const hostOf = async (svc: { chats(): Promise<Array<{ chatId: string; hostDevice: string; over?: true }>> }) => (await svc.chats()).find((x) => x.chatId === CHAT);
  const noFileOn = (dir: string) => !fs.existsSync(path.join(dir, '-synthetic-project', `${CONVERSATION}.jsonl`)) && !(fs.readdirSync(dir, { recursive: true }) as string[]).some((f) => f.endsWith(`${CONVERSATION}.jsonl`));
  const newStart = (folder: string) => [{ opts: expect.objectContaining({ cwd: folder, provider: 'claude', model: 'haiku', meshStart: true }), own: { mode: 'plan', effort: 'high', fast: true, conversationId: CONVERSATION } }];

  it('a chat with nothing said that was renamed can still be opened again: there is no file and nothing to put back', async () => {
    const { A, B, app, a, folder } = await setup();
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: folder })))).toMatchObject({ ok: true });
    await W.until(async () => (await hostOf(B.svc))?.hostDevice === a, 'B knows the chat', 30_000);
    await A.svc.renameChat(CHAT, 'Shopping');
    await W.elapse(5_000, 500);
    app.end('app-1');
    await expect(A.svc.restoreBeforeStart(CHAT)).resolves.toBeUndefined();
  }, 120_000);

  it('a chat with nothing said moves like any other: started new there under the same id, with the same folder, model and modes', async () => {
    const { A, B, app, a, folder } = await setup();
    const b = B.svc.status().deviceId;
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: folder })))).toMatchObject({ ok: true });
    await W.until(async () => (await hostOf(B.svc))?.hostDevice === a, 'B knows the chat', 30_000);
    expect(await settled(A.svc.moveChatTo(b, CHAT, false))).toEqual({ ok: true });
    expect(app.ended).toEqual(['app-1']);
    expect(app.resumed).toEqual(newStart(folder));
    expect(app.resumed[0].opts.resumeSessionId).toBeUndefined();
    await W.until(async () => (await hostOf(A.svc))?.hostDevice === b, 'A sees it on B', 30_000);
    await W.elapse(30_000, 1_000);
    expect((await hostOf(A.svc))?.over).toBeUndefined();
    expect(noFileOn(B.claudeDir)).toBe(true);
  }, 120_000);

  // WHY: nothing is written yet, so the folder travels with the move; this device's path for No folder means nothing over there
  it('a chat with nothing said in No folder starts in the other device\'s own No folder', async () => {
    const { A, B, app, a } = await setup();
    const b = B.svc.status().deviceId;
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: true });
    await W.until(async () => (await hostOf(B.svc))?.hostDevice === a, 'B knows the chat', 30_000);
    app.open(path.join(A.dir, 'No folder'));
    expect(await settled(A.svc.moveChatTo(b, CHAT, false))).toEqual({ ok: true });
    expect(app.resumed[0].opts.cwd).toBe(NO_FOLDER_CWD);
  }, 120_000);

  it('Runs on with "No folder" asks that device to start in its own No folder', async () => {
    const { B, app, a } = await setup();
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: true });
    expect(app.started[0].opts).toMatchObject({ name: 'No folder', cwd: NO_FOLDER_CWD });
  }, 120_000);

  it.each([1, 2, 3, 4])('moved %i time(s) with nothing said, it takes messages where it runs, and the first words are one copy on both', async (moves) => {
    const { A, B, app, a, folder } = await setup();
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: folder })))).toMatchObject({ ok: true });
    await W.until(async () => (await hostOf(B.svc))?.hostDevice === a, 'B knows the chat', 30_000);
    let on = A, other = B;
    for (let n = 1; n <= moves; n++) {
      expect(await settled(on.svc.moveChatTo(other.svc.status().deviceId, CHAT, false)), `move ${n}`).toEqual({ ok: true });
      await W.elapse(60_000, 1_000);
      [on, other] = [other, on];
      expect(on.svc.sendHeld(CHAT), `move ${n}: held where it runs`).toBeNull();
      expect(app.ended.length).toBe(n);
    }
    const dir = path.join(on.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${CONVERSATION}.jsonl`), Buffer.concat([cc.user('first words', { sessionId: CONVERSATION }), cc.block('w1', 'end_turn', 'text', { sessionId: CONVERSATION })]));
    await on.svc.chatFeedPoke();
    const host = on.svc.status().deviceId;
    for (const d of [on, other]) await W.until(async () => { const row = await hostOf(d.svc) as { hostDevice: string; lines: number; versions: unknown[] } | undefined; return !!row && row.lines === 2 && row.hostDevice === host && row.versions.length === 1; }, `${d.name} has the one copy`, 60_000);
    expect(on.svc.sendHeld(CHAT)).toBeNull();
  }, 180_000);

  it('the watching device can bring such a chat to itself, and it is started there', async () => {
    const { B, app, a, folder } = await setup();
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: folder })))).toMatchObject({ ok: true });
    await W.until(async () => (await hostOf(B.svc))?.hostDevice === a, 'B knows the chat', 30_000);
    vi.spyOn(B.svc, 'devicesOnline').mockResolvedValue([a, B.svc.status().deviceId]);
    vi.spyOn(B.svc, 'projectShared').mockReturnValue(true);
    expect(await settled(new MeshDevicesUi(B.svc).continueHere({ chatId: CHAT }))).toEqual({ ok: true, sessionId: CONVERSATION, started: true });
    expect(app.resumed).toEqual(newStart(folder));
  }, 120_000);

  it('a chat opened on a device and never typed in (never yet known to the others) moves too, also from "No folder"', async () => {
    const { A, B, app } = await setup();
    const b = B.svc.status().deviceId;
    app.open(null);
    // the confirmation popup's question comes first, and must not answer "no such chat"
    expect(await settled(A.svc.moveChatTo(b, CHAT, true))).toEqual({ ok: true });
    expect(await settled(A.svc.moveChatTo(b, CHAT, false))).toEqual({ ok: true });
    expect(app.resumed).toEqual(newStart(NO_FOLDER_CWD));
  }, 120_000);

  it('is listed on the other device only while it runs: once it ends with nothing said, there is no row', async () => {
    const { B, app, a } = await setup();
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toMatchObject({ ok: true });
    vi.spyOn(B.svc, 'devicesOnline').mockResolvedValue([a]);
    const listed = async () => mergeMeshRows([], await new MeshDevicesUi(B.svc).chatFacts()).map((r) => r.sessionId);
    await W.until(async () => (await listed()).includes(CONVERSATION), 'B lists the running chat', 30_000);
    await app.end('app-1');
    await W.until(async () => !(await listed()).includes(CONVERSATION), 'B stops listing it', 60_000);
  }, 120_000);

  it('a chat that started but could not be taken is ended again, and the asking device is told it did not start', async () => {
    const { A, B, app, a } = await setup();
    vi.spyOn(A.svc.chatOwner as never as { claimNewChat(chat: string): Promise<string | null> }, 'claimNewChat').mockRejectedValue(new Error('disk'));
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toEqual({ ok: false, reason: 'cannot-start' });
    expect(app.ended).toEqual(['app-1']);
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish()))).toEqual({ ok: false, reason: 'cannot-start' });
    expect(app.started).toHaveLength(1);
  }, 120_000);

  it('a tab that cannot be shown at once is shown by itself once it can be', async () => {
    const { B, app, a } = await setup();
    let can = false; const shown: string[] = [];
    bindMeshWatcher({
      // (one process here stands in for both devices: once A has started, its app is unbound so B does not take A's session for one of its own)
      show: async () => { bindMoveHost(null); if (!can) return { ok: false as const, reason: 'host-offline' }; shown.push('tab'); return { ok: true as const, sessionId: 'watched-1' }; },
    } as never);
    vi.spyOn(B.svc, 'devicesOnline').mockResolvedValue([a]);
    const ui = new MeshDevicesUi(B.svc); setActiveMeshUi(ui);
    const r = await settled(ui.startChatOn(a, REQUEST, wish(), 1));
    expect(r).toEqual({ ok: true, chatId: CHAT });
    can = true;
    await W.until(() => shown.length === 1, 'the tab appears with no one asking', 120_000);
    expect(app.started).toHaveLength(1);
  }, 180_000);

  it('a folder that device never offered is refused without being looked at', async () => {
    const { B, app, a } = await setup();
    const seen = vi.spyOn(fs, 'existsSync'); const stat = vi.spyOn(fs.promises, 'stat');
    const odd = '//someone.invalid/share/x';
    expect(await settled(B.svc.newChats!.start(a, REQUEST, wish({ project: odd })))).toMatchObject({ ok: false, reason: 'project-missing' });
    expect([...seen.mock.calls, ...stat.mock.calls].filter((c) => String(c[0]).includes('someone.invalid'))).toEqual([]);
    expect(app.started).toHaveLength(0);
  }, 120_000);

  it('an Antigravity chat never typed in moves too: started new there under the same id', async () => {
    const { A, B, app } = await setup();
    const b = B.svc.status().deviceId; const chat = `antigravity:${CONVERSATION}`;
    const live = new Set([CONVERSATION]);
    bindMeshHost({ sessionIdForChat: (c) => (c === chat && live.has(CONVERSATION) ? CONVERSATION : null), chatIdForSession: (s) => (live.has(s) ? chat : null), open: async () => ({ ok: false }) as never, call: async () => ({}) });
    app.asAntigravity(live);
    expect(await settled(A.svc.moveChatTo(b, chat, false))).toEqual({ ok: true });
    expect(app.resumed).toHaveLength(1);
    expect(app.resumed[0].opts).toMatchObject({ provider: 'antigravity', meshStart: true });
    expect(app.resumed[0].opts.resumeSessionId).toBeUndefined();
    expect(app.resumed[0].own).toMatchObject({ conversationId: CONVERSATION });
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
    const answer = B.svc.newChats!.start(a, REQUEST, wish());
    // WHY waited for first: the app gives up after a REAL wait, and moving the world's clock meanwhile let the asking device give up before it ("no-answer")
    await app.firstEnd;
    expect(await settled(answer)).toMatchObject({ ok: false, reason: 'cannot-start' });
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

it('an operation a newer build added is answered "update needed", never taken for a start', async () => {
  const sent: unknown[] = []; const startAndClaim = vi.fn();
  const engine = new NewChats({ link: { sendLive: (m: { body: unknown }) => { sent.push(m.body); } }, isMember: () => true, port: { startAndClaim } } as unknown as ConstructorParameters<typeof NewChats>[0]);
  await engine.onFrame({ header: { from: Buffer.alloc(16, 1), kind: 0 }, body: { id: 'request0000000001', op: 'a-later-operation', num: '', wish: '' } } as unknown as Parameters<NewChats['onFrame']>[0]);
  await vi.waitFor(() => expect(sent).toEqual([{ id: 'request0000000001', ok: false, reason: 'update-needed' }]));
  expect(startAndClaim).not.toHaveBeenCalled();
});
