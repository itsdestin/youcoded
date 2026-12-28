// A chat moved between two computers, over every combination of the things that can be wrong at once: the model, the project, the kind of chat, whether anything was said.
// REAL services and the real app side (makeMoveHost) over a recording stand-in for the session manager; the questions are answered as the move popups ask them
// (components/mesh/MoveChat.tsx, TalkOnlyOffer.tsx). At the end the chat runs with exactly what was picked, and no question was asked twice.
import { ChatMover } from '../../src/main/mesh/move-chat';
import { createSessionOpens, fileOpenStore } from '../../src/main/session-opens';
import { ControlLog } from '../../src/main/mesh/control/control-log';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { HOME_PROJECT_ID } from '../../src/shared/no-folder';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { createResumeAdmission } from '../../src/main/conversations/resume-admission';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { SessionRecords } from '../../src/main/session-record';
import { claudeAliasForModelId, resumeModelArg } from '../../src/shared/model-ids';
import { ccProjectSlug, nativeStoreSlug } from '../../src/main/slug-encoding';
import type { MeshContinueRequest, MeshContinueResult, MeshMoveResult, MeshMoveFacts } from '../../src/shared/mesh-devices-types';
import { deviceNow, onDevice, tagDevices } from './random-moves-sim';
import { serviceWorld, type SDev } from './service-world';
import { disk, resetDisk } from './support/slow-disk';

vi.mock('../../src/main/mesh/side-files/transfer', async (orig) => (await import('./support/slow-disk')).slowTransfer(await orig()));

type Kind = 'claude-code' | 'native' | 'antigravity';
/** `own`: a name outside the built-in ones that Claude Code on B is set up to take. */
type Model = 'here' | 'missing' | 'own';
type Project = 'here' | 'missing, without' | 'missing, sync first' | 'unsynced, without' | 'unsynced, sync first';
type Action = 'move to' | 'continue here' | 'resume';
interface Case { action: Action; kind: Kind; model: Model; project: Project; said: boolean }

const CASES: Case[] = [];
for (const action of ['move to', 'continue here', 'resume'] as const) for (const kind of ['claude-code', 'native', 'antigravity'] as const) for (const model of ['here', 'missing', 'own'] as const) {
  for (const project of ['here', 'missing, without', 'missing, sync first', 'unsynced, without', 'unsynced, sync first'] as const) for (const said of [true, false]) {
    if (model === 'own' && kind !== 'claude-code') continue;
    // Antigravity starts on its own saved model, and cannot run without the project's files
    if (kind === 'antigravity' && (model === 'missing' || project === 'missing, without')) continue;
    // a built-in chat's record has a first line from the start; an empty chat on a computer that is off is not listed
    if (action === 'resume' && !said) continue;
    CASES.push({ action, kind, model, project, said });
  }
}

/** What the OTHER computer's list offers: what the chat runs on, or only something else. */
const MODELS = { 'claude-code': { has: 'claude-sonnet-9', lacks: 'glm-9', pick: 'haiku', own: 'my-model' }, native: { has: 'm-1', lacks: 'm-0', pick: 'm-2' }, antigravity: { has: null, lacks: null, pick: null } } as const;

const modelOf = (c: Case): string | null => (c.model === 'own' ? MODELS['claude-code'].own : c.model === 'here' ? MODELS[c.kind].has : MODELS[c.kind].lacks);

interface Start { chat: string; opts: Record<string, unknown>; own?: Record<string, unknown> }
interface App { live: Map<string, string>; starts: Start[]; records: SessionRecords; host: MoveHostApp; /** ipc-handlers' createSession for a resume: the real start gate */ resume(id: string, chat: string, opts: Start['opts']): Promise<unknown> }
disk.timer = (fn, ms) => W.clock.setTimeout(fn, ms);
const apps: Record<string, App> = {};
let signIns = 0;
const dev: Record<string, SDev> = {};
let W: ReturnType<typeof serviceWorld>;
/** Recorded folder (A's) -> B's own place for it, and whether the two are kept in step. */
const places = new Map<string, { b: string; synced: boolean }>();
const facts: Record<string, { cwd: string; model: string | null }> = {};
const unsaved = { on: false };
const offered: Record<string, Array<{ path: string; nickname: string }>> = {};

function appOn(d: string): App {
  const live = new Map<string, string>(); const starts: Start[] = [];
  const talk = path.join(dev[d].dir, 'talk-only');
  const records = new SessionRecords(); // the computer's own, so "is a reply running" is answered by the real rule
  // a launch is recorded only when the gate lets one happen, so `starts` counts programs
  const gate = createResumeAdmission<{ id: string }>({ acquire: async () => null, release: async () => undefined, getLive: (id) => ([...live.values()].includes(id) ? { id } : undefined) });
  const starting = new Set<string>();
  const resume = async (id: string, chat: string, opts: Start['opts']): Promise<unknown> => {
    starting.add(id);
    try { return await gate.open(id, async () => { starts.push({ chat, opts }); live.set(chat, id); return { id }; }, false); } finally { starting.delete(id); }
  };
  const chatOf = (s: string): string | null => [...live].find(([, id]) => id === s)?.[0] ?? null;
  const deps: Partial<MoveHostDeps> = {
    claudeSignIn: async () => { signIns++; return 'signed-in'; }, antigravityRefusal: async () => null,
    modelsFor: async (rt) => ({
      provider: rt === 'claude-code' ? 'claude' : rt, claudeAliases: rt === 'claude-code' ? ['sonnet', 'haiku'] : [], providerLabels: {}, binding: null,
      ...(rt === 'claude-code' ? { claudeOwn: { any: false, names: [MODELS['claude-code'].own], allowed: null } } : {}),
      native: rt === 'native' ? [{ providerId: 'p', modelId: 'm-1', label: 'One' }, { providerId: 'q', modelId: 'm-2', label: 'Two' }] : [],
    }),
    // (a folder this computer has is in its saved list, unless a test says it never was)
    projects: () => [...(offered[d] ?? []), ...(d === 'B' ? [...places.values()].filter((p) => !unsaved.on && fs.existsSync(p.b)).map((p) => ({ path: p.b, nickname: 'P' })) : [])], deviceModes: async () => ({ effort: 'medium', fast: false }),
    get ownFolders() { return [dev[d].svc.o.homeFolder ?? '']; },
    createNewSession: async (opts) => {
      const id = randomUUID(); const kind = opts.provider === 'claude' ? 'claude-code' : opts.provider;
      const chat = `${kind}:${id}`; facts[chat] = { cwd: opts.cwd, model: null }; starts.push({ chat, opts: opts as never }); live.set(chat, id); return { id };
    },
    isLive: () => true,
    createSession: async (opts, own) => {
      const id = opts.resumeSessionId ?? (own as { conversationId: string }).conversationId;
      const chat = [...Object.keys(facts)].find((c) => c.endsWith(id))!;
      if (opts.resumeSessionId) await resume(id, chat, opts as never);
      else { starts.push({ chat, opts: opts as never, ...(own ? { own: own as never } : {}) }); live.set(chat, id); }
      return { id };
    },
    startingFor: (id) => starting.has(id),
    sessionFacts: async (s) => { const f = facts[chatOf(s)!]; return { cwd: f.cwd, model: f.model, effort: 'high', fast: false }; },
    modeOf: () => 'normal', holdWaiting: async () => undefined, keepModes: async () => undefined, ownerOf: () => null,
    providerOf: (s) => (chatOf(s)?.startsWith('native:') ? 'p' : null),
    destroySession: async (s) => { const c = chatOf(s); if (c) live.delete(c); return true; },
    busy: (s) => records.busy(s),
    talkOnlyDir: async () => { fs.mkdirSync(talk, { recursive: true }); return talk; },
  };
  return { live, starts, records, resume, host: makeMoveHost(deps as MoveHostDeps) };
}

/** A fresh pair of computers for each case (the store kit removes its folders after every test). */
async function world(names: string[] = ['A', 'B']): Promise<void> {
  tagDevices(); places.clear();
  W = serviceWorld(names);
  for (const d of names) dev[d] = await onDevice(d, () => W.boot(d, { chatInUse: (c) => apps[d]?.live.has(c) ?? false }));
  for (const d of names) apps[d] = appOn(d);
  const here = (): App | undefined => apps[deviceNow()];
  bindMeshHost({
    sessionIdForChat: (c: string) => here()?.live.get(c) ?? null, chatIdForSession: (s: string) => [...(here()?.live ?? [])].find(([, id]) => id === s)?.[0] ?? null, instanceOf: () => null,
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  bindMoveHost(new Proxy({}, { get: (_t, k: keyof MoveHostApp) => (...a: unknown[]) => (apps[deviceNow()].host[k] as (...x: unknown[]) => unknown)(...a) }) as MoveHostApp);
  await onDevice('A', () => dev.A.svc.createSet()); for (const d of names.slice(1)) await W.pair('A', d);
  await W.until(() => names.every((d) => dev[d].svc.status().rosterCount >= names.length + 1), 'all know all', 90_000);
  const ids = names.map((d) => dev[d].svc.status().deviceId);
  for (const d of names) {
    vi.spyOn(dev[d].svc, 'devicesOnline').mockImplementation(async () => (dev[d].carrier.online ? ids.filter((_, i) => dev[names[i]].carrier.online) : [dev[d].svc.status().deviceId]));
    vi.spyOn(dev[d].svc, 'projectShared').mockImplementation((f) => [...places].some(([a, p]) => (f === a || f === p.b) && p.synced));
    vi.spyOn(dev[d].svc, 'projectNeedsSync').mockImplementation(async (row) => !!row.project && !places.get(row.project)?.synced);
  }
  vi.spyOn(dev.B.svc.projectOwner, 'localProjectFolder').mockImplementation(async <T extends string | null>(r: T) => (r && places.has(r) ? places.get(r)!.b : r) as T | string);
}
afterEach(async () => { vi.restoreAllMocks(); bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); });

/** Run `p` on device `d` while the world's clock moves. */
async function on<T>(d: string, p: () => Promise<T>): Promise<T> {
  let done = false; const q = onDevice(d, p).finally(() => { done = true; });
  for (let i = 0; i < 600 && !done; i++) await W.elapse(1_000, 250);
  expect(done, 'the call answered').toBe(true);
  return q;
}

/** A chat running on A, in its own project folder. */
async function chatOnA(c: Case, homes?: { a: string; b: string }): Promise<{ chat: string; id: string; folderA: string; folderB: string }> {
  const id = randomUUID(); const chat = `${c.kind}:${id}`; const model = modelOf(c);
  const folderA = homes?.a ?? path.join(dev.A.dir, 'p', id); const folderB = homes?.b ?? path.join(dev.B.dir, 'p', id); fs.mkdirSync(folderA, { recursive: true });
  if (c.project === 'here' || c.project.startsWith('unsynced')) fs.mkdirSync(folderB, { recursive: true });
  if (homes) fs.mkdirSync(folderB, { recursive: true });
  else places.set(folderA, { b: folderB, synced: c.project === 'here' });
  facts[chat] = { cwd: folderA, model };
  const root = c.kind === 'claude-code' ? dev.A.claudeDir : c.kind === 'native' ? dev.A.nativeDir : (dev.A as unknown as { agyDir: string }).agyDir;
  const dir = path.join(root, (c.kind === 'claude-code' ? ccProjectSlug : nativeStoreSlug)(folderA)); const file = path.join(dir, `${id}.jsonl`);
  const at = { sessionId: id, cwd: folderA };
  const header = nl({ v: 1, sessionId: id, cwd: folderA, createdAt: 1, harnessId: 'assistant', ...(c.kind === 'native' ? { binding: { providerId: 'p', modelId: model } } : {}) });
  const turn = c.kind === 'claude-code'
    ? [cc.user('words', at), nl({ type: 'assistant', uuid: randomUUID(), ...at, message: { id: `m-${id}`, model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }), cc.turnDuration()]
    : [nl({ type: 'user-message', sessionId: id, uuid: randomUUID(), timestamp: 1, data: { text: 'words' } }), nl({ type: 'turn-complete', sessionId: id, uuid: randomUUID(), timestamp: 2, data: { model: model ?? 'agy' } })];
  // a built-in chat's record has its first line from the start; the other two have nothing until the first message
  const lines = [...(c.kind === 'native' || (c.kind === 'antigravity' && c.said) ? [header] : []), ...(c.said ? turn : [])];
  if (lines.length) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, Buffer.concat(lines)); }
  apps.A.live.set(chat, id);
  await on('A', async () => { await (dev.A.svc.chatOwner as unknown as { claimNewChat(chat: string): Promise<unknown> }).claimNewChat(chat); await dev.A.svc.chatFeedPoke(); });
  const a = dev.A.svc.status().deviceId;
  await W.until(async () => (await dev.B.svc.chats()).some((r) => r.chatId === chat && r.hostDevice === a && (!c.said || r.versions.some((v) => v.lines === lines.length))), 'B lists the chat as A\'s', 60_000);
  return { chat, id, folderA, folderB };
}

type Outcome = { asked: string[]; failed?: string };
const pickFor = (kind: Kind): { binding?: { providerId: string; modelId: string }; model?: string } => (kind === 'native' ? { binding: { providerId: 'q', modelId: 'm-2' } } : { model: MODELS[kind].pick! });
const sync = (folderA: string): void => { const p = places.get(folderA)!; fs.mkdirSync(p.b, { recursive: true }); p.synced = true; };
const needsProject = (f: MeshMoveFacts | null): boolean => !!f && (f.targetRefuses === 'project-missing' || (!f.targetRefuses && f.projectNotShared));

/** "Move to <B>", pressed on A. */
async function moveAway(c: Case, chat: string, folderA: string): Promise<Outcome> {
  const ui = new MeshDevicesUi(dev.A.svc); const to = dev.B.svc.status().deviceId; const asked: string[] = [];
  const look = async (more: object = {}): Promise<MeshMoveFacts> => { const r = await on('A', () => ui.moveFacts({ chatId: chat, to, ...more })); if (!r.ok) throw new Error(r.failure.reason); return r.facts; };
  let f = await look(); let pick: ReturnType<typeof pickFor> = {}; let without = false; let chosen = false;
  if (f.targetRefuses === 'model-missing') {
    asked.push('model'); pick = pickFor(c.kind); chosen = true;
    f = await look(pick.binding ? { binding: pick.binding } : { model: pick.model });
  }
  const refusal = chosen && f.targetRefuses === 'model-missing' ? null : f.targetRefuses;
  if (refusal === 'project-missing' || ((!refusal) && f.projectNotShared)) {
    asked.push('project');
    if (c.project.endsWith('without')) without = true; else sync(folderA);
  } else if (refusal) return { asked, failed: refusal };
  const r = await on('A', () => ui.moveChat({ chatId: chat, to, ...pick, ...(without ? { talk: true } : {}) }));
  return r.ok ? { asked } : { asked, failed: r.failure.reason };
}

/** "Move to <this computer>" / "Continue here", pressed on B; `resume` = from the Resume list with A off. */
async function bringHere(c: Case, chat: string, folderA: string): Promise<Outcome> {
  const ui = new MeshDevicesUi(dev.B.svc); const me = dev.B.svc.status().deviceId; const asked: string[] = [];
  let pick: ReturnType<typeof pickFor> = {};
  let offered = false; let refused: string | null = null;
  if (c.action === 'continue here') {
    const r = await on('B', () => ui.moveFacts({ chatId: chat, to: me }));
    const f = r.ok ? r.facts : null;
    if (f?.targetRefuses === 'model-missing') { asked.push('model'); pick = pickFor(c.kind); }
    else if (f && needsProject(f)) offered = true;
    else if (f?.targetRefuses) refused = f.targetRefuses;
  }
  if (refused) return { asked, failed: refused };
  // (continueHereAsking: a `model-missing` answer for a chat that is not a Claude Code one opens the chooser and asks again)
  const call = async (req: MeshContinueRequest): Promise<MeshContinueResult> => {
    let r = await on('B', () => ui.continueHere(req));
    if (!r.ok && r.failure.reason === 'model-missing' && (r.failure.detail === 'claude-code' || !req.chatId?.startsWith('claude-code:'))) {
      asked.push('model'); pick = pickFor(c.kind); r = await on('B', () => ui.continueHere({ ...req, ...pick }));
    }
    return r;
  };
  const project = async (): Promise<MeshContinueResult> => {
    asked.push('project');
    // a pick is saved only once the chat runs; the next step carries it again (model-ask.ts holds it)
    if (asked.includes('model')) expect(await dev.B.svc.pickedModel(chat), 'nothing saved while a question is still open').toBeNull();
    if (c.project.endsWith('without')) { return call({ chatId: chat, ...pick, talkOnly: true }); }
    sync(folderA); return call({ chatId: chat, ...pick });
  };
  let r = offered ? await project() : await call({ chatId: chat, ...pick });
  if (!r.ok && r.failure.reason === 'project-missing') r = await project();
  if (!r.ok) return { asked, failed: r.failure.reason };
  // the window resumes the chat itself (components/mesh/MoveChat.tsx resumeHere, then ipc-handlers' start gate)
  if (!r.started) {
    const t = r.resume; if (!t) return { asked, failed: 'no resume target' };
    const here = fs.existsSync(t.projectPath);
    const plan = await on('B', () => ui.startPlanFor(c.kind, r.ok ? r.sessionId : '', here));
    if (plan && 'refuse' in plan) return { asked, failed: 'the start was refused' };
    const talk = !!plan && plan.talkOnly;
    let model = t.provider === 'claude' ? resumeModelArg(t.model) : undefined;
    // the Resume list's own form (ResumeBrowser handleMeshContinue): its box shows the chat's built-in name, or the device's default for any other
    const recorded = claudeAliasForModelId(modelOf(c) ?? '');
    if (c.action === 'resume' && t.provider === 'claude' && recorded) model = recorded;
    await on('B', () => apps.B.resume(r.sessionId, chat, { cwd: talk ? path.join(dev.B.dir, 'talk-only') : t.projectPath, resumeSessionId: r.sessionId, ...(model ? { model } : {}), ...(t.binding ? { binding: t.binding } : {}), ...(talk ? { talkOnly: {} } : {}) }));
  }
  return { asked };
}

describe('a chat moved between two computers, with more than one thing to sort out', () => {
  it('nothing said, and the folder is here but was never saved: it is treated as not here', async () => {
    unsaved.on = true;
    try {
      const c: Case = { action: 'move to', kind: 'claude-code', model: 'here', project: 'unsynced, without', said: false };
      await world();
      const { chat, folderA } = await chatOnA(c);
      expect(await moveAway(c, chat, folderA)).toMatchObject({ asked: ['project'] });
      expect(apps.B.starts.map((s) => [!!s.opts.talkOnly, s.opts.cwd === places.get(folderA)!.b])).toEqual([[true, false]]);
    } finally { unsaved.on = false; }
  });
  it.each(CASES)('$action · $kind · model $model · project $project · said $said', async (c) => {
    await world();
    const { chat, id, folderA, folderB } = await chatOnA(c);
    if (c.action === 'resume') { apps.A.live.delete(chat); dev.A.carrier.setOnline(false); await W.elapse(60_000, 1_000); }
    const out = c.action === 'move to' ? await moveAway(c, chat, folderA) : await bringHere(c, chat, folderA);
    expect(out.failed, `asked: ${out.asked.join(', ')}`).toBeUndefined();
    expect(new Set(out.asked).size, `asked twice: ${out.asked.join(', ')}`).toBe(out.asked.length);
    expect(out.asked.includes('model'), 'asked for a model exactly when it is missing').toBe(c.model === 'missing');
    expect(out.asked.includes('project'), 'asked about the project exactly when it is not in step').toBe(c.project !== 'here');
    expect(apps.B.starts, 'started once on B').toHaveLength(1);
    const { opts, own } = apps.B.starts[0];
    const talk = c.project === 'missing, without';
    expect(opts.cwd).toBe(talk ? path.join(dev.B.dir, 'talk-only') : folderB);
    expect(!!opts.talkOnly, 'runs without the files exactly when that was picked and they are not there').toBe(talk);
    if (c.kind === 'claude-code') expect(opts.model).toBe({ here: 'sonnet', missing: 'haiku', own: 'my-model' }[c.model]);
    if (c.kind === 'native') expect(opts.binding).toEqual(c.model === 'here' ? { providerId: 'p', modelId: 'm-1' } : { providerId: 'q', modelId: 'm-2' });
    if (c.said || c.kind === 'native') expect(opts.resumeSessionId).toBe(id);
    else expect(own?.conversationId).toBe(id);
    expect(apps.A.live.has(chat), 'no program left on A').toBe(false);
    // WHY after a wait: the chat is put in place after the start, and a computer that cannot do that holds its own session shut
    await W.elapse(60_000, 1_000);
    expect(dev.B.svc.sendHeld(chat), 'it takes a message where it runs').toBeNull();
  }, 120_000);
});

/** The chat on A, then carried on at both computers while they could not reach each other: A's words are the other version on B. */
async function twoVersions(c: Case): Promise<{ chat: string; version: string; folderA: string; folderB: string }> {
  const { chat, id, folderA, folderB } = await chatOnA({ ...c, project: 'here' });
  dev.A.carrier.setOnline(false); apps.A.live.delete(chat); await W.elapse(60_000, 1_000);
  await on('B', () => dev.B.svc.takeOver(chat, { reason: 'host-offline', knowing: true }));
  const fileOn = (d: string): string => {
    const root = c.kind === 'claude-code' ? dev[d].claudeDir : c.kind === 'native' ? dev[d].nativeDir : dev[d].agyDir;
    return path.join(root, (fs.readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[]).find((f) => f.endsWith(`${id}.jsonl`))!);
  };
  await W.until(() => { try { return !!fileOn('B'); } catch { return false; } }, 'B has the file', 30_000);
  for (const d of ['A', 'B']) {
    const more = c.kind === 'claude-code' ? [cc.user(`more on ${d}`, { sessionId: id }), nl({ type: 'assistant', uuid: randomUUID(), sessionId: id, message: { id: `x-${d}`, model: modelOf(c), stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }), cc.turnDuration()]
      : [nl({ type: 'user-message', sessionId: id, uuid: randomUUID(), timestamp: 3, data: { text: `more on ${d}` } }), nl({ type: 'turn-complete', sessionId: id, uuid: randomUUID(), timestamp: 4, data: {} })];
    fs.appendFileSync(fileOn(d), Buffer.concat(more));
    await on(d, () => dev[d].svc.chatFeedPoke());
  }
  dev.A.carrier.setOnline(true);
  let version = '';
  await W.until(async () => {
    const row = (await dev.B.svc.chats()).find((r) => r.chatId === chat);
    const other = row?.versions.find((v) => v.version !== row.mainVersion && v.lines > 0 && v.behindBy === 0);
    version = other?.version ?? ''; return !!other;
  }, 'B holds the other version', 90_000);
  places.set(folderA, { b: folderB, synced: c.project === 'here' });
  return { chat, version, folderA, folderB };
}

describe('resuming the other version of a chat', () => {
  const cases: Case[] = [];
  for (const kind of ['claude-code', 'native'] as const) for (const model of (kind === 'claude-code' ? ['here', 'missing', 'own'] as const : ['here', 'missing'] as const)) for (const project of ['here', 'missing, sync first', 'unsynced, without'] as const) cases.push({ action: 'resume', kind, model, project, said: true });
  it.each(cases)('$kind · model $model · project $project', async (c) => {
    await world();
    const { chat, version, folderA, folderB } = await twoVersions(c);
    if (c.project === 'missing, sync first') fs.rmSync(folderB, { recursive: true });
    const ui = new MeshDevicesUi(dev.B.svc); const asked: string[] = []; let pick: ReturnType<typeof pickFor> = {};
    // (model-ask.ts resumeVersionAsking: a `model-missing` answer opens the chooser and asks again)
    const press = async (): Promise<MeshContinueResult> => {
      let r = await on('B', () => ui.resumeSecondVersion(chat, version, pick));
      if (!r.ok && r.failure.reason === 'model-missing') { asked.push('model'); pick = pickFor(c.kind); r = await on('B', () => ui.resumeSecondVersion(chat, version, pick)); }
      return r;
    };
    let r = await press();
    if (c.project === 'missing, sync first') {
      expect(r).toEqual({ ok: false, failure: { reason: 'project-missing' } });
      asked.push('project'); sync(folderA); r = await press();
    }
    if (!r.ok) throw new Error(r.failure.reason);
    expect(asked, 'asked once for each thing that was missing, the model first').toEqual([...(c.model === 'missing' ? ['model'] : []), ...(c.project === 'missing, sync first' ? ['project'] : [])]);
    expect(r.resume!.projectPath).toBe(folderB);
    // the pick belongs to the chat that was made, also when a first press with it failed: the chat it came from keeps its own model
    expect(await dev.B.svc.pickedModel(chat)).toBeNull();
    expect(await dev.B.svc.pickedModel(`${c.kind}:${r.sessionId}`)).toBe(pick.binding?.modelId ?? pick.model ?? (c.model === 'own' ? 'my-model' : MODELS[c.kind].has));
    // what the window starts it on (SecondVersion.tsx resumeAndOpen): the chat's model, or the one picked
    if (c.kind === 'native') expect(r.resume!.binding).toEqual(c.model === 'here' ? { providerId: 'p', modelId: 'm-1' } : { providerId: 'q', modelId: 'm-2' });
    else expect(resumeModelArg(r.resume!.model)).toBe({ here: 'sonnet', missing: 'haiku', own: 'my-model' }[c.model]);
  }, 120_000);
});

describe('a new chat on another computer, chosen from what it offered a moment ago', () => {
  const cases: Array<{ model: Model; project: 'here' | 'missing' }> = [];
  for (const model of ['here', 'missing'] as const) for (const project of ['here', 'missing'] as const) cases.push({ model, project });
  it.each(cases)('model $model · project $project', async (c) => {
    await world();
    const folder = path.join(dev.A.dir, 'notes'); fs.mkdirSync(folder); offered.A = [{ path: folder, nickname: 'Notes' }];
    if (c.project === 'missing') fs.rmSync(folder, { recursive: true });
    const wish = { kind: 'claude-code' as const, project: folder, model: c.model === 'here' ? 'sonnet' : 'fable', provider: null, preset: null, effort: null, fast: null, mode: null };
    const r = await on('B', () => dev.B.svc.newChats!.start(dev.A.svc.status().deviceId, 'request0000000001', wish));
    if (c.model === 'here' && c.project === 'here') {
      expect(r).toMatchObject({ ok: true });
      expect(apps.A.starts.map((x) => [x.opts.cwd, x.opts.model])).toEqual([[folder, 'sonnet']]);
    } else {
      expect(r).toMatchObject({ ok: false, reason: c.project === 'missing' ? 'project-missing' : 'model-missing' });
      expect(apps.A.starts).toEqual([]);
    }
  }, 120_000);
});

// A chat whose program is still at one of Claude Code's own questions before it starts ("Trust this folder?"): nothing is being written, so it moves; the waiting one ends.
/** The chat is on B with `title` on screen, unanswered; then it is brought back to A, from A. */
async function atAQuestion(title: string, said: boolean): Promise<{ chat: string; id: string; folderA: string }> {
  const { chat, id, folderA } = await chatOnA({ action: 'move to', kind: 'claude-code', model: 'here', project: 'here', said });
  apps.A.records.open(id);
  apps.A.records.note(id, 'session:live', { sessionId: id, kind: 'prompt-show', promptId: 'p1', title, buttons: [] });
  return { chat, id, folderA };
}
// Each sign-in check runs the Claude program. A press pays for one before anything moves and one in the start itself, which
// every start makes; the rest are the popup's own questions, asked before the person presses.
describe('how often the other computer is asked whether Claude is signed in', () => {
  it.each([['move to', 1], ['continue here', 2]] as const)('%s', async (action, popup) => {
    await world();
    const c: Case = { action, kind: 'claude-code', model: 'here', project: 'here', said: true };
    const { chat, folderA } = await chatOnA(c);
    signIns = 0;
    const out = action === 'move to' ? await moveAway(c, chat, folderA) : await bringHere(c, chat, folderA);
    expect([out.failed, apps.B.starts.length]).toEqual([undefined, 1]);
    expect(signIns).toBe(popup + 2);
  }, 120_000);
});

describe('a chat waiting at a question asked before it starts', () => {
  const STARTING = ['Trust This Folder?', 'Security notes', 'Allow External Imports?', 'New MCP Server Found', 'Choose a Theme', 'Select Login Method', 'Skip Permissions Warning', 'Resume Session'];
  const cases = STARTING.flatMap((title) => [false, true].flatMap((said) => (['continue here', 'move to'] as const).map((action) => ({ title, said, action }))));
  it.each(cases)('$title · said $said · $action', async (c) => {
    await world();
    const { chat, folderA } = await atAQuestion(c.title, c.said);
    // the question is on A; the person presses on the other computer (continue here), or on A itself (move to)
    const press = c.action === 'move to' ? 'A' : 'B';
    const ui = new MeshDevicesUi(dev[press].svc);
    const seen = await on(press, () => ui.moveFacts({ chatId: chat, to: dev.B.svc.status().deviceId }));
    expect(seen.ok && seen.facts.replyRunning, 'nothing is said to be replying').toBe(false);
    const what: Case = { action: c.action, kind: 'claude-code', model: 'here', project: 'here', said: c.said };
    const out = c.action === 'move to' ? await moveAway(what, chat, folderA) : await bringHere(what, chat, folderA);
    expect(out).toEqual({ asked: [] });
    expect(apps.B.starts).toHaveLength(1);
    expect(apps.A.live.has(chat), 'the waiting program on A ended').toBe(false);
  }, 120_000);

  it.each(['Usage Limit Reached', 'Message Flagged', 'Select an Option'])('a question in the middle of a chat still waits: %s', async (title) => {
    await world();
    const { chat, folderA } = await atAQuestion(title, true);
    const out = await bringHere({ action: 'continue here', kind: 'claude-code', model: 'here', project: 'here', said: true }, chat, folderA);
    expect(out.failed).toBe('reply-running');
    expect(apps.A.live.has(chat)).toBe(true);
  }, 120_000);
});

// What a person, or a bad connection, does WHILE the files are on their way: the table above only looks between one press and the next.
describe('a file still coming while the chat is asked to move', () => {
  afterEach(async () => { resetDisk(); await W.elapse(400_000, 5_000); });
  const plain: Case = { action: 'move to', kind: 'claude-code', model: 'here', project: 'here', said: true };
  const setUp = async (action: 'move to' | 'continue here', ms = 20_000) => {
    await world();
    const { chat, id, folderA } = await chatOnA(plain);
    // attached and listed before it is pressed, with the background's own fetch held up too
    disk.ms = ms;
    const up = path.join(dev.A.dir, 'upload'); fs.mkdirSync(up, { recursive: true }); const shot = path.join(up, 'shot.png'); fs.writeFileSync(shot, Buffer.from([1, 2, 3, 4]));
    await on('A', () => dev.A.svc.keepAttachments(chat, [shot]));
    fs.appendFileSync(path.join(dev.A.claudeDir, ccProjectSlug(folderA), `${id}.jsonl`), Buffer.concat([cc.user(`look at ${shot}`, { sessionId: id, cwd: folderA }), cc.turnDuration()]));
    await on('A', () => dev.A.svc.chatFeedPoke()); fs.rmSync(up, { recursive: true });
    await W.inSync(60_000);
    const d = action === 'move to' ? 'A' : 'B'; const ui = new MeshDevicesUi(dev[d].svc); const to = dev.B.svc.status().deviceId;
    let pressId = 'press-1';
    const once = () => on<MeshContinueResult | MeshMoveResult>(d, () => (action === 'move to' ? ui.moveChat({ chatId: chat, to, press: pressId }) : ui.continueHere({ chatId: chat, press: pressId })));
    /** The person presses the button again: a press of its own. */
    const again = () => { pressId = `${pressId}-next`; };
    const cancel = (which: string = pressId) => onDevice(d, async () => ui.cancelMove({ chatId: chat, press: which }));
    /** As the screen presses: "still arriving" is asked again (continue-wait.ts). */
    const press = async (stopped: () => boolean = () => false) => {
      let r = await once();
      for (let i = 0; i < 40 && !r.ok && r.failure.reason === 'chat-arriving' && !stopped(); i++) { await W.elapse(2_000, 500); if (stopped()) break; r = await once(); }
      return r;
    };
    const hasFile = async (): Promise<boolean> => !!(await dev.B.svc.attachmentCopy(shot, { chats: [chat] }))?.copy;
    const stays = async () => { await W.elapse(600_000, 5_000); expect([apps.A.live.has(chat), apps.B.live.has(chat), apps.B.starts.length]).toEqual([true, false, 0]); };
    return { chat, d, ui, press, hasFile, stays, again, cancel, current: () => pressId };
  };
  describe.each(['move to', 'continue here'] as const)('%s', (action) => {
    it.each([500, 3_000, 8_000, 18_000])('Cancel %i ms into the wait: the press ends at once and the chat never moves', async (after) => {
      const { press, stays, cancel } = await setUp(action);
      let cancelled = false; let endedAt = 0; let cancelledAt = 0;
      W.clock.setTimeout(() => { cancelled = true; cancelledAt = W.clock.now(); void cancel(); }, after);
      const r = await press(() => cancelled).finally(() => { endedAt = W.clock.now(); });
      expect(r.ok).toBe(false);
      // at once: long before the file would have come
      if (cancelled) expect(endedAt - cancelledAt).toBeLessThan(10_000);
      await stays();
    }, 300_000);
    it('a new press after Cancel is its own: neither the Cancel nor one arriving late reaches it', async () => {
      const { chat, d, ui, press, cancel, again, current, hasFile } = await setUp(action);
      const first = current();
      let cancelled = false;
      W.clock.setTimeout(() => { cancelled = true; void cancel(first); }, 3_000);
      expect((await press(() => cancelled)).ok).toBe(false);
      again();
      const look = () => on(d, async () => ui.cancelMove({ chatId: chat, press: current(), look: true }));
      // the first press's Cancel is said once more while the second is on its way, and there is still something to cancel
      let early: unknown;
      W.clock.setTimeout(() => { void cancel(first); void look().then((a) => { early = a; }); }, 2_000);
      expect((await press()).ok).toBe(true);
      expect(await hasFile()).toBe(true);
      expect([early, await look()]).toEqual([{ ok: true, handedOver: false }, { ok: true, handedOver: true }]);
    }, 300_000);
    it('closed, opened again and pressed again at once: the new press is not answered "cancelled"', async () => {
      const { chat, d, press, again } = await setUp(action);
      let closed = false;
      W.clock.setTimeout(() => { closed = true; void on(d, () => dev[d].svc.userClosedChat(chat, 'open-1')); }, 8_000);
      expect((await press(() => closed)).ok).toBe(false);
      await W.elapse(1_000, 500);
      again();
      expect((await press()).ok).toBe(true);
    }, 300_000);
    it('typing on the old computer while the file comes is always taken', async () => {
      const { chat, press, hasFile } = await setUp(action);
      const held: unknown[] = []; let looks = 0;
      let fetching = 0; disk.during = async () => { fetching = W.clock.now(); };
      const look = (): void => { if (fetching && W.clock.now() - fetching < 19_000 && apps.A.live.has(chat)) { looks++; held.push(dev.A.svc.sendHeld(chat)); } if (!apps.B.live.has(chat)) W.clock.setTimeout(look, 500); };
      W.clock.setTimeout(look, 500);
      expect((await press()).ok).toBe(true);
      expect([looks > 0, held.filter((h) => h !== null)]).toEqual([true, []]);
      expect(await hasFile()).toBe(true);
    }, 300_000);
    it('a fetch that breaks off halfway is made again: the chat starts with its file', async () => {
      // (long enough that a start which does not wait for the whole of it goes without)
      const { chat, press, hasFile } = await setUp(action, 90_000);
      disk.fail.set(chat, 2);
      // what is there at the moment the program starts: the move starts it itself; "continue here" leaves that to the window, which does it on the answer
      let had: Promise<boolean> | undefined;
      const watch = (): void => { if (apps.B.live.has(chat)) had ??= hasFile(); else W.clock.setTimeout(watch, 100); };
      if (action === 'move to') W.clock.setTimeout(watch, 100);
      expect((await press()).ok).toBe(true);
      had ??= hasFile();
      expect([await had, disk.fail.get(chat)]).toEqual([true, 0]);
    }, 300_000);
  });
});

describe('a chat closed by its person, and asked for again later', () => {
  it('taken, taken back, closed there, that computer switched off: the next press brings it, not silence', async () => {
    await world();
    const { chat } = await chatOnA({ action: 'continue here', kind: 'claude-code', model: 'here', project: 'here', said: true });
    let n = 0;
    const bring = (d: string) => on(d, () => new MeshDevicesUi(dev[d].svc).continueHere({ chatId: chat, press: `press-${++n}` }));
    expect((await bring('B')).ok).toBe(true);
    apps.B.live.delete(chat);
    await W.inSync(60_000);
    expect((await bring('A')).ok).toBe(true);
    apps.A.live.delete(chat);
    await on('A', () => dev.A.svc.userClosedChat(chat, 'open-1'));
    await W.inSync(60_000);
    dev.A.carrier.setOnline(false); await W.elapse(60_000, 1_000);
    expect(await bring('B')).toMatchObject({ ok: true });
    expect(await bring('B')).toMatchObject({ ok: true });
  }, 300_000);
  it('a close on the other computer ends a press that is still waiting, with words', async () => {
    await world();
    const { chat } = await chatOnA({ action: 'continue here', kind: 'claude-code', model: 'here', project: 'here', said: true });
    disk.ms = 20_000;
    const shot = path.join(dev.A.dir, 'shot.png'); fs.writeFileSync(shot, Buffer.from([1, 2, 3, 4]));
    await on('A', () => dev.A.svc.keepAttachments(chat, [shot]));
    try {
      let closed = false;
      W.clock.setTimeout(() => { closed = true; apps.A.live.delete(chat); void onDevice('A', () => dev.A.svc.userClosedChat(chat, 'open-1')); }, 2_000);
      let r = await on('B', () => new MeshDevicesUi(dev.B.svc).continueHere({ chatId: chat, press: 'press-far' }));
      for (let i = 0; i < 40 && !r.ok && r.failure.reason === 'chat-arriving'; i++) { await W.elapse(2_000, 500); r = await on('B', () => new MeshDevicesUi(dev.B.svc).continueHere({ chatId: chat, press: 'press-far' })); }
      expect(closed).toBe(true);
      expect(r).toMatchObject({ ok: false, failure: { reason: 'error' } });
      await W.elapse(400_000, 5_000);
      expect([apps.A.live.has(chat), apps.B.live.has(chat), apps.B.starts.length]).toEqual([false, false, 0]);
    } finally { resetDisk(); await W.elapse(100_000, 5_000); }
  }, 600_000);
});

describe('a close saved before this computer was restarted', () => {
  it('is about no press made since, even one made before the records are all read', async () => {
    await world();
    const { chat } = await chatOnA({ action: 'continue here', kind: 'claude-code', model: 'here', project: 'here', said: true });
    apps.A.live.delete(chat);
    await on('A', () => dev.A.svc.userClosedChat(chat, 'open-1'));
    await W.inSync(60_000);
    await onDevice('B', () => W.stop('B'));
    // the records are held back from being acted on until a press has been made, as on a computer that has only just started
    const proto = Object.getPrototypeOf(dev.B.svc.chatOwner) as { onControlChanged(c: string): Promise<void> };
    const real = proto.onControlChanged; let go = (): void => {}; const held = new Promise<void>((done) => { go = done; });
    const spy = vi.spyOn(proto, 'onControlChanged').mockImplementation(async function (this: unknown, c: string) { await held; return real.call(this, c); });
    dev.B = await onDevice('B', () => W.boot('B', { chatInUse: (c) => apps.B.live.has(c) }));
    dev.B.svc.presses.of(chat, 'press-early', true);
    go(); await W.elapse(60_000, 1_000); spy.mockRestore();
    expect(dev.B.svc.presses.refusal('press-early')).toBeNull();
  }, 300_000);
});

// The close pressed on the computer that had the chat, whose word reaches the new one only after it has started the chat.
describe('closed while it moved, and word of the close comes late', () => {
  /** The opens B was told to end. */
  const closes: string[] = [];
  /** world() with each computer keeping its own opens (session-opens.ts), as the app does. */
  async function opensWorld(names: string[] = ['A', 'B']): Promise<Record<string, ReturnType<typeof createSessionOpens>>> {
    await world(names);
    const opens: Record<string, ReturnType<typeof createSessionOpens>> = {};
    for (const d of names) {
      opens[d] = opensOf(d);
      // (a session that ends is no longer that open: the app says so from its session-end handler)
      const live = apps[d].live; const drop = live.delete.bind(live);
      live.delete = (c: string) => { const id = live.get(c); if (id) opens[d].ended(id); return drop(c); };
    }
    const app = (): App => apps[deviceNow()]; const o = () => opens[deviceNow()]; closes.length = 0;
    bindMeshHost({
      sessionIdForChat: (c: string) => app()?.live.get(c) ?? null, chatIdForSession: (s: string) => [...(app()?.live ?? [])].find(([, id]) => id === s)?.[0] ?? null,
      instanceOf: (s: string) => o().instanceOf(s), latestOpen: (c: string) => o().latest(c), saidOf: (s: string) => o().saidIn(s), usedSince: (c: string, open: string, n: number, by: string) => o().usedSince(c, open, n, by),
      takingOver: (c: string, act: number | null) => o().takingOver(c, act), seenClose: (c: string, at: number) => o().seenClose(c, at), outlived: (c: string, at: number[]) => o().outlived(c, at),
      closeChat: async (c: string, named: string[]) => { if (deviceNow() === 'B') closes.push(...named); const s = app().live.get(c); if (s && named.includes(o().instanceOf(s))) app().live.delete(c); },
    } as never);
    return opens;
  }
  /** The app's record on disk (mesh-opens.json): made again, it is the app after a restart. */
  function opensOf(d: string): ReturnType<typeof createSessionOpens> {
    return createSessionOpens((s) => [...apps[d].live].find(([, id]) => id === s)?.[0] ?? s, fileOpenStore(() => path.join(dev[d].dir, 'mesh-opens.json'), (e) => { throw e; }), () => W.clock.now());
  }
  /** B's copy of the word "closed" is not taken in until `deliver`; the offers made meanwhile are dropped too. */
  function holdBack(): { deliver(again?: boolean): Promise<void> } {
    const proto = ControlLog.prototype; const real = proto.accept; const held: Array<() => Promise<unknown>> = []; let open = false;
    vi.spyOn(proto, 'accept').mockImplementation(function (this: ControlLog, raw: Uint8Array) {
      if (!open && deviceNow() === 'B' && Buffer.from(raw).includes('closed:')) { held.push(() => onDevice('B', () => real.call(this, raw))); return Promise.resolve('duplicate' as const); }
      return real.call(this, raw);
    });
    // (a restarted B has a new log, which is sent the word again by the others)
    return { deliver: async (again = false) => { expect(held.length).toBeGreaterThan(0); open = true; if (!again) await on('B', () => held[0]() as Promise<unknown>); } };
  }
  const CASES_LATE = (['claude-code', 'native', 'antigravity'] as const).flatMap((kind) => (['1 s', '30 s', 'a drop'] as const).flatMap((late) => (['closed, then Cancel', 'Cancel, then closed'] as const).map((order) => ({ kind, late, order, typed: false, by: 'A' }))));
  CASES_LATE.push(...(['claude-code', 'native', 'antigravity'] as const).map((kind) => ({ kind, late: '1 s' as const, order: 'closed, then Cancel' as const, typed: true, by: 'A' })));
  CASES_LATE.push(...(['claude-code', 'native', 'antigravity'] as const).map((kind) => ({ kind, late: '30 s' as const, order: 'closed, then Cancel' as const, typed: false, by: 'B' })));
  for (const late of ['a restart', 'a restart and Reopen'] as const) CASES_LATE.push({ kind: 'claude-code', late: late as never, order: 'closed, then Cancel', typed: false, by: 'A' });
  for (const c of CASES_LATE) it(`${c.kind}, asked on ${c.by}, ${c.late} late, ${c.order}${c.typed ? ', typed on there since' : ''}`, async () => {
    const opens = await opensWorld();
    const { chat } = await chatOnA({ action: 'move to', kind: c.kind, model: 'here', project: 'here', said: true });
    const was = onDevice('A', () => opens.A.instanceOf(apps.A.live.get(chat)!));
    const word = holdBack();
    const hc = (dev.A.svc.chatOwner as unknown as { hostChange: { handOver(...a: unknown[]): Promise<unknown> } }).hostChange;
    const real = hc.handOver.bind(hc);
    vi.spyOn(hc, 'handOver').mockImplementation(async (...a: unknown[]) => {
      const entry = await real(...a);
      const cancel = (): void => { void onDevice(c.by, () => dev[c.by].svc.cancelMove(chat, 'p1')); };
      const close = (): void => { void onDevice('A', () => dev.A.svc.userClosedChat(chat, was)); };
      if (c.order === 'closed, then Cancel') { close(); cancel(); } else { cancel(); close(); }
      return entry;
    });
    await on(c.by, () => dev[c.by].svc.moveChatTo(dev.B.svc.status().deviceId, chat, false, undefined, { press: 'p1' }));
    await W.until(() => apps.B.live.has(chat), 'B starts the chat before it hears of the close', 120_000);
    if (c.typed) onDevice('B', () => opens.B.said(apps.B.live.get(chat)!, dev.B.svc.status().deviceId));
    let mine = ''; let reopened = false;
    if (String(c.late).startsWith('a restart')) {
      const id = apps.B.live.get(chat)!; mine = onDevice('B', () => opens.B.instanceOf(id));
      await W.elapse(5_000, 500);   // (the record is on disk)
      dev.B.carrier.setOnline(false);
      await onDevice('B', () => W.stop('B')); apps.B.live.clear();
      opens.B = opensOf('B');
      // Welcome back's "Reopen": a person's own opening
      if (String(c.late).endsWith('Reopen')) { reopened = true; apps.B.live.set(chat, id); onDevice('B', () => opens.B.instanceOf(id)); await W.elapse(5_000, 500); }
      await word.deliver(true);
      dev.B = await onDevice('B', () => W.boot('B', { chatInUse: (x) => apps.B.live.has(x) }));
      await W.inSync(60_000); await W.elapse(60_000, 2_000);
      // (nothing runs after a restart, so what the close does is take away the offer to reopen: it names B's open)
      expect([closes.includes(mine), apps.B.live.has(chat)]).toEqual([!reopened, reopened]);
      return;
    }
    if (c.late === 'a drop') { dev.B.carrier.setOnline(false); await W.elapse(30_000, 1_000); dev.B.carrier.setOnline(true); await W.elapse(1_000, 250); }
    else await W.elapse(c.late === '1 s' ? 1_000 : 30_000, 250);
    await word.deliver();
    await W.elapse(60_000, 2_000);
    expect([apps.A.live.has(chat), apps.B.live.has(chat)]).toEqual([false, c.typed]);
  }, 600_000);

  // the state the slow laptop's run was in: the first "can you take it?" goes unanswered, and the chat is closed meanwhile
  for (const kind of ['claude-code', 'native', 'antigravity'] as const) it(`${kind}: moved back with the first question unanswered and closed meanwhile, three times running`, async () => {
    const opens = await opensWorld();
    const { chat } = await chatOnA({ action: 'move to', kind, model: 'here', project: 'here', said: true });
    let unanswered = 0; let lose = false;
    const serve = ChatMover.prototype.serve;
    vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(async function (this: ChatMover, from: string, a) {
      if (lose && deviceNow() === 'A' && a.role === 'ready') { lose = false; unanswered++; return; }
      return serve.call(this, from, a);
    });
    const id = (d: string): string => dev[d].svc.status().deviceId;
    const to = (by: string, target: string, press: string) => on(by, () => dev[by].svc.moveChatTo(id(target), chat, false, undefined, { press }));
    for (let round = 0; round < 3; round++) {
      expect(await to('A', 'B', `out-${round}`)).toEqual({ ok: true });
      await W.inSync(60_000);
      const open = onDevice('B', () => opens.B.instanceOf(apps.B.live.get(chat)!));
      lose = true;
      // (the person closes it on the computer it runs on: the program ends and the close is noted)
      const watch = (): void => { if (lose) return void W.clock.setTimeout(watch, 500); apps.B.live.delete(chat); void onDevice('B', () => dev.B.svc.userClosedChat(chat, open)); };
      W.clock.setTimeout(watch, 500);
      const back = await to('B', 'A', `back-${round}`);
      expect([unanswered, back.ok]).toEqual([round + 1, false]);
      await W.elapse(120_000, 2_000); await W.inSync(60_000);
      expect([apps.A.live.has(chat), apps.B.live.has(chat)]).toEqual([false, false]);
      // opened again from the list on the computer it did not move to: it runs there, once
      expect(await to('A', 'A', `again-${round}`)).toEqual({ ok: true });
      await W.elapse(30_000, 1_000);
      expect([apps.A.live.has(chat), apps.B.live.has(chat)]).toEqual([true, false]);
    }
  }, 900_000);

  // Which wins: a close, or the person's later act. C has a tab of the chat as it ran on A, and is out of reach while things happen.
  for (const kind of ['claude-code', 'native', 'antigravity'] as const) for (const row of ['closed before the move', 'closed after the move', 'closed after two moves', 'closed before being brought back', 'closed after a move of a chat that was not running', 'closed before Continue here while its computer is off'] as const) {
    it(`${kind}: a stale tab on a third computer, ${row}`, async () => {
      const opens = await opensWorld(['A', 'B', 'C']);
      const { chat } = await chatOnA({ action: 'move to', kind, model: 'here', project: 'here', said: true });
      const stale = onDevice('A', () => opens.A.instanceOf(apps.A.live.get(chat)!));
      const id = (d: string): string => dev[d].svc.status().deviceId;
      const move = async (by: string, to: string, press: string): Promise<void> => {
        expect(await on(by, () => dev[by].svc.moveChatTo(id(to), chat, false, undefined, { press }))).toEqual({ ok: true });
        await W.until(() => apps[to].live.has(chat), `${to} runs it`, 120_000); await W.inSync(60_000);
      };
      const close = async (): Promise<void> => { await on('C', () => dev.C.svc.userClosedChat(chat, stale)); await W.elapse(5_000, 500); };
      dev.C.carrier.setOnline(false);
      if (row === 'closed before the move') { await close(); await move('A', 'B', 'm1'); }
      else if (row === 'closed after the move') { await move('A', 'B', 'm1'); await close(); }
      else if (row === 'closed after two moves') { await move('A', 'B', 'm1'); await move('B', 'A', 'm2'); await move('A', 'B', 'm3'); await close(); }
      else if (row === 'closed before being brought back') { await move('A', 'B', 'm1'); await move('B', 'A', 'm2'); await close(); await move('B', 'B', 'm3'); }
      else if (row === 'closed after a move of a chat that was not running') { apps.A.live.delete(chat); await move('A', 'B', 'm1'); await close(); }
      else {
        await close();
        dev.A.carrier.setOnline(false); await W.elapse(60_000, 2_000);
        await on('B', async () => { await dev.B.svc.takeOver(chat, { reason: 'host-offline', knowing: true }); expect(await dev.B.svc.startChatHere(chat)).toBe(true); });
      }
      dev.C.carrier.setOnline(true); await W.elapse(90_000, 2_000); await W.inSync(60_000);
      expect(apps.B.live.has(chat)).toBe(row.startsWith('closed before'));
    }, 900_000);
  }

  // the word arrives at the new computer while its program for the chat is still coming up
  for (const kind of ['claude-code', 'native', 'antigravity'] as const) it(`${kind}: the close is read before the program is up there`, async () => {
    const opens = await opensWorld();
    const { chat } = await chatOnA({ action: 'move to', kind, model: 'here', project: 'here', said: true });
    const was = onDevice('A', () => opens.A.instanceOf(apps.A.live.get(chat)!));
    const start = apps.B.host.startSession.bind(apps.B.host);
    apps.B.host.startSession = async (a) => {
      // the close is pressed now, on the computer the chat came from, and read here before the program is up
      void onDevice('A', () => dev.A.svc.userClosedChat(chat, was));
      await new Promise<void>((done) => { W.clock.setTimeout(done, 20_000); });
      return start(a);
    };
    await on('A', () => dev.A.svc.moveChatTo(dev.B.svc.status().deviceId, chat, false, undefined, { press: 'p1' }));
    await W.elapse(90_000, 2_000); await W.inSync(60_000);
    expect([apps.A.live.has(chat), apps.B.live.has(chat)]).toEqual([false, false]);
  }, 600_000);
});

// Q-81: a chat in the home folder runs in the home folder of whichever computer it moves to; nothing is asked, whatever the two paths are.
describe('a chat in the home folder', () => {
  async function homeWorld(c: Case) {
    await world();
    const a = path.join(dev.A.dir, 'Users', 'sam'); const b = path.join(dev.B.dir, 'home', 'destin');
    dev.A.svc.o.homeFolder = a; dev.B.svc.o.homeFolder = b;
    // the app's own answers, not the world's stand-ins, so the home folder is judged by the real rules
    vi.mocked(dev.B.svc.projectOwner.localProjectFolder).mockRestore();
    for (const d of ['A', 'B']) vi.mocked(dev[d].svc.projectNeedsSync).mockRestore();
    const made = await chatOnA(c, { a, b });
    return { ...made, a, b };
  }
  it.each((['move to', 'continue here', 'resume'] as const).flatMap((action) => [true, false].map((said) => ({ action, said }))).filter((c) => c.said || c.action !== 'resume'))(   // (nothing said cannot be resumed with the other computer off)
    '$action, something said: $said', async ({ action, said }) => {
    const c: Case = { action, kind: 'claude-code', model: 'here', project: 'here', said };
    const { chat, a, b } = await homeWorld(c);
    if (action === 'resume') { apps.A.live.delete(chat); dev.A.carrier.setOnline(false); await W.elapse(60_000, 1_000); }
    const out = action === 'move to' ? await moveAway(c, chat, a) : await bringHere(c, chat, a);
    expect(out).toEqual({ asked: [] });
    expect(apps.B.starts.map((s) => [s.opts.cwd, !!s.opts.talkOnly])).toEqual([[b, false]]);
    if (said) expect(await dev.B.svc.moveNote(chat)).toContain('home folder');
  });
  it('a Windows path marked as a home folder means this computer\'s own, and an unmarked one stays itself', async () => {
    await world();
    dev.B.svc.o.homeFolder = path.join(dev.B.dir, 'home');
    const owner = dev.B.svc.projectOwner; vi.mocked(owner.localProjectFolder).mockRestore();
    owner.projectRefs.add('C:\\Users\\Sam', HOME_PROJECT_ID, '');
    expect(await owner.localProjectFolder('C:\\Users\\Sam')).toBe(dev.B.svc.o.homeFolder);
    expect(await owner.localProjectFolder('C:\\Users\\Sam\\code')).toBe('C:\\Users\\Sam\\code');
  });
  it('a mark from another device never turns a project kept here, or a folder inside one, into the home folder', async () => {
    await world();
    const home = path.join(dev.B.dir, 'home'); const project = path.join(home, 'work');
    dev.B.svc.o.homeFolder = home; dev.B.svc.o.listedFolders = () => [home, project];
    const owner = dev.B.svc.projectOwner; vi.mocked(owner.localProjectFolder).mockRestore();
    for (const dir of [project, path.join(project, 'part')]) {
      owner.projectRefs.add(dir, HOME_PROJECT_ID, '');
      expect(await owner.localProjectFolder(dir)).toBe(dir);
    }
    // a project not on this computer yet: it is asked about, not started in home
    owner.projectRefs.add('/Users/sam/later', 'not-here-yet', ''); owner.projectRefs.add('/Users/sam/later', HOME_PROJECT_ID, '');
    expect(await owner.localProjectFolder('/Users/sam/later')).toBe('/Users/sam/later');
  });
});

describe('a file attached under a network address', () => {
  it('is read from the copy held here, without looking at the address', async () => {
    const { chat } = await (async () => { await world(); return chatOnA({ action: 'move to', kind: 'claude-code', model: 'here', project: 'here', said: true }); })();
    const file = path.join(dev.A.dir, 'picture.png'); fs.writeFileSync(file, 'picture');
    // written as a network address is, and still this file
    const address = process.platform === 'win32' ? `\\\\?\\${file}` : `/${file}`;
    await on('A', () => dev.A.svc.chatOwner.keepAttachments(chat, [address]));
    await W.until(async () => !!(await dev.A.svc.attachmentCopy(address, { chats: [chat] }))?.copy, 'a copy is held', 60_000);
    const stat = vi.spyOn(fs.promises, 'stat');
    expect(await dev.A.svc.attachmentCopy(address, { chats: [chat] })).toMatchObject({ use: true });
    expect(stat.mock.calls.map((c) => c[0])).not.toContain(address);
  });
});
