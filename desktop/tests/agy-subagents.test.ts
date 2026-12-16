// What Antigravity's sub-agents do, on the card of the call that started them. The evidence is one real run recorded from both sides:
// `h-sub` (the conversation) and `hook-sub` (what the hooks were given). `hook-cmp` / `cmp-all` hold the same for web searches.
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgyReport } from '../src/main/agy/report-channel';
import type { AgyPermissionAsk } from '../src/main/agy/host';
import { AgyPermissions } from '../src/main/agy/permissions';
import { buildReseed } from '../src/main/agy/reseed';
import { AgySubagents } from '../src/main/agy/subagents';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import type { ChatState, ToolCallState } from '../src/renderer/state/chat-types';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { replayAgy, type AgyReplay } from './helpers/agy-replay';
import { recordedReports } from './helpers/agy-reports';

const README_CALL = 'call_9351772527843619197'; // the call that started the README sub-agent
const CALC_CALL = 'call_9351772527843618974';
const SID = 'yc-replay';

let reports: AgyReport[];
let searches: AgyReport[];
let README: string; let CALC: string; // the two sub-agents' own conversation ids
let silent: AgyReplay; // the run as it looks with no reports at all
beforeAll(async () => {
  [reports, searches] = (await Promise.all([recordedReports('hook-sub'), recordedReports('hook-cmp')])).map((l) => l.map((x) => x.report));
  const childOf = (call: string) => /"conversationId":\s*"([^"]+)"/.exec(reports.find((r) => r.call?.id === call && r.event === 'PostToolUse')!.result!)![1];
  README = childOf(README_CALL); CALC = childOf(CALC_CALL);
  silent = await replayAgy('h-sub');
}, 120_000);

/** The recorded run through the real host, the reports handed over at the points they really came. */
async function liveRun(deliver: (all: AgyReport[]) => AgyReport[] = (all) => all): Promise<AgyReplay> {
  const list = deliver(reports);
  const beforeAsk = list.findIndex((r) => r.conversation === README && r.event === 'PreToolUse' && r.call?.name === 'run_command') + 1;
  let hear!: (r: AgyReport) => void;
  let given = 0;
  const upTo = (n: number) => { while (given < n) hear(list[given++]); };
  return replayAgy('h-sub', {
    host: {
      openReports: async (onReport) => { hear = onReport; return { env: {}, close: () => undefined }; },
      onTranscriptEvent: (e) => {
        if (e.type !== 'tool-result' || given >= list.length) return;
        if (e.data.toolUseId === CALC_CALL && !given) upTo(beforeAsk);
        else if (e.data.toolUseId.startsWith(`${README}:`) && e.data.toolUseId.endsWith('2440')) upTo(list.length);
      },
    },
  });
}

/** The chat as the screen holds it. */
function screen(entries: Array<TranscriptEvent | HookEvent>, live = true): Map<string, ToolCallState> {
  let state: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });
  for (const entry of entries) {
    if ('payload' in entry) { const a = hookEventToAction(entry); if (a) state = chatReducer(state, a); continue; }
    // WHY the rename: turning the call into the app's sub-agent card is the translator's part (parallel.md, "cards"); with it done this changes nothing.
    const e = entry.type === 'tool-use' && [README_CALL, CALC_CALL].includes(entry.data.toolUseId) ? { ...entry, data: { ...entry.data, toolName: 'Agent' } } as TranscriptEvent : entry;
    for (const a of eventToAction(e, { live })) state = chatReducer(state, a);
  }
  return state.get(SID)!.toolCalls;
}
async function askEvent(ask: AgyPermissionAsk): Promise<HookEvent> {
  const hooks: HookEvent[] = [];
  await new AgyPermissions({ answer: () => true, hook: (h) => hooks.push(h), cwdOf: () => '/tmp', rulesFor: async () => [], remember: async () => undefined }).onAsk(SID, ask);
  return hooks[0];
}
const steps = (card: ToolCallState) => (card.subagentSegments ?? []).map((s) => (s.type === 'tool' ? `${s.toolName}:${s.status}` : s.type));
const strip = (events: TranscriptEvent[]) => events.map((e) => ({ type: e.type, data: e.data }));

describe('a real run with two sub-agents', () => {
  it('shows each one\'s steps, results, end and report on its own card', async () => {
    const run = await liveRun();
    const cards = screen(run.events);
    const readme = cards.get(README_CALL)!; const calc = cards.get(CALC_CALL)!;
    expect(steps(readme)).toEqual(['Read:complete', 'Bash:complete', 'text']);
    expect(steps(calc)).toEqual(['Read:complete', 'text']);
    expect(readme.agentId).toBe(README);
    for (const card of [readme, calc]) expect(card.ccBackground).toMatchObject({ status: 'completed' });
    expect(readme.ccBackground!.result).toBeTruthy();
    expect(readme.ccBackground!.result).not.toBe(calc.ccBackground!.result);
    // The sub-agent's command is on its card only, not in the main chat too.
    expect([...cards.keys()].filter((id) => id.includes(':'))).toEqual([]);
    const mainText = run.events.map((e) => (e.type === 'assistant-text' && !e.data.parentAgentToolUseId ? e.data.text : '')).join('');
    expect(mainText).toBe(silent.text());
  });

  it('attaches a sub-agent\'s permission ask to it', async () => {
    const run = await liveRun();
    expect(run.asks).toHaveLength(1);
    expect(run.asks[0].specialist).toMatchObject({ childId: README, parentToolCallId: README_CALL });
    const until = run.timeline.findIndex((e) => e.kind === 'ask');
    const before = run.timeline.slice(0, until).flatMap((e) => (e.kind === 'event' ? [e.event] : []));
    const card = screen([...before, await askEvent(run.asks[0])]).get(README_CALL)!;
    expect(steps(card)).toEqual(['Read:complete', 'Bash:awaiting-approval']);
  });

  it('with no reports the chat is exactly as it was', async () => {
    const unheard = await replayAgy('h-sub', { host: { openReports: async () => ({ env: {}, close: () => undefined }) } });
    expect(strip(unheard.events)).toEqual(strip(silent.events));
    expect(unheard.asks).toEqual(silent.asks);
    expect(unheard.asks[0].specialist).toBeUndefined();
  });

  it('every report doubled gives the same chat', async () => {
    const [once, twice] = [await liveRun(), await liveRun((all) => all.flatMap((r) => [r, r]))];
    expect(strip(twice.events)).toEqual(strip(once.events));
  });

  it('a report about another conversation is ignored', async () => {
    const run = await liveRun((all) => all.map((r) => ({ ...r, root: 'somebody-elses' })));
    expect(strip(run.events)).toEqual(strip(silent.events));
  });

  it('reads back from the saved copy, and a new Antigravity conversation is not told the sub-agents\' steps as its own', async () => {
    const run = await liveRun();
    const saved = JSON.parse(JSON.stringify(run.events)) as TranscriptEvent[];
    const card = screen(saved, false).get(README_CALL)!;
    expect(steps(card)).toEqual(['Read:complete', 'Bash:complete', 'text']);
    expect(card.ccBackground).toMatchObject({ status: 'completed' });
    expect(buildReseed(run.events)!.text).not.toContain('wc -l');
  });
});

// Below, the tracker alone: hand-ordered events around the recorded reports.
function tracker() {
  const out: TranscriptEvent[] = [];
  const t = new AgySubagents(SID, (e) => out.push(e));
  const acp = (type: string, data: Record<string, unknown>) => t.fromAcp({ type, sessionId: SID, uuid: `${type}-${out.length}`, timestamp: 1, data } as unknown as TranscriptEvent);
  const launch = (id: string) => { acp('tool-use', { toolUseId: id, toolName: 'Agent', toolInput: {} }); acp('tool-result', { toolUseId: id, toolResult: '', isError: false }); };
  acp('user-message', { text: 'go' });
  const ends = () => out.flatMap((e) => (e.type === 'background-task' ? [e.data] : []));
  return { t, out, acp, launch, ends, card: (id: string) => screen(out).get(id)! };
}
const of = (conversation: string) => reports.filter((r) => r.conversation === conversation);
const started = (call: string) => reports.find((r) => r.call?.id === call && r.event === 'PostToolUse')!;

describe('reports that are late, missing or out of order', () => {
  it('the sub-agent\'s own reports before the one that says whose it is', () => {
    const r = tracker();
    r.launch(README_CALL);
    for (const report of of(README)) r.t.report(report);
    expect(r.out.some((e) => e.type === 'background-task')).toBe(false);
    r.t.report(started(README_CALL));
    expect(steps(r.card(README_CALL))).toEqual(['Read:complete', 'Bash:complete', 'text']);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'completed' });
  });

  it('every report before the call is on screen', () => {
    const r = tracker();
    for (const report of [started(README_CALL), ...of(README)]) r.t.report(report);
    expect(r.out.map((e) => e.type)).toEqual(['user-message']);
    r.launch(README_CALL);
    expect(steps(r.card(README_CALL))).toEqual(['Read:complete', 'Bash:complete', 'text']);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'completed' });
  });

  it('every report in reverse', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report(started(README_CALL));
    for (const report of [...of(README)].reverse()) r.t.report(report);
    expect(steps(r.card(README_CALL)).sort()).toEqual(['Bash:complete', 'Read:complete', 'text']);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'completed' });
    expect(r.card(README_CALL).ccBackground!.result).toBeTruthy();
  });

  it('a lost result does not leave a step spinning once the sub-agent has ended', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report(started(README_CALL));
    for (const report of of(README)) if (report.event !== 'PostToolUse') r.t.report(report);
    expect(steps(r.card(README_CALL))).toEqual(['Read:complete', 'Bash:complete', 'text']);
  });

  it('a step Antigravity already drew on its own stays there and is not drawn twice', () => {
    const r = tracker();
    r.launch(README_CALL);
    const row = `${README}:${of(README).find((x) => x.call?.name === 'run_command')!.call!.id}`;
    r.acp('tool-use', { toolUseId: row, toolName: 'Bash', toolInput: {} });
    expect(r.t.ownerOf(row)).toBeUndefined();
    r.t.report(started(README_CALL));
    expect(r.t.ownerOf(row)).toBeUndefined();
    for (const report of of(README)) r.t.report(report);
    r.acp('tool-result', { toolUseId: row, toolResult: 'done', isError: false });
    expect(steps(r.card(README_CALL))).toEqual(['Read:complete', 'text']);
    expect(r.card(row)).toMatchObject({ status: 'complete', response: 'done' });
  });

  it('the launch card keeps its own result text', () => {
    const r = tracker();
    r.acp('tool-use', { toolUseId: README_CALL, toolName: 'Agent', toolInput: {} });
    r.acp('tool-result', { toolUseId: README_CALL, toolResult: 'started it', isError: false });
    r.t.report(started(README_CALL));
    expect(r.out.at(-1)!.data).toMatchObject({ toolResult: 'started it', backgroundTaskId: README });
  });
});

describe('nothing keeps running after its chat', () => {
  const running = () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report(started(README_CALL));
    r.t.report(of(README)[0]);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'running' });
    expect(steps(r.card(README_CALL))).toEqual(['Read:running']);
    return r;
  };
  it.each([
    ['the person stops the turn', 'user-interrupt', {}],
    ['Antigravity dies', 'session-error', { text: 'x' }],
    ['the turn ends early', 'turn-complete', { stopReason: 'max_tokens' }],
  ])('%s', (_name, type, data) => {
    const r = running();
    r.acp(type, data);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped' });
    expect(steps(r.card(README_CALL))).toEqual(['Read:failed']);
  });

  it('the turn ends normally but the last reports are lost', () => {
    const r = running();
    r.acp('turn-complete', { stopReason: 'end_turn' });
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'completed' });
    expect(steps(r.card(README_CALL))).toEqual(['Read:complete']);
  });

  it('the report of its start comes only after the turn was stopped', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.acp('user-interrupt', {});
    r.t.report(started(README_CALL));
    r.t.report(of(README)[0]);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped' });
    expect(steps(r.card(README_CALL))).toEqual([]);
  });

  it('the app was killed: a reopened chat reads stopped, from the saved copy alone', () => {
    const r = running();
    const state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });
    const events = r.out.map((e) => (e.type === 'tool-use' && e.data.toolUseId === README_CALL ? { ...e, data: { ...e.data, toolName: 'Agent' } } as TranscriptEvent : e));
    const page = chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: SID, events, cursor: null, hasMore: false, reconcileInterrupted: true });
    expect(page.get(SID)!.toolCalls.get(README_CALL)!.ccBackground).toMatchObject({ status: 'stopped' });
  });
});

// Shapes from Google's hook and sub-agent pages (2026-12); none of these is in a recording.
describe('documented, not recorded', () => {
  const start = (id: string, ...children: string[]): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id, name: 'invoke_subagent', args: { Subagents: children.map((_c, i) => ({ Role: `Role ${i}`, TypeName: 't' })) } }, result: children.map((c) => `"conversationId": "${c}"`).join('\n') });
  const stopped = (c: string, over: Partial<AgyReport> = {}): AgyReport => ({ event: 'Stop', root: 'R', conversation: c, idle: true, reason: 'NO_TOOL_CALL', ...over });
  const A = 'aaaaaaaa-0000-0000-0000-000000000001'; const B = 'bbbbbbbb-0000-0000-0000-000000000002';

  it.each([
    ['an error', { reason: 'ERROR', error: 'ran out of quota' }, { status: 'failed', summary: 'ran out of quota' }],
    ['a limit', { reason: 'MAX_INVOCATIONS' }, { status: 'failed' }],
    ['a stop', { reason: 'USER_CANCELED' }, { status: 'stopped' }],
  ])('a sub-agent that ended with %s', (_name, over, expected) => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A)); r.t.report(stopped(A, over));
    expect(r.ends()).toMatchObject([{ toolUseId: 'c', backgroundTask: { taskIds: [A], ...expected } }]);
  });

  it('one call that starts two: the card ends when both have, and an ask names the right one', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A, B)); r.t.report(stopped(A));
    expect(r.ends()).toEqual([]);
    expect(r.t.ownerOf(`${B}:x`)).toMatchObject({ title: 'Role 1', parentToolCallId: 'c' });
    r.t.report(stopped(B));
    expect(r.ends()).toHaveLength(1);
  });

  it('one that still has work of its own running has not ended', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A)); r.t.report(stopped(A, { idle: false }));
    expect(r.ends()).toEqual([]);
  });

  it('a finished one that gets another message works again, then ends again', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A)); r.t.report(stopped(A));
    r.launch('m'); r.t.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 'm', name: 'send_message', args: { Recipient: A, Message: 'more' } }, result: 'sent' });
    expect(r.card('c').ccBackground).toMatchObject({ status: 'running' });
    r.t.report(stopped(A));
    expect(r.card('c').ccBackground).toMatchObject({ status: 'completed' });
  });

  it('a sub-agent\'s own sub-agent shows on the same card', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A));
    r.t.report({ ...start('deep', B), conversation: A });
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: B, call: { id: 'x', name: 'read_file', args: { Path: '/a' } }, result: 'text' });
    expect(r.out.at(-1)!.data).toMatchObject({ toolUseId: `${B}:x`, parentAgentToolUseId: 'c', agentId: B });
  });

  it('keeps only so much while it waits to learn whose reports they are', () => {
    const r = tracker();
    for (let i = 0; i < 5000; i++) r.t.report({ event: 'PostToolUse', root: 'R', conversation: A, call: { id: `x${i}`, name: 'read_file', args: { Path: '/a' } }, result: 'text' });
    r.launch('c'); r.t.report(start('c', A));
    expect(r.out.filter((e) => e.type === 'tool-use').length).toBeLessThan(300);
  });
});

describe('web searches', () => {
  // The recorded search results and the recorded search cards come from two runs, so each result is given a card's id here.
  it.each(['report first', 'report last'])('fill their card with what was found (%s)', async (order) => {
    const bare = await replayAgy('web');
    const card = bare.cards().find((c) => c.name === 'WebSearch')!;
    expect(card.result).toBe(''); // ACP names the search and never says what it found
    const found = searches.find((s) => s.call?.name === 'search_web' && s.event === 'PostToolUse')!;
    const report = { ...found, call: { ...found.call!, id: card.id } };
    const r = tracker();
    if (order === 'report first') r.t.report(report);
    for (const e of bare.events) if (e.type !== 'turn-complete') r.t.fromAcp(e);
    if (order === 'report last') r.t.report(report);
    expect(report.result).toBeTruthy();
    expect(r.card(card.id)).toMatchObject({ status: 'complete', response: report.result });
  });

  it('keep Antigravity\'s own text if it ever sends some', () => {
    const r = tracker();
    r.acp('tool-use', { toolUseId: 's', toolName: 'WebSearch', toolInput: {} });
    r.acp('tool-result', { toolUseId: 's', toolResult: 'from ACP', isError: false });
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 's', name: 'search_web', args: {} }, result: 'from the hook' });
    expect(r.card('s').response).toBe('from ACP');
  });
});
