// Delegating work to helpers ("specialists") from a chat: how a helper is made and what it may do, how it is rationed,
// stopped, steered, resumed and reopened after a restart, and what the chat tells the model about running helpers.
// Everything goes through the real NativeSessionHost; helper results are checked as the person/model would meet them.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { PermissionStore } from '../src/main/harness/permission-store';
import { SUBAGENT_DISPLAY_TYPES, mergeChildEvents } from '../src/main/harness/native-session-host';
import { resolveSpecialist } from '../src/main/harness/specialists/registry';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS, SPECIALIST_NOTE_MAX_CHARS, SPECIALIST_SPAWN_BUDGET_PER_SESSION } from '../src/main/harness/specialists/limits';
import { OWNER, DelegationLedger } from '../src/main/harness/specialists/delegation-ledger';
import type { DelegationRecord } from '../src/main/harness/specialists/delegation-ledger';
import { ModelSearchTool } from '../src/main/harness/tools/model-search';
import { __setWebFetchTestHooks } from '../src/main/harness/tools/web-fetch';
import { nativeStoreSlug } from '../src/main/slug-encoding';
import { looseData } from '../src/shared/transcript-event-types';
import type { CatalogModel } from '../src/shared/provider-types';
import type { PermissionRule } from '../src/shared/permission-types';
import { scriptedModel, stream, textChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';
import { EventEmitter } from 'node:events';
import { deadPid } from './helpers/dead-pid';
import {
  BINDING, CHUNKS, withRig, open, talk, entryOf, sessionOf, factory, delayedFactory, firstAsk, record, injected,
  waitForTurnInFlight, waitForTurnComplete, seedRecord, rowOf, ledgerOf,
} from './helpers/native-host';

const EXPLORER = resolveSpecialist('explorer')!;
const WORKER = resolveSpecialist('worker')!;
const RESEARCHER = resolveSpecialist('researcher')!;
const rmOnce = async () => scriptedModel([
  stream(toolCallChunk('c1', 'Bash', { command: 'rm -rf marker.txt' }), finishChunk('tool-calls')),
  stream(...textChunks('t', 'done'), finishChunk('stop')),
]) as any;
const toolThen = (name: string, input: unknown) => async () => scriptedModel([
  stream(toolCallChunk('c1', name, input), finishChunk('tool-calls')), stream(...textChunks('t', 'done'), finishChunk('stop')),
]) as any;
const textModel = (text: string) => scriptedModel([stream(...textChunks('t', text), finishChunk('stop'))]) as any;

describe('making a helper and what it may do', () => {
  const t = withRig();
  const parent = async (o: Parameters<typeof t.make>[0] = {}) => { const h = t.make({ home: true, ...o }); await open(h, t.root, 'root-1'); return h; };
  const mint = (h: any, specialist: any = EXPLORER, extra: Record<string, unknown> = {}) =>
    h.createChild('root-1', { specialist, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-1', ...extra }) as Promise<{ childId: string; title: string }>;
  const toolNames = (h: any, id: string) => Object.keys(sessionOf(h, id).buildAiTools());
  /** Runs the helper's first turn and returns the tool-result it saw. */
  const runChild = async (h: any, id: string) => {
    const events: any[] = []; sessionOf(h, id).on('transcript-event', (e: any) => events.push(e));
    await sessionOf(h, id).send('go');
    return { events, result: events.find((e) => e.type === 'tool-result') };
  };

  it('a helper is a narrower copy of its chat: own saved file, its own model if one was named, only its allowed tools, hidden from the chat list', async () => {
    const catalog = { list: () => [{ id: 'journal', description: 'Write a journal entry' }], load: (id: string) => ({ id, displayName: id, description: 'd', body: 'b' }) };
    const store = new SessionStore(new NativeHome(t.root));
    const h = await parent({ store, skills: catalog });
    const { childId } = await mint(h);
    const header = store.readHeader(childId, t.root);
    expect(header).toMatchObject({ parentSessionId: 'root-1', sessionKind: 'specialist', agentType: 'explorer', cwd: t.root, binding: BINDING });
    expect(header?.title).toBeTruthy();
    expect(toolNames(h, childId).sort()).toEqual([...EXPLORER.allowedTools].sort());
    // depth one: no skills, no further helpers, no outside tool servers
    expect(toolNames(h, 'root-1')).toContain('Skill');
    expect(toolNames(h, childId)).not.toContain('Skill'); expect(toolNames(h, childId)).not.toContain('Task');
    expect(sessionOf(h, childId).opts.skillCatalog.list()).toEqual([]);
    expect(() => sessionOf(h, childId).opts.skillCatalog.load('journal')).toThrow();
    expect(sessionOf(h, childId).opts.mcpServers).toBeUndefined();
    expect((await h.listAsync()).map((r) => r.sessionId)).toEqual(['root-1']);
    // its events are saved under its own id and never reach the chat's listeners
    const onHost: any[] = []; h.on('transcript-event', (e) => onHost.push(e));
    await sessionOf(h, childId).send('go'); await h.drain(childId);
    expect(store.readEvents(childId, t.root).map((e) => e.type)).toEqual(['user-message', 'assistant-text', 'turn-complete']);
    expect(onHost.filter((e) => e.sessionId === childId)).toEqual([]);

    // a named model is used, and counted; the chat's own count is untouched
    const named = await mint(h, EXPLORER, { binding: { providerId: 'anthropic', modelId: 'claude-opus-5' }, parentToolCallId: 'tc-2' });
    expect(store.readHeader(named.childId, t.root)?.binding).toEqual({ providerId: 'anthropic', modelId: 'claude-opus-5' });
    expect(h.sessionsForModel('claude-opus-5')).toEqual([named.childId]);
    expect(h.sessionsForModel('m').sort()).toEqual(['root-1', childId].sort());

    // the work folder must sit inside the chat's folder; a narrower one is fine; the chat must be open
    const sub = path.join(t.root, 'sub'); fs.mkdirSync(sub);
    await expect(mint(h, EXPLORER, { workDir: '/etc' })).rejects.toThrow();
    const narrow = await mint(h, EXPLORER, { workDir: sub, parentToolCallId: 'tc-3' });
    expect(store.readHeader(narrow.childId, sub)?.cwd).toBe(sub);
    await expect(h.createChild('ghost', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'x' } as any)).rejects.toThrow();
  });

  it('a Worker that may run commands gets its own background-command tools, private to it; one that may not gets none', async () => {
    const h = await parent();
    const original = [...WORKER.allowedTools];
    const a = await mint(h, WORKER); const b = await mint(h, WORKER, { parentToolCallId: 'tc-2' });
    expect(toolNames(h, a.childId).sort()).toEqual([...WORKER.allowedTools, 'BashOutput', 'KillShell'].sort());
    for (const name of ['Bash', 'BashOutput', 'KillShell']) expect((await sessionOf(h, a.childId).opts.decide(name, undefined)).action).toBe('allow');
    expect(WORKER.allowedTools).toEqual(original);   // the shared definition is not widened
    const own = sessionOf(h, a.childId).opts.shells;
    expect(own).not.toBe(sessionOf(h, 'root-1').opts.shells); expect(own).not.toBe(sessionOf(h, b.childId).opts.shells);
    const row = (id: string) => ({ shellId: id, command: 'test', status: 'exited', startedAt: 1, endedAt: 2 });
    sessionOf(h, 'root-1').opts.shells.runs.set('sh-parent', row('sh-parent'));
    sessionOf(h, b.childId).opts.shells.runs.set('sh-peer', row('sh-peer'));
    own.runs.set('sh-own', row('sh-own'));
    const tool = (name: string) => sessionOf(h, a.childId).opts.tools.find((x: any) => x.name === name);
    const ctx = { sessionId: a.childId, cwd: t.root, signal: new AbortController().signal, shells: own } as any;
    expect((await tool('BashOutput').execute({}, ctx)).text).toContain('sh-own');
    expect((await tool('BashOutput').execute({}, ctx)).text).not.toContain('sh-parent');
    for (const id of ['sh-parent', 'sh-peer']) {
      expect((await tool('BashOutput').execute({ shell_id: id }, ctx)).isError).toBe(true);
      expect((await tool('KillShell').execute({ shell_id: id }, ctx)).isError).toBe(true);
    }
    const foreign = sessionOf(h, 'root-1').opts;   // and the chat cannot reach the helper's either
    const fctx = { ...ctx, sessionId: 'root-1', shells: foreign.shells };
    expect((await foreign.tools.find((x: any) => x.name === 'BashOutput').execute({ shell_id: 'sh-own' }, fctx)).isError).toBe(true);

    const noBash = { ...WORKER, allowedTools: WORKER.allowedTools.filter((n) => n !== 'Bash') };
    const c = await mint(h, noBash, { parentToolCallId: 'tc-3' });
    expect(toolNames(h, c.childId).sort()).toEqual([...noBash.allowedTools].sort());
    for (const name of ['Bash', 'BashOutput', 'KillShell']) expect((await sessionOf(h, c.childId).opts.decide(name, undefined)).action).toBe('deny');
  });

  it('inside its launch approval a helper does not ask; a destructive command asks the PERSON through the chat, and a decline reaches the helper as an error', async () => {
    fs.writeFileSync(path.join(t.root, 'marker.txt'), 'keep');
    const h = await parent({ model: toolThen('Write', { file_path: 'child-note.txt', content: 'hi' }) });
    const { childId } = await mint(h, WORKER);
    const asks: any[] = []; h.on('hook-event', (e) => asks.push(e));
    await sessionOf(h, childId).send('go');
    expect(asks).toEqual([]);
    expect(fs.existsSync(path.join(t.root, 'child-note.txt'))).toBe(true);

    const rm = t.make({ model: rmOnce }); await open(rm, t.root, 'root-1');
    const c = await mint(rm, WORKER);
    const ask = firstAsk(rm); const requests: any[] = []; rm.on('hook-event', (e) => requests.push(e));
    const events: any[] = []; sessionOf(rm, c.childId).on('transcript-event', (e: any) => events.push(e));
    const sending = sessionOf(rm, c.childId).send('go');
    const requestId = await ask;
    const raised = requests.find((e) => e.type === 'PermissionRequest');
    expect(raised.sessionId).toBe('root-1');
    expect(raised.payload).toMatchObject({ denyListed: true, specialist: { childId: c.childId, agentType: 'worker' } });
    expect(fs.existsSync(path.join(t.root, 'marker.txt'))).toBe(true);   // still waiting
    expect(rm.respondPermission(requestId, { behavior: 'deny' } as any)).toBe(true);
    await sending;
    expect(events.find((e) => e.type === 'tool-result').data.isError).toBe(true);
    expect(fs.existsSync(path.join(t.root, 'marker.txt'))).toBe(true);   // never ran

    // closing the helper clears the question from the person's screen
    const closing = t.make({ model: rmOnce }); await open(closing, t.root, 'root-1');
    const d = await mint(closing, WORKER);
    const arrived = firstAsk(closing); const exp: any[] = []; closing.on('hook-event', (e) => exp.push(e));
    const turn = sessionOf(closing, d.childId).send('go'); await arrived;
    await closing.destroy(d.childId); await turn;
    expect(exp.some((e) => e.type === 'PermissionExpired')).toBe(true);
  });

  it('what a helper cannot do is refused without asking: tools it lacks, writes outside its folder, a read-only charter, and a new website still asks the person', async () => {
    // a tool it does not have, naming what it does have
    const h = await parent({ model: toolThen('Write', { file_path: 'nope.txt', content: 'x' }) });
    const e = await mint(h);
    const { result, events } = await runChild(h, e.childId);
    expect(result.data.isError).toBe(true);
    expect(result.data.toolResult).toMatch(/Unknown tool Write/); expect(result.data.toolResult).toContain('Read');
    expect(fs.existsSync(path.join(t.root, 'nope.txt'))).toBe(false);
    expect(events.some((x) => x.type === 'turn-complete')).toBe(true);   // a refusal, not a crash
    // a read-only charter still refuses a write tool the definition wrongly lists
    const m = await mint(h, { ...EXPLORER, allowedTools: [...EXPLORER.allowedTools, 'Write'] }, { parentToolCallId: 'tc-2' });
    const charter = (await runChild(h, m.childId)).result;
    expect(charter.data.isError).toBe(true); expect(charter.data.toolResult).toMatch(/read-only/i);
    expect(fs.existsSync(path.join(t.root, 'nope.txt'))).toBe(false);

    // outside its folder: declined at once, locally, with no question to anyone
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-external-'));
    try {
      const w = t.make({ model: toolThen('Write', { file_path: path.join(external, 'planted.txt'), content: 'x' }) }); await open(w, t.root, 'root-1');
      const asks: any[] = []; w.on('hook-event', (x) => asks.push(x));
      const c = await mint(w, WORKER);
      const res = (await runChild(w, c.childId)).result;
      expect(res.data.isError).toBe(true); expect(asks).toEqual([]);
      expect(fs.existsSync(path.join(external, 'planted.txt'))).toBe(false);
    } finally { fs.rmSync(external, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }

    // a new website asks the person even though the helper's launch is approved; the approval stays with the helper
    __setWebFetchTestHooks({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response('<html><body><p>hello</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    try {
      const v = t.make({ model: toolThen('WebFetch', { url: 'https://www.Example.com/a' }) }); await open(v, t.root, 'root-1');
      const r = await mint(v, RESEARCHER);
      const requests: any[] = []; v.on('hook-event', (x) => { if (x.type === 'PermissionRequest') requests.push(x.payload); });
      const arrived = firstAsk(v); const sending = sessionOf(v, r.childId).send('go');
      const requestId = await arrived;
      expect(requests[0]).toMatchObject({ tool_name: 'WebFetch' }); expect(requests[0].tool_input.url).toBe('https://www.Example.com/a');
      v.respondPermission(requestId, { decision: { behavior: 'allow' } }); await sending;
      expect(sessionOf(v, r.childId).approvedSites.has('example.com')).toBe(true);
      expect(sessionOf(v, 'root-1').approvedSites.size).toBe(0);
    } finally { __setWebFetchTestHooks({}); }
  });

  it('a helper asks about permissions under the CHAT\'s project, and "Always allow" for it is remembered for that kind of helper only', async () => {
    const rulesFor = vi.fn<(cwd: string) => Promise<PermissionRule[]>>(async () => []);
    const sub = path.join(t.root, 'sub-perms'); fs.mkdirSync(sub);
    const g = t.make({ model: toolThen('Glob', { pattern: '*.ts' }), perms: { rulesFor, remember: async () => {}, remove: async () => false, removeProject: async () => false } });
    await open(g, t.root, 'root-1');
    const e = await mint(g, EXPLORER, { workDir: sub }); rulesFor.mockClear();
    await sessionOf(g, e.childId).send('go');
    expect(rulesFor.mock.calls.map((c) => c[0])).toEqual([t.root]);   // not the helper's own subfolder

    // "Always allow" on a routed question: saved for the worker kind against the chat's folder, sticks for the same helper, never widens the chat itself
    const store = new PermissionStore(new NativeHome(t.root));
    const h = t.make({ model: rmOnce, perms: store }); await open(h, t.root, 'root-1');
    const c = await mint(h, WORKER);
    const asks: any[] = []; h.on('hook-event', (x) => { if (x.type === 'PermissionRequest') asks.push(x); });
    const ask = firstAsk(h); const sending = sessionOf(h, c.childId).send('go');
    expect(h.respondPermission(await ask, { decision: { behavior: 'allow' }, updatedPermissions: [{ tool: 'Bash' }] })).toBe(true);
    await sending;
    await vi.waitFor(async () => expect(await store.rulesFor(t.root)).toContainEqual(expect.objectContaining({ tool: 'Bash', pattern: 'rm -rf marker.txt', action: 'allow', specialist: 'worker' })));
    await sessionOf(h, c.childId).send('go again'); await h.drain(c.childId);
    expect(asks).toHaveLength(1);   // remembered in memory too, no second question
    const rootAsk = firstAsk(h); const rootSend = sessionOf(h, 'root-1').send('go');
    h.respondPermission(await rootAsk, { decision: { behavior: 'deny' } }); await rootSend;
    expect(asks).toHaveLength(2);   // the chat itself still asks

    // scope: invisible to the chat and to other kinds of helper; survives a restart; checked directly through the decider
    const F = path.join(t.root, 'project-f'); fs.mkdirSync(F);
    const disk = new PermissionStore(new NativeHome(t.root));
    const memory = { rulesFor: async () => [] as any[], remember: (cwd: string, r: PermissionRule) => disk.remember(cwd, r), remove: async () => false, removeProject: async () => false };
    const s = t.make({ perms: memory }); await s.create({ sessionId: 'root-1', cwd: F, binding: BINDING });
    (s as any).rememberRule('root-1', F, { tool: 'Bash', pattern: 'rm -rf marker.txt', action: 'allow', match: 'exact', specialist: 'worker' });
    const verdict = (host: any, scope?: string) => host.buildDecide('root-1', F, [], scope ? { specialistScope: scope } : undefined)('Bash', 'rm -rf marker.txt').then((d: any) => d.action);
    expect([await verdict(s, 'worker'), await verdict(s, 'code-reviewer'), await verdict(s)]).toEqual(['allow', 'ask', 'ask']);
    await vi.waitFor(async () => expect((await disk.rulesFor(F)).some((r) => r.specialist === 'worker')).toBe(true));
    const restarted = t.make({ perms: disk });
    expect([await verdict(restarted, 'worker'), await verdict(restarted, 'code-reviewer'), await verdict(restarted)]).toEqual(['allow', 'ask', 'ask']);
  });

  it('closing a chat closes its helpers and gives back their models; a finished helper leaves nothing behind but its saved record', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const h = await parent({ store });
    const released: string[] = []; h.setModelReleasedHandler((id) => released.push(id));
    const { childId } = await mint(h);
    expect(h.sessionsForModel('m').sort()).toEqual([childId, 'root-1'].sort());
    const ran = await h.spawnSpecialist('root-1', { specialist: EXPLORER, prompt: 'find it', description: 'find it', workDir: t.root, parentToolCallId: 'tc-2', token: { parentId: 'root-1', writer: false } } as any);
    expect(ran.report).toContain('Hi there');
    expect(h.isNative(ran.childId)).toBe(false);
    expect((h as any).childrenOf.get('root-1')?.has(ran.childId)).toBeFalsy();
    expect((await store.listAsync({ includeChildren: true })).filter((r) => r.sessionId === ran.childId)).toHaveLength(1);
    await h.destroy('root-1');
    expect(h.isNative(childId)).toBe(false);
    expect(h.sessionsForModel('m')).toEqual([]); expect(released).toEqual(['m']);
    await expect(h.resume(childId, t.root)).resolves.toBe(false);   // helpers re-enter only through their own resume

    // WHY a host with no saved-delegation record: the run must still finish, report and clean up, with nothing left live
    const bare = await parent({ home: false });
    const done = await bare.spawnSpecialist('root-1', { specialist: EXPLORER, prompt: 'find it', description: 'find it', workDir: t.root, parentToolCallId: 'tc-9', token: { parentId: 'root-1', writer: false } } as any);
    expect(done.report).toContain('Hi there');
    expect((bare as any).live.has(done.childId)).toBe(false); expect(bare.isNative(done.childId)).toBe(false);
  });
});

describe('how many helpers, and Stop', () => {
  const t = withRig();

  it('helper slots: capped per chat, independent between chats, released back, one writer at a time, readers never take the writer slot', async () => {
    const h = t.make();
    const fill = (p: string) => { const tokens: any[] = []; for (;;) { const r = h.reserveSpecialist(p, { writer: false }); if (!r.ok) return { tokens, last: r }; tokens.push(r.token); } };
    const a = fill('A');
    expect(a.tokens).toHaveLength(HOSTED_MAX_CONCURRENT_SPECIALISTS);
    expect(a.last).toEqual({ ok: false, reason: 'at-capacity', max: HOSTED_MAX_CONCURRENT_SPECIALISTS });
    expect(h.reserveSpecialist('B', { writer: false }).ok).toBe(true);   // B is untouched by A being full
    h.releaseReservation(a.tokens.pop());
    const again = h.reserveSpecialist('A', { writer: false }); expect(again.ok).toBe(true);
    for (const tok of [...a.tokens, ...(again.ok ? [again.token] : [])]) h.releaseReservation(tok);
    expect((h as any).specialistSlots.has('A')).toBe(false);
    expect(() => h.releaseReservation({ parentId: 'never-reserved', writer: false })).not.toThrow();
    const w1 = h.reserveSpecialist('P', { writer: true }); const w2 = h.reserveSpecialist('P', { writer: true });
    expect([w1.ok, w2]).toEqual([true, { ok: false, reason: 'writer-busy' }]);
    expect(h.reserveSpecialist('Q', { writer: true }).ok).toBe(true);   // another chat has its own writer slot
    if (w1.ok) h.releaseReservation(w1.token);
    expect(h.reserveSpecialist('P', { writer: true }).ok).toBe(true);   // released even though no child was ever bound
  });

  it('Stop reaches a helper working for the chat but not a background one; a takeover marks running helpers interrupted without undoing finished ones', async () => {
    const h = t.make({ model: delayedFactory, home: true }); await open(h, t.root, 'root-1');
    const mint = (id: string, background: boolean, status: string, over: any = {}) => h.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: id } as any)
      .then(async ({ childId, title }) => { await seedRecord(h, t.root, 'root-1', { childId, parentToolCallId: id, title, background, status: status as any, delivered: false, ...over }); return childId; });
    // foreground helper: Stop interrupts it
    const fg = await h.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'fg' } as any);
    const fgEvents: any[] = []; sessionOf(h, fg.childId).on('transcript-event', (e: any) => fgEvents.push(e));
    const fgTurn = sessionOf(h, fg.childId).send('go'); await waitForTurnInFlight(h, fg.childId);
    h.interrupt('root-1'); await fgTurn;
    expect(fgEvents.some((e) => e.type === 'user-interrupt')).toBe(true); expect(fgEvents.some((e) => e.type === 'turn-complete')).toBe(false);
    await h.destroy(fg.childId);

    // background helper keeps working through Stop
    const bg = await mint('bg', true, 'running', { endedAt: undefined });
    const bgEvents: any[] = []; sessionOf(h, bg).on('transcript-event', (e: any) => bgEvents.push(e));
    const bgTurn = sessionOf(h, bg).send('go'); await waitForTurnInFlight(h, bg);
    h.interrupt('root-1');
    expect(bgEvents.some((e) => e.type === 'user-interrupt')).toBe(false); expect(h.isNative(bg)).toBe(true);
    await bgTurn;
    expect(rowOf(h, t.root, 'root-1', bg).status).toBe('running');

    // takeover: the running helper is closed and its row says interrupted; a finished one is never overwritten
    const done = await mint('done', true, 'completed', { rawReport: 'the real, already-finished report' });
    await h.quiesce('root-1');
    expect(h.isNative(bg)).toBe(false);
    await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', bg).status).toBe('interrupted'));
    expect(rowOf(h, t.root, 'root-1', done)).toMatchObject({ status: 'completed', rawReport: 'the real, already-finished report' });
    expect((await ledgerOf(h).claimUndelivered(t.root, 'root-1'))?.childId).toBe(done);
  });

  it('interrupting a helper by task id does not overwrite one that already finished', async () => {
    const h = t.make({ home: true }); await open(h, t.root, 'root-1');
    const { childId } = await h.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-1' } as any);
    await seedRecord(h, t.root, 'root-1', { childId, title: 'Race', rawReport: 'the real, already-finished report' });
    const guarded = vi.spyOn(ledgerOf(h), 'updateUnlessCompleted');
    expect(h.interruptSpecialist('root-1', childId).status).toBe('ok');
    expect(guarded).toHaveBeenCalledTimes(1);
    await Promise.allSettled(guarded.mock.results.map((r) => r.value));
    expect(rowOf(h, t.root, 'root-1', childId).status).toBe('completed');
    expect((await ledgerOf(h).claimUndelivered(t.root, 'root-1'))?.childId).toBe(childId);
  });
});

describe('steering, resuming and reporting back', () => {
  const t = withRig();
  /** A chat with one helper that has a saved "running" row; `live` keeps the helper open. */
  async function hired(o: Parameters<typeof t.make>[0] = {}, live = true) {
    const h = t.make({ home: true, ...o }); await open(h, t.root, 'root-1');
    const { childId, title } = await h.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-1' } as any);
    await seedRecord(h, t.root, 'root-1', { childId, title, background: false, status: 'running', endedAt: undefined, rawReport: undefined });
    if (!live) await h.destroy(childId);
    return { h, childId, title };
  }
  const slotFor = (h: any) => { const r = h.reserveSpecialist('root-1', { writer: false }); if (!r.ok) throw new Error('no slot'); return r.token; };
  const resume = (h: any, childId: string, prompt = 'continue the investigation', background = false) =>
    h.resumeSpecialist('root-1', { childId, prompt, background, parentToolCallId: 'tc-2', reservation: slotFor(h) });
  const brief = (h: any, childId: string) => (h as any).store.readEvents(childId, t.root).filter((e: any) => e.type === 'user-message').at(-1)?.data.text as string;
  const run = (h: any, childId: string, title: string) => h.delegations.runDelegation('root-1', childId, title,
    { specialist: EXPLORER, prompt: 'find the config loader', workDir: t.root, parentToolCallId: 'tc-1', description: EXPLORER.description, token: slotFor(h) }, slotFor(h));

  it('a note posted between runs is kept and handed to the helper at the start of its next run, exactly once, and a finishing run does not erase it', async () => {
    const { h, childId } = await hired({}, true);
    // WHY live first: a note is "missed" only when the helper is between runs on the row but its session is still open
    expect(h.steerSpecialist('root-1', childId, 'focus on auth.ts instead').status).toBe('ok');
    await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', childId).missedSteers).toEqual(['focus on auth.ts instead']));
    await h.destroy(childId);
    expect((await resume(h, childId)).status).toBe('ok');
    expect(brief(h, childId)).toContain('<steer>\nfocus on auth.ts instead\n</steer>');
    expect(brief(h, childId)).toContain('continue the investigation');
    expect(rowOf(h, t.root, 'root-1', childId).missedSteers).toEqual([]);

    // a completion write landing after a recorded miss must keep that miss
    const second = await hired({}, true);
    second.h.steerSpecialist('root-1', second.childId, 'steer-2');
    await vi.waitFor(() => expect(rowOf(second.h, t.root, 'root-1', second.childId).missedSteers).toEqual(['steer-2']));
    await run(second.h, second.childId, second.title);
    expect(rowOf(second.h, t.root, 'root-1', second.childId)).toMatchObject({ status: 'completed', missedSteers: ['steer-2'] });
  });

  it('a save that fails partway never loses a note: either both status and note are kept or neither moves', async () => {
    // (1) completion write fails on its second save
    const a = await hired();
    vi.spyOn(sessionOf(a.h, a.childId), 'drainUnappliedSteers').mockReturnValue(['focus on auth.ts instead']);
    const home = ledgerOf(a.h).home as NativeHome; const real = home.mutateJson.bind(home); let call = 0;
    const flaky = (n: number) => vi.spyOn(home, 'mutateJson').mockImplementation((async (...args: any[]) => {
      if (String(args[0]).includes('root-1.delegations.json') && ++call === n) throw new Error('simulated ledger write failure');
      return (real as any)(...args);
    }) as any);
    const spy = flaky(2);
    await run(a.h, a.childId, a.title); spy.mockRestore();
    const rowA = rowOf(a.h, t.root, 'root-1', a.childId);
    if (rowA.status === 'completed') expect(rowA.missedSteers).toContain('focus on auth.ts instead');
    else expect(rowA).toMatchObject({ status: 'running', missedSteers: [] });

    // (2) the resume's own status-flip write fails: the taken note is still on the row
    const b = await hired({}, true);
    b.h.steerSpecialist('root-1', b.childId, 'focus on auth.ts instead');
    await vi.waitFor(() => expect(rowOf(b.h, t.root, 'root-1', b.childId).missedSteers).toHaveLength(1));
    await b.h.destroy(b.childId);
    const home2 = ledgerOf(b.h).home as NativeHome; const real2 = home2.mutateJson.bind(home2); call = 0;
    const spy2 = vi.spyOn(home2, 'mutateJson').mockImplementation((async (...args: any[]) => {
      if (String(args[0]).includes('root-1.delegations.json') && ++call === 2) throw new Error('simulated ledger write failure (resume status flip)');
      return (real2 as any)(...args);
    }) as any);
    let failed: unknown = null;
    try { await resume(b.h, b.childId); } catch (err) { failed = err; }
    spy2.mockRestore();
    const rowB = rowOf(b.h, t.root, 'root-1', b.childId);
    expect(rowB.status).toBe('running');
    expect(rowB.missedSteers).toEqual(failed ? ['focus on auth.ts instead'] : []);
  });

  it('a note arriving while a resume clears the list is neither lost nor delivered twice', async () => {
    const { h, childId } = await hired({}, false);
    const take = DelegationLedger.prototype.takeMissedSteers; let injectedOnce = false;
    const spy = vi.spyOn(DelegationLedger.prototype, 'takeMissedSteers').mockImplementation(async function (this: DelegationLedger, ...args: Parameters<DelegationLedger['takeMissedSteers']>) {
      const [pCwd, pId, cId, patch] = args;
      if (!injectedOnce && cId === childId && (patch as any)?.status === 'running') { injectedOnce = true; await this.appendMissedSteers(pCwd, pId, cId, ['a fresh steer landing mid-resume']); }
      return take.apply(this, args);
    });
    expect((await resume(h, childId)).status).toBe('ok'); spy.mockRestore();
    const inPrompt = brief(h, childId).includes('a fresh steer landing mid-resume') ? 1 : 0;
    const inLedger = (rowOf(h, t.root, 'root-1', childId).missedSteers ?? []).filter((s: string) => s === 'a fresh steer landing mid-resume').length;
    expect(inPrompt + inLedger).toBe(1);
  });

  it.each(['before', 'after'] as const)('a resume whose note-take is rejected %s committing keeps every note for one later run', async (failure) => {
    const { h, childId } = await hired({}, false);
    await ledgerOf(h).update(t.root, 'root-1', childId, { status: 'completed', delivered: true, missedSteers: ['SAVED STEER'] });
    const home = ledgerOf(h).home as NativeHome; const real = home.mutateJson.bind(home); let once = false;
    const storage = vi.spyOn(home, 'mutateJson').mockImplementation((async (...args: any[]) => {
      if (!once && String(args[0]).endsWith('.delegations.json')) {
        once = true;
        if (failure === 'after') { await (real as any)(...args); await ledgerOf(h).appendMissedSteers(t.root, 'root-1', childId, ['CONCURRENT STEER']); }
        throw new Error('resume take acknowledgement failed');
      }
      return (real as any)(...args);
    }) as any);
    const token = slotFor(h);
    await expect(h.resumeSpecialist('root-1', { childId, prompt: 'retry later', background: false, parentToolCallId: 'tc-r', reservation: token } as any)).rejects.toThrow();
    expect(h.isNative(childId)).toBe(false); storage.mockRestore();
    await ledgerOf(h).appendMissedSteers(t.root, 'root-1', childId, ['LATER STEER']);
    expect(rowOf(h, t.root, 'root-1', childId).missedSteers).toEqual(failure === 'after' ? ['SAVED STEER', 'CONCURRENT STEER', 'LATER STEER'] : ['SAVED STEER', 'LATER STEER']);
    expect(await h.resumeSpecialist('root-1', { childId, prompt: 'now continue', background: false, parentToolCallId: 'tc-s', reservation: token } as any)).toMatchObject({ status: 'ok' });
    const text = brief(h, childId);
    for (const note of failure === 'after' ? ['SAVED STEER', 'LATER STEER', 'CONCURRENT STEER'] : ['SAVED STEER', 'LATER STEER']) expect(text.split(note)).toHaveLength(2);
    expect(rowOf(h, t.root, 'root-1', childId).missedSteers).toEqual([]);
  });

  it('a background helper that finishes delivers its OWN report on each run, and a resumed interrupted one is listed as running until its report lands', async () => {
    let calls = 0;
    const { h, childId } = await (async () => {
      const h = t.make({ home: true, model: async () => { calls++; return calls === 1 ? textModel('FIRST REPORT') : calls === 3 ? textModel('SECOND REPORT') : factory(); } });
      await open(h, t.root, 'root-1'); return { h, childId: '' };
    })();
    const events = record(h);
    const first = await h.spawnSpecialistBackground('root-1', { specialist: EXPLORER, prompt: 'find the config loader', workDir: t.root, parentToolCallId: 'tc-1', token: slotFor(h), description: EXPLORER.description } as any);
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    expect(injected(events)[0].data.text).toContain('FIRST REPORT');
    await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', first.childId).delivered).toBe(true));
    expect(rowOf(h, t.root, 'root-1', first.childId).injectionAttempted).toBe(true);
    expect((await resume(h, first.childId, 'check edge cases', true)).status).toBe('ok-background');
    await vi.waitFor(() => expect(injected(events)).toHaveLength(2));
    expect(injected(events)[1].data.text).toContain('SECOND REPORT'); expect(injected(events)[1].data.text).not.toContain('FIRST REPORT');
    await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', first.childId).delivered).toBe(true));
    expect(rowOf(h, t.root, 'root-1', first.childId)).toMatchObject({ runNumber: 2 });
    expect(rowOf(h, t.root, 'root-1', first.childId).rawReport).toContain('SECOND REPORT');
    await entryOf(h, 'root-1')?.running;
    void childId;
  });

  it('a helper that dies tells the chat so; and a report that may or may not have been saved is held, then delivered once when storage recovers', async () => {
    const dying = t.make({ home: true, model: (() => { let n = 0; return async () => { if (++n === 1) throw new Error('scripted specialist crash'); return factory(); }; })() });
    await open(dying, t.root, 'root-1'); const dEvents = record(dying);
    const died = await dying.spawnSpecialistBackground('root-1', { specialist: EXPLORER, prompt: 'x', workDir: t.root, parentToolCallId: 'tc-1', token: slotFor(dying), description: EXPLORER.description } as any);
    await vi.waitFor(() => expect(injected(dEvents)).toHaveLength(1));
    expect(injected(dEvents)[0].data.text).toContain('scripted specialist crash');
    expect(rowOf(dying, t.root, 'root-1', died.childId).status).toBe('failed');
    await vi.waitFor(() => expect(rowOf(dying, t.root, 'root-1', died.childId).delivered).toBe(true));

    // already-delivered / already-attempted rows are never delivered again
    for (const marker of ['delivered', 'injectionAttempted'] as const) {
      const h = t.make({ home: true }); await open(h, t.root, `m-${marker}`);
      const rec = { childId: `ret-${marker}`, title: 'Retained', rawReport: 'ALREADY ATTEMPTED', [marker]: true } as any;
      const events = record(h);
      await seedRecord(h, t.root, `m-${marker}`, { ...rec, delivered: marker === 'delivered', injectionAttempted: marker === 'injectionAttempted' });
      (h as any).deliveries.stashFallbackIfParentAlive(`m-${marker}`, rec.childId, { ...rec, parentToolCallId: 'tc' });
      (h as any).deliveries.queueDelivery(`m-${marker}`); await entryOf(h, `m-${marker}`).running;
      expect(injected(events)).toHaveLength(0); expect((h as any).deliveries.inMemoryFallback.has(rec.childId)).toBe(false);
    }

    // unknown outcome: write acknowledgement fails (committed or not), the read-back is unavailable, then recovers
    for (const [committed, failed] of [[false, false], [true, false], [false, true], [true, true]] as const) {
      let calls = 0; const sid = `u-${committed}-${failed}`;
      const h = t.make({ home: true, model: async () => { if (++calls === 1) { if (failed) throw new Error('ACTUAL CHILD FAILURE'); return textModel('ACTUAL CHILD REPORT'); } return factory(); } });
      await open(h, t.root, sid);
      const ledger = ledgerOf(h) as DelegationLedger; let unreadable = false;
      const o = { upd: ledger.updateIfRunning.bind(ledger), comp: ledger.update.bind(ledger), list: ledger.listFor.bind(ledger), claim: ledger.claimUndelivered.bind(ledger) };
      vi.spyOn(ledger, 'claimUndelivered').mockImplementation(async (...a) => { if (unreadable) throw new Error('storage unavailable'); return o.claim(...a); });
      vi.spyOn(ledger, 'update').mockImplementation(async (...a) => { if (a[3].status === 'completed') { if (committed) await o.comp(...a); unreadable = true; throw new Error('ack failed'); } return o.comp(...a); });
      vi.spyOn(ledger, 'updateIfRunning').mockImplementation(async (...a) => { if (a[3].status === (failed ? 'failed' : 'completed')) { if (committed) await o.upd(...a); unreadable = true; throw new Error('ack failed'); } return o.upd(...a); });
      vi.spyOn(ledger, 'listFor').mockImplementation((...a) => { if (unreadable) throw Object.assign(new Error('readback unavailable'), { code: 'EIO' }); return o.list(...a); });
      const queued = vi.spyOn((h as any).deliveries, 'queueDelivery').mockImplementation(() => {});
      const events = record(h);
      const { childId } = await h.spawnSpecialistBackground(sid, { specialist: EXPLORER, prompt: 'inspect', workDir: t.root, parentToolCallId: 'tc-u', token: { parentId: sid, writer: false }, description: EXPLORER.description } as any);
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());
      expect((h as any).deliveries.inMemoryFallback.has(childId)).toBe(true);
      queued.mockRestore(); (h as any).deliveries.queueDelivery(sid); await entryOf(h, sid).running;
      expect(injected(events)).toHaveLength(0);   // not delivered while storage cannot confirm
      unreadable = false; (h as any).deliveries.queueDelivery(sid); await entryOf(h, sid).running;
      expect(injected(events)).toHaveLength(1);
      expect(injected(events)[0].data.text).toContain(failed ? 'ACTUAL CHILD FAILURE' : 'ACTUAL CHILD REPORT');
      (h as any).deliveries.queueDelivery(sid); await entryOf(h, sid).running;
      expect(injected(events)).toHaveLength(1);   // settle: no duplicate
      expect((h as any).deliveries.inMemoryFallback.has(childId)).toBe(false);
      vi.restoreAllMocks();
    }
  });

  describe('a helper file that changed since it was hired', () => {
    let projectDir: string;
    beforeEach(() => { projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-resume-fp-')); });
    afterEach(() => fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
    const writeHelper = () => {
      const dir = path.join(projectDir, '.claude', 'agents'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'doc-helper.md'), '---\nname: Doc Helper\ndescription: A project-defined helper.\ntools: [Read]\n---\nHelp with reading files.\n');
    };
    // WHY a real file: its fingerprint must be the real content hash the loader stamps, never a string that could agree with a broken loader.
    it.each([
      ['a changed file is refused and never resumed', 'aaaaaaaaaaaa', 'file', 'definition-changed'],
      ['an unchanged file resumes', 'same', 'file', 'ok'],
      ['a hire from before fingerprints resumes', undefined, 'file', 'ok'],
      ['a built-in (nothing on disk) resumes even against a recorded fingerprint', 'aaaaaaaaaaaa', 'builtin', 'ok'],
    ] as const)('%s', async (_name, recorded, kind, expected) => {
      if (kind === 'file') writeHelper();
      const catalog = new SpecialistCatalog({ claudeUserDir: null });
      const home = new NativeHome(projectDir);
      const h = new (await import('../src/main/harness/native-session-host')).NativeSessionHost(new SessionStore(home), factory, async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null,
        undefined, undefined, undefined, undefined, undefined, undefined, home, catalog);
      await h.create({ sessionId: 'root-1', cwd: projectDir, binding: BINDING });
      try {
        const spec = kind === 'file' ? catalog.roster(projectDir).list().find((d) => d.fingerprint)! : catalog.roster(projectDir).resolve('explorer')!;
        expect(Boolean(spec.fingerprint)).toBe(kind === 'file');
        const { childId, title } = await h.createChild('root-1', { specialist: spec, prompt: 'p', workDir: projectDir, parentToolCallId: 'tc-1' } as any);
        const fingerprint = recorded === 'same' ? spec.fingerprint : recorded;
        await (h as any).ledger.recordStart(projectDir, 'root-1', { childId, parentToolCallId: 'tc-1', agentType: spec.id, title, workDir: projectDir, description: spec.description,
          background: false, status: 'running', startedAt: Date.now(), delivered: false, owner: OWNER, missedSteers: [], definitionFingerprint: fingerprint });
        await h.destroy(childId);
        const reservation = h.reserveSpecialist('root-1', { writer: false }); if (!reservation.ok) throw new Error('no slot');
        const result = await h.resumeSpecialist('root-1', { childId, prompt: 'continue the investigation', background: false, parentToolCallId: 'tc-2', reservation: reservation.token } as any);
        const delivered = (h as any).store.readEvents(childId, projectDir).some((e: any) => e.type === 'user-message' && String(e.data?.text ?? '').includes('continue the investigation'));
        expect(result.status).toBe(expected);
        expect(delivered).toBe(expected === 'ok');
        if (expected !== 'ok') expect(h.isNative(childId)).toBe(false);
        // a fresh hire records which version was consented to
        if (kind === 'file' && recorded === 'same') {
          const hired = await h.spawnSpecialist('root-1', { specialist: spec, prompt: 'find', workDir: projectDir, parentToolCallId: 'tc-3', token: { parentId: 'root-1', writer: false }, description: spec.description } as any);
          expect((h as any).ledger.listFor(projectDir, 'root-1').find((r: any) => r.childId === hired.childId).definitionFingerprint).toBe(spec.fingerprint);
        }
      } finally { await h.destroyAll(); }
    });
  });
});

describe('what the person and the model are told about helpers', () => {
  const t = withRig();
  const exp = async (o: Parameters<typeof t.make>[0] = {}) => { const h = t.make({ home: true, ...o }); await open(h, t.root, 'root-1'); return h; };
  const status = (h: any): string | null => h.delegations.buildSpecialistStatus('root-1', t.root);

  it('the run feed shows each helper without delivery bookkeeping, and user steer/stop are validated and recorded with who sent them', async () => {
    const h = await exp({ model: delayedFactory });
    const feed: any[] = []; h.on('specialists-event', (e) => feed.push(e));
    const bg = await h.spawnSpecialistBackground('root-1', { specialist: EXPLORER, prompt: 'x', workDir: t.root, parentToolCallId: 'tc-1', token: { parentId: 'root-1', writer: false }, description: EXPLORER.description,
      model: { label: 'anthropic/claude-opus-5', via: 'named', fallback: false } } as any);
    expect(feed[0]).toMatchObject({ kind: 'run', sessionId: 'root-1', run: { childId: bg.childId, status: 'running', agentType: EXPLORER.id } });
    for (const f of ['delivered', 'injectionAttempted', 'claimedBy', 'claimedAt', 'owner', 'missedSteers', 'rawReport', 'reportPath']) expect(feed[0].run).not.toHaveProperty(f);
    expect(feed.find((e) => e.run.childId === bg.childId).run.model).toEqual({ label: 'anthropic/claude-opus-5', via: 'named', fallback: false });
    expect(rowOf(h, t.root, 'root-1', bg.childId).model).toEqual({ label: 'anthropic/claude-opus-5', via: 'named', fallback: false });
    await h.destroyAll();

    const h2 = await exp({ model: delayedFactory });
    const a = await h2.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-1' } as any);
    await seedRecord(h2, t.root, 'root-1', { childId: a.childId, title: 'The Explorer', background: false, status: 'running', endedAt: undefined, rawReport: undefined });
    // the person's note: validated (empty, too long, someone else's helper), never clamped
    for (const bad of ['   ', 'a'.repeat(SPECIALIST_NOTE_MAX_CHARS + 1)]) expect(h2.steerFromUser('root-1', a.childId, bad)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(h2.steerFromUser('root-1', 'not-a-real-child', 'hello')).toMatchObject({ ok: false });
    expect(rowOf(h2, t.root, 'root-1', a.childId).notes ?? []).toEqual([]);
    // live steer: one write on the row, note carries who sent it, helper receives it; parked steer: also kept for the next run
    const turn = sessionOf(h2, a.childId).send('go'); await waitForTurnInFlight(h2, a.childId);
    const runEvents: any[] = []; h2.on('specialists-event', (e) => runEvents.push(e));
    expect(h2.steerFromUser('root-1', a.childId, 'focus on auth.ts instead')).toEqual({ ok: true });
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'root-1', a.childId).notes?.length).toBe(1));
    expect(rowOf(h2, t.root, 'root-1', a.childId)).toMatchObject({ notes: [{ text: 'focus on auth.ts instead', from: 'user' }], missedSteers: [] });
    // WHY waitFor (2026-12-19): the note is on disk when the row shows it, but the run event is emitted a moment
    // later (the ledger tells its listener only after the write call returns). Reading the feed the instant the
    // row changed saw it empty under load. Wait for the event itself; the exact count still catches a duplicate.
    await vi.waitFor(() => expect(runEvents.filter((e) => e.run.childId === a.childId)).toHaveLength(1));
    await turn;
    // an over-cap assistant steer reaches the helper in full but is kept short (and marked) on the row; an under-cap one is kept as written
    const postSteer = vi.spyOn(sessionOf(h2, a.childId), 'postSteer');
    const again = sessionOf(h2, a.childId).send('go again'); await waitForTurnInFlight(h2, a.childId);
    const long = 'x'.repeat(SPECIALIST_NOTE_MAX_CHARS + 500);
    expect(h2.steerSpecialist('root-1', a.childId, long, 'assistant').status).toBe('ok');
    expect(h2.steerSpecialist('root-1', a.childId, 'short and sweet', 'assistant').status).toBe('ok');
    expect(postSteer.mock.calls[0][0]).toHaveLength(long.length);
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'root-1', a.childId).notes).toHaveLength(3));
    // WHY by content, not position: the two notes are saved by separate writes that may land in either order.
    const later = rowOf(h2, t.root, 'root-1', a.childId).notes.slice(1).map((n: any) => n.text);
    const kept = later.find((x: string) => x !== 'short and sweet');
    expect(later).toContain('short and sweet');
    expect(kept.length).toBeLessThanOrEqual(SPECIALIST_NOTE_MAX_CHARS); expect(kept).not.toBe(long); expect(kept.startsWith('x'.repeat(100))).toBe(true);
    await again;
    // a helper that is not live parks the note; stop mapping
    await h2.destroy(a.childId);
    expect(h2.interruptFromUser('root-1', 'not-a-real-child')).toMatchObject({ ok: false });
    expect(h2.interruptFromUser('root-1', a.childId)).toMatchObject({ ok: false });   // already finished
    const live = await h2.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-2' } as any);
    await seedRecord(h2, t.root, 'root-1', { childId: live.childId, title: 'Live', background: false, status: 'running', endedAt: undefined });
    expect(h2.interruptFromUser('root-1', live.childId)).toEqual({ ok: true });
    expect(h2.steerSpecialist('root-1', live.childId, 'parked note', 'assistant').status).toBe('ok');
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'root-1', live.childId).notes?.some((n: any) => n.text === 'parked note')).toBe(true));
  });

  it('the status block names running and not-yet-reported helpers, skips delivered ones, and is absent when nothing was delegated', async () => {
    const h = await exp();
    expect(status(h)).toBeNull();
    await seedRecord(h, t.root, 'root-1', { childId: 'run', title: 'Nadia', agentType: 'explorer', status: 'running', endedAt: undefined });
    await seedRecord(h, t.root, 'root-1', { childId: 'fin', title: 'Otis', agentType: 'researcher' });
    await seedRecord(h, t.root, 'root-1', { childId: 'del', title: 'Priya', agentType: 'writer', delivered: true });
    await seedRecord(h, t.root, 'root-1', { childId: 'stale', title: 'Stella', status: 'running', endedAt: undefined, stale: true } as any);
    await seedRecord(h, t.root, 'root-1', { childId: 'bad', title: 'Fiona', agentType: 'debugger', status: 'failed', failureText: 'ENOENT: no such file' } as any);
    await seedRecord(h, t.root, 'root-1', { childId: 'int', title: 'Greg', agentType: 'writer', status: 'interrupted' });
    const text = status(h)!; const lines = text.split('\n');
    expect(text).toContain('Nadia'); expect(text).toContain('Otis'); expect(text).not.toContain('Priya');
    expect(lines.find((l) => l.startsWith('Nadia'))).not.toMatch(/step \d/);    // no invented step count
    expect(lines.find((l) => l.startsWith('Stella'))).toMatch(/at least/);       // a floor, not a measurement
    const failed = lines.find((l) => l.startsWith('Fiona'))!; const interrupted = lines.find((l) => l.startsWith('Greg'))!;
    expect(failed).toContain('ENOENT'); expect(failed).toMatch(/pending/); expect(failed).not.toMatch(/no report/);
    expect(interrupted).toMatch(/no report/); expect(interrupted).not.toMatch(/pending/);
  });

  it('a report too large to inline is saved where only this chat\'s own files can be read, and other transcripts stay outside', async () => {
    const h = await exp();
    const home = new NativeHome(t.root); const slug = nativeStoreSlug(t.root);
    const roots: string[] = sessionOf(h, 'root-1').opts.internalReadRoots;
    expect(roots).toEqual([path.join(home.root, 'sessions', slug, 'specialist-reports')]);
    const { RAW_REPORT_CAP_CHARS } = await import('../src/main/harness/specialists/delegation-ledger');
    const spill = home.writeSessionArtifact(slug, path.join('specialist-reports', 'child-x.report.md'), 'x'.repeat(RAW_REPORT_CAP_CHARS + 5_000));
    const { checkPathGuard } = await import('../src/main/harness/tools/guards');
    expect(checkPathGuard(spill, t.root, roots).kind).toBe('ok');
    expect(checkPathGuard(path.join(home.root, 'sessions', slug, 'some-other-session-id.jsonl'), path.join(os.tmpdir(), 'elsewhere-cwd'), roots).kind).toBe('external');
  });

  it('the model catalog reaches the chat (and ModelSearch finds real matches); chosen helper models are validated, saved, readable and clearable', async () => {
    const CATALOG: CatalogModel[] = [{ id: 'anthropic/claude-opus-5', providerId: 'openrouter', label: 'Claude Opus 5', pricing: { in: 15, out: 75 }, contextLength: 200_000 }];
    const h = await exp({ services: { modelCatalog: async () => CATALOG } });
    const services = sessionOf(h, 'root-1').opts.toolServices;
    expect(await services.models.catalog()).toEqual(CATALOG);
    const result = await ModelSearchTool.execute({ query: 'claude' } as any, { sessionId: 'root-1', cwd: t.root, signal: new AbortController().signal, readRegistry: new Map(), todos: [], services } as any);
    expect(result.isError).toBeUndefined(); expect(result.text).toContain('anthropic/claude-opus-5');
    const bare = await exp(); expect(await sessionOf(bare, 'root-1').opts.toolServices.models.catalog()).toBeNull();

    const picks = t.make({ home: true, services: { modelCatalog: async () => [{ id: 'claude-opus-5', providerId: 'anthropic', label: 'Claude Opus 5' }] as CatalogModel[] } });
    expect(await picks.setDelegatedModel('budget', { providerId: 'openrouter', modelId: 'ghost-model' })).toMatchObject({ ok: false });
    expect((await picks.getDelegatedModels()).budget).toBeNull();
    expect(await picks.setDelegatedModel('frontier', { providerId: 'anthropic', modelId: 'claude-opus-5' })).toEqual({ ok: true });
    expect((await picks.getDelegatedModels()).frontier).toEqual({ providerId: 'anthropic', modelId: 'claude-opus-5', label: 'Claude Opus 5' });
    expect(await picks.setDelegatedModel('frontier', null)).toEqual({ ok: true });
    expect((await picks.getDelegatedModels()).frontier).toBeNull();
    await expect(t.make().getDelegatedModels()).resolves.toEqual({ budget: null, frontier: null });   // no home: nothing designated, no throw
  });

  it('a reopened chat replays every saved helper run (beyond one process\'s spawn budget too), and unknown chats have none', async () => {
    const h = await exp();
    const total = SPECIALIST_SPAWN_BUDGET_PER_SESSION + 5;
    for (let i = 0; i < total; i++) await seedRecord(h, t.root, 'root-1', { childId: `child-${i}`, title: `T${i}`, status: i === 0 ? 'completed' : 'running', delivered: i === 0 });
    const runs = h.specialistRunsFor('root-1');
    expect(runs).toHaveLength(total); expect(runs.some((r) => r.childId === `child-${total - 1}`)).toBe(true);
    expect((runs[0] as any).owner).toBeUndefined(); expect((runs[0] as any).claimedBy).toBeUndefined();
    expect(h.specialistRunsFor('does-not-exist')).toEqual([]);
  });
});

describe('reopening a chat that has helpers', () => {
  const t = withRig();
  const home = () => new NativeHome(t.root);
  const boot = (store: SessionStore, model: any = factory) => t.make({ store, home: true, model });
  const seeded = async (over: Partial<DelegationRecord> = {}) => {
    const store = new SessionStore(home()); const h = boot(store);
    await open(h, t.root, 'root-1');
    await seedRecord(h, t.root, 'root-1', { childId: 'child-old', title: 'Nadia', rawReport: 'REPORT-OLD-TOKEN', ...over });
    await h.destroy('root-1');
    return store;
  };

  it('helpers that died with the old app are marked interrupted, a still-owned one is left alone', async () => {
    const store = new SessionStore(home()); const h = boot(store); await open(h, t.root, 'root-1');
    await seedRecord(h, t.root, 'root-1', { childId: 'dead', status: 'running', endedAt: undefined, owner: { pid: deadPid(), instanceId: 'dead-instance' } });
    await seedRecord(h, t.root, 'root-1', { childId: 'alive', status: 'running', endedAt: undefined });
    await h.destroy('root-1');
    const h2 = boot(store);
    expect(await h2.resume('root-1', t.root)).toBe(true);
    expect(rowOf(h2, t.root, 'root-1', 'dead')).toMatchObject({ status: 'interrupted', endedAt: expect.anything() });
    expect(rowOf(h2, t.root, 'root-1', 'alive').status).toBe('running');
  });

  it('a chat whose saved transcript cannot be read at that moment still marks the dead app\'s helpers interrupted, and queues no report', async () => {
    const store = new SessionStore(home()); const h = boot(store); await open(h, t.root, 'root-1');
    await seedRecord(h, t.root, 'root-1', { childId: 'dead', status: 'running', endedAt: undefined, owner: { pid: deadPid(), instanceId: 'dead-instance' } });
    await seedRecord(h, t.root, 'root-1', { childId: 'ready', status: 'completed', delivered: false });
    await h.destroy('root-1');
    const h2 = boot(store);
    // WHY a stand-in failure: at machine load 76-140 the real transcript read threw a busy-file error after its retries, and the
    // whole restart cleanup was skipped. The cleanup needs no transcript, so it must still happen.
    // Only the restart cleanup's own read fails (opening the chat reads the same file first and succeeded in the real failure).
    const realRead = store.readEventsAsync.bind(store);
    vi.spyOn(store, 'readEventsAsync').mockImplementation((...a) =>
      new Error().stack!.includes('ParentDeliveries.reconcile') ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : realRead(...a));
    const queued = vi.spyOn((h2 as any).deliveries, 'queueDelivery');
    expect(await h2.resume('root-1', t.root)).toBe(true);
    expect(rowOf(h2, t.root, 'root-1', 'dead').status).toBe('interrupted');
    expect(queued).not.toHaveBeenCalled();
  });

  it.each([
    ['a finished report', { rawReport: 'REPORT: found it in src/config.ts' }, 'REPORT: found it in src/config.ts'],
    ['a failure notice', { status: 'failed', rawReport: undefined, failureText: 'ENOENT: no such file or directory' }, 'ENOENT: no such file or directory'],
    ['a report claimed by a dead app but never confirmed', { rawReport: 'REPORT: claimed', claimedBy: { pid: deadPid(), instanceId: 'gone' }, claimedAt: Date.now() - 30_000 }, 'REPORT: claimed'],
  ] as const)('%s from before the restart reaches the model with the first message after reopening, once', async (_name, over, marker) => {
    const store = await seeded(over as any);
    const h2 = boot(store); const events = record(h2);
    expect(await h2.resume('root-1', t.root)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));   // settle: reopening alone delivers nothing
    expect(injected(events)).toHaveLength(0);
    expect(h2.send('root-1', 'continue').status).toBe('sent');
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    expect(injected(events)[0].type).toBe('user-message'); expect(injected(events)[0].data.text).toContain(marker);
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'root-1', 'child-old').delivered).toBe(true));
    await new Promise((r) => setTimeout(r, 30)); // settle: no second delivery
    expect(injected(events)).toHaveLength(1);
  });

  it('a foreground helper\'s old failure is never announced as a background one; reopening makes no model call; a live arrival wakes an idle chat but not a stopped one', async () => {
    const fg = await seeded({ background: false, status: 'failed', rawReport: undefined, failureText: 'ENOENT' });
    const h = boot(fg); const fgEvents = record(h);
    await h.resume('root-1', t.root); await new Promise((r) => setTimeout(r, 150)); // settle: a foreground chat delivers nothing
    expect(injected(fgEvents)).toHaveLength(0);
    expect(rowOf(h, t.root, 'root-1', 'child-old')).toMatchObject({ delivered: false });
    expect(rowOf(h, t.root, 'root-1', 'child-old').claimedBy).toBeUndefined();

    const store = await seeded();
    const prompts: any[] = [];
    const capturing = async () => new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: CHUNKS }) }; } }) as any;
    const h2 = boot(store, capturing); const events = record(h2);
    await h2.resume('root-1', t.root); await new Promise((r) => setTimeout(r, 150)); // settle: reopening sends nothing
    expect(prompts).toHaveLength(0); expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(0);
    const done = waitForTurnComplete(h2, 1);
    h2.send('root-1', 'what did you find?'); await done;
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'root-1', 'child-old').delivered).toBe(true));
    expect(prompts).toHaveLength(1);   // report and question ride in ONE request
    expect(JSON.stringify(prompts).split('REPORT-OLD-TOKEN').length - 1).toBe(1);

    // a helper finishing live in the idle chat wakes it
    await seedRecord(h2, t.root, 'root-1', { childId: 'child-live', title: 'Otis', rawReport: 'REPORT-LIVE-TOKEN' });
    (h2 as any).deliveries.queueDelivery('root-1');
    await vi.waitFor(() => expect(JSON.stringify(prompts)).toContain('REPORT-LIVE-TOKEN'));
    await entryOf(h2, 'root-1').running;
    // and after Stop, a live arrival waits
    h2.interrupt('root-1');
    const before = prompts.length;
    await seedRecord(h2, t.root, 'root-1', { childId: 'child-after-stop', title: 'Ivy', rawReport: 'REPORT-AFTER-STOP' });
    (h2 as any).deliveries.queueDelivery('root-1');
    // settle: a stopped chat sends nothing more to the model on its own
    await new Promise((r) => setTimeout(r, 150));
    expect(prompts).toHaveLength(before);
  });

  it('a reopened chat shows each helper\'s work right after the Task step that started it, with display-safe events only and the same part ids', async () => {
    const store = new SessionStore(home()); const h = boot(store); await open(h, t.root, 'root-1');
    await store.append(t.root, { type: 'tool-use', sessionId: 'root-1', uuid: 'u-tool-use', timestamp: Date.now(), data: { toolUseId: 'tc-1', toolName: 'Task', toolInput: { agent: 'explorer' } } } as any);
    const { childId, report } = await h.spawnSpecialist('root-1', { specialist: EXPLORER, prompt: 'find', description: 'find', workDir: t.root, parentToolCallId: 'tc-1', token: { parentId: 'root-1', writer: false } } as any);
    await store.append(t.root, { type: 'tool-result', sessionId: 'root-1', uuid: 'u-tool-result', timestamp: Date.now(), data: { toolUseId: 'tc-1', toolResult: report, isError: false } } as any);
    const originalText = store.readEvents(childId, t.root).find((e) => e.type === 'assistant-text')!;
    await h.destroy('root-1');
    const h2 = boot(store); expect(await h2.resume('root-1', t.root)).toBe(true);
    const events = (await h2.getHistoryAsync('root-1'))!;
    const task = events.findIndex((e) => e.type === 'tool-use' && e.data.toolName === 'Task');
    expect(looseData(events[task + 1])).toMatchObject({ agentId: childId, parentAgentToolUseId: looseData(events[task]).toolUseId });
    const stamped = events.filter((e) => looseData(e).agentId && e.type !== 'subagent-usage');
    expect(stamped.every((e) => SUBAGENT_DISPLAY_TYPES.has(e.type))).toBe(true);
    expect(events.filter((e) => e.type === 'subagent-usage')).toHaveLength(1);
    expect(looseData(events.find((e) => e.type === 'assistant-text' && looseData(e).agentId === childId)!).partId).toBe(looseData(originalText).partId);
  });

  it('merging helper events into a chat: after the matching step, display-safe types only, thinking only when it has text, orphans skipped, several helpers in order', () => {
    const rec = (over: Partial<DelegationRecord> = {}): DelegationRecord => ({ childId: 'child-1', parentToolCallId: 'tc-1', agentType: 'explorer', title: 'Nadia', workDir: '/x', description: 'd',
      background: false, status: 'completed', startedAt: 0, delivered: true, owner: OWNER, missedSteers: [], ...over });
    const ev = (type: string, over: any = {}): any => ({ type, sessionId: 'child-1', uuid: `u-${Math.random()}`, timestamp: 0, data: {}, ...over });
    const use = (id: string) => ev('tool-use', { sessionId: 'root-1', data: { toolUseId: id, toolName: 'Task' } });
    const parent = [ev('user-message', { sessionId: 'root-1' }), use('tc-1'), use('tc-2'), ev('turn-complete', { sessionId: 'root-1' })];
    const kids = [
      { record: rec(), events: [ev('user-message'), ev('assistant-thinking'), ev('assistant-thinking', { data: { text: 'thinking it through', partId: 'r1' } }),
        ev('assistant-thinking', { data: { stallWarning: { retryInMs: 1, willRetry: true } } }), ev('assistant-thinking', { data: { toolPreparing: { toolCallId: 'x', toolName: 'Glob', chars: 1 } } }),
        ev('assistant-text', { data: { text: 'from child 1' } }), ev('turn-complete')] },
      { record: rec({ childId: 'child-2', parentToolCallId: 'tc-2' }), events: [ev('assistant-text', { data: { text: 'from child 2' } })] },
      { record: rec({ childId: 'child-3', parentToolCallId: 'no-such-step' }), events: [ev('assistant-text', { data: { text: 'orphan' } })] },
    ];
    const merged = mergeChildEvents('root-1', parent, kids);
    expect(merged.map((e) => `${e.type}:${looseData(e).agentId ?? looseData(e).toolUseId ?? ''}`)).toEqual([
      'user-message:', 'tool-use:tc-1', 'assistant-thinking:child-1', 'assistant-text:child-1', 'tool-use:tc-2', 'assistant-text:child-2', 'turn-complete:']);
    expect(merged[2].sessionId).toBe('root-1'); expect(looseData(merged[2])).toMatchObject({ text: 'thinking it through', parentAgentToolUseId: 'tc-1' });
    expect(mergeChildEvents('root-1', [parent[0]], [kids[2]])).toEqual([parent[0]]);   // nothing to attach to: untouched
  });
});

describe('helpers cut off or spending', () => {
  const t = withRig();

  it('a helper cut off by quitting is told to the assistant once, with the next message and no model call of its own', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const make = () => t.make({ home: true, store });
    const h = make();
    await open(h, t.root, 'root-1');
    const cut = { status: 'interrupted' as const, rawReport: undefined, agentType: 'explorer', background: true, delivered: false };
    await seedRecord(h, t.root, 'root-1', { ...cut, childId: 'child-cut', title: 'Nadia', cutOff: true });
    await seedRecord(h, t.root, 'root-1', { ...cut, childId: 'child-stopped', parentToolCallId: 'tc-2', title: 'Omar' });
    await h.destroy('root-1');
    const reopen = async () => {
      const host = make();
      const events = record(host);
      await host.resume('root-1', t.root);
      await new Promise((r) => setTimeout(r, 50));   // settle: a turn started by the note would show by now
      expect(events.filter((e) => e.type === 'assistant-text')).toHaveLength(0);
      host.send('root-1', 'continue');
      await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-complete')).toBe(true));
      await new Promise((r) => setTimeout(r, 30));   // settle: let the turn's saves land
      await host.destroy('root-1');
      return injected(events);
    };
    const first = await reopen();
    expect(first).toHaveLength(1);
    expect(first[0].data.text).toContain('"Nadia" (explorer), id child-cut, run 1');
    expect(first[0].data.text).not.toContain('Omar');
    expect(await reopen()).toHaveLength(0);
  });

  it('a helper\u2019s reply reaches usage-spent with who pays for it', async () => {
    const h = t.make({ home: true });
    const spent: unknown[][] = [];
    h.on('usage-spent', (event, who) => spent.push([event.uuid, who]));
    await open(h, t.root, 'root-1');
    const child = new EventEmitter() as any;
    child.binding = { providerId: 'openrouter', modelId: 'helper-model' };
    child.profileSnapshot = { providerType: 'openrouter', runsHere: false };
    child.interrupt = vi.fn(); child.destroy = () => child.removeAllListeners();
    (h as any).wireChildLive('root-1', 'child-1', t.root, child, child.binding, 'tc-1');
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.01 };
    child.emit('transcript-event', { sessionId: 'child-1', type: 'assistant-text', uuid: 'e0', timestamp: Date.now(), data: { text: 'hi' } });
    child.emit('transcript-event', { sessionId: 'child-1', type: 'turn-complete', uuid: 'e1', timestamp: Date.now(), data: { usage } });
    expect(spent).toEqual([['e1', { modelId: 'helper-model', providerType: 'openrouter', runsHere: false }]]);
  });
});

describe('the helper roster follows the project folder', () => {
  const t = withRig();
  const ccFile = (name: string) => `---\nname: ${name}\ndescription: A project-defined helper.\ntools: [Read]\n---\nHelp with reading files.\n`;
  const agents = () => path.join(t.root, '.claude', 'agents');
  const taskTool = (h: any) => sessionOf(h, 'root-1').toolByName.get('Task');

  it('the first turn already knows project helpers; each turn re-reads only when the folder changed and rebuilds the Task tool; work_dir resolves against the chat\'s folder', async () => {
    fs.mkdirSync(agents(), { recursive: true }); fs.writeFileSync(path.join(agents(), 'foo-helper.md'), ccFile('Foo Helper'));
    const catalog = new SpecialistCatalog({ claudeUserDir: null });
    const fresh = vi.spyOn(catalog, 'ensureFresh');
    const h = t.make({ catalog }); await open(h, t.root, 'root-1');
    expect(fresh).toHaveBeenCalledTimes(1); expect(await fresh.mock.results[0].value).toBe(true);
    await talk(h, 'root-1', 't1');
    expect(taskTool(h).description).toContain('foo-helper');
    expect(await fresh.mock.results[1].value).toBe(false);   // unchanged: cheap check only
    const v1 = taskTool(h); await talk(h, 'root-1', 't2');
    expect(taskTool(h)).not.toBe(v1); expect(taskTool(h).description).toBe(v1.description);   // rebuilt every turn, same content
    fs.writeFileSync(path.join(agents(), 'zed-helper.md'), ccFile('Zed Helper'));
    await talk(h, 'root-1', 't3');
    expect(await fresh.mock.results[3].value).toBe(true); expect(taskTool(h).description).toContain('zed-helper');
    const posix = t.root.replace(/\\/g, '/');
    expect(taskTool(h).permissionSubject({ agent: 'explorer', work_dir: '.' })).toBe(`read-only:${posix}`);
    expect(taskTool(h).permissionSubject({ agent: 'explorer', work_dir: 'sub' })).toBe(`read-only:${posix}/sub`);
  });
});
