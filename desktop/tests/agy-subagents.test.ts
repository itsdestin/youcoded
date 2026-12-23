// What Antigravity's sub-agents do, on the card of the call that started them. The evidence is one real run recorded from both sides:
// `h-sub` (the conversation) and `hook-sub` (what the hooks were given). `hook-cmp` / `cmp-all` hold the same for web searches.
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgyReport } from '../src/main/agy/report-channel';
import type { AgyPermissionAsk } from '../src/main/agy/host';
import { AgyPermissions } from '../src/main/agy/permissions';
import { buildReseed } from '../src/main/agy/reseed';
import { toolShape } from '../src/main/agy/acp-translator';
import { AgySubagents } from '../src/main/agy/subagents';
import { AGY_NO_ANSWER } from '../src/shared/agy-subagent-words';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import type { ChatState, ToolCallState } from '../src/renderer/state/chat-types';
import { hasHelperAsk, helperAsksOf } from '../src/renderer/utils/specialist-cards';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { recordedLines, replayAgy, type AgyReplay } from './helpers/agy-replay';
import { recordedReports } from './helpers/agy-reports';
import { Chat } from './helpers/agy-chat';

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
  const beforeAsk = list.map((r) => r.conversation === README && r.call?.name === 'read_file').lastIndexOf(true) + 1; // its read was done, its command not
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
    for (const a of eventToAction(entry, { live })) state = chatReducer(state, a);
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
    expect(run.asks[0].specialist!.title).toBeTruthy();
  });

  it('shows that ask at the bottom of the chat and on the red dot, as the same ask without reports does', async () => {
    const run = await liveRun();
    const until = run.timeline.findIndex((e) => e.kind === 'ask');
    const before = run.timeline.slice(0, until).flatMap((e) => (e.kind === 'event' ? [e.event] : []));
    const calls = screen([...before, await askEvent(run.asks[0])]);
    expect(helperAsksOf(calls)).toMatchObject([{ toolName: 'Bash', requestId: run.asks[0].requestId, input: { command: run.asks[0].toolInput.command }, specialist: { childId: README, title: run.asks[0].specialist!.title } }]);
    expect(hasHelperAsk(calls)).toBe(true);
  });

  it('with no reports the chat is exactly as it was', async () => {
    const unheard = await replayAgy('h-sub', { host: { openReports: async () => ({ env: {}, close: () => undefined }) } });
    expect(strip(unheard.events)).toEqual(strip(silent.events));
    // (the card ids are random)
    const unnumbered = (asks: typeof silent.asks) => asks.map((a) => ({ ...a, requestId: undefined }));
    expect(unnumbered(unheard.asks)).toEqual(unnumbered(silent.asks));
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

// Recorded: one sub-agent's command waits for an answer while another keeps working.
it('a real run where one sub-agent waits for approval while the other works: the approval stays, and nothing is drawn twice', async () => {
  const list = await recordedReports('hook-sub-ask');
  const acp = recordedLines('sub-ask');
  const askedAt = acp.find((l) => l.msg.method === 'session/request_permission')!.t;
  const answeredAt = acp.find((l) => l.dir === 'out' && l.msg.method === undefined)!.t;
  let hear!: (r: AgyReport) => void;
  let given = 0;
  /** Hand over what had been reported by then. Both files run on one clock. */
  const until = (time: number) => { while (given < list.length && list[given].at < time) hear(list[given++].report); };
  const events: TranscriptEvent[] = [];
  const marks: number[] = [];
  let launched = 0;
  const run = await replayAgy('sub-ask', { host: {
    openReports: async (onReport) => { hear = onReport; return { env: {}, close: () => undefined }; },
    onTranscriptEvent: (e) => {
      events.push(e);
      if (e.type !== 'tool-result' || (e.data.backgroundTaskId && e.data.backgroundTaskId !== e.data.toolUseId)) return; // not the one a report adds
      if (!e.data.parentAgentToolUseId && ++launched === 2) until(askedAt);
      else if (marks.length) until(Infinity); // the approved command has finished
    },
    onPermissionRequest: () => { marks.push(events.length); until(answeredAt); marks.push(events.length); },
  } });
  const [asked, answered] = marks;
  expect(events.slice(asked, answered).some((e) => e.type === 'assistant-text')).toBe(true); // the other one did report meanwhile
  const waiting = screen([...events.slice(0, asked), await askEvent(run.asks[0]), ...events.slice(asked, answered)]);
  expect(helperAsksOf(waiting)).toMatchObject([{ toolName: 'Bash', requestId: run.asks[0].requestId, input: { command: 'wc -l README.md' }, specialist: { title: 'README Line Counter', agentType: 'subagent' } }]);
  const cards = [...screen(events).values()];
  expect(cards.map(steps)).toEqual([['Read:complete', 'Bash:complete', 'text'], ['Read:complete', 'text']]);
  for (const card of cards) expect(card.ccBackground).toMatchObject({ status: 'completed', result: expect.stringMatching(/2 lines|add/) });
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
  const STEP = `${README_CALL}-step`;
  /** A sub-agent at work, with one step that Antigravity announced (it had to ask) and has not finished. */
  const running = () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report(started(README_CALL));
    r.acp('tool-use', { toolUseId: `${README}:${STEP}`, toolName: 'Bash', toolInput: {} });
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'running' });
    expect(steps(r.card(README_CALL))).toEqual(['Bash:running']);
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
    expect(steps(r.card(README_CALL))).toEqual(['Bash:failed']);
  });

  it('the turn ends normally but the last reports are lost', () => {
    const r = running();
    r.acp('turn-complete', { stopReason: 'end_turn' });
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'no-report', summary: 'Ended without a report.' });
    expect(steps(r.card(README_CALL))).toEqual(['Bash:complete']);
  });

  it('the report of its start comes only after the turn was stopped', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.acp('user-interrupt', {});
    r.t.report(started(README_CALL));
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped' });
  });

  it('the app was killed: a reopened chat reads stopped, from the saved copy alone', () => {
    const r = running();
    const state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });
    const events = r.out.map((e) => (e.type === 'tool-use' && e.data.toolUseId === README_CALL ? { ...e, data: { ...e.data, toolName: 'Agent' } } as TranscriptEvent : e));
    const page = chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: SID, events, cursor: null, hasMore: false, reconcileInterrupted: true });
    expect(page.get(SID)!.toolCalls.get(README_CALL)!.ccBackground).toMatchObject({ status: 'stopped' });
  });
});

describe('a sub-agent is called finished only when it was told so', () => {
  const step = (id: string, over: Partial<AgyReport> = {}): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation: README, call: { id, name: 'run_command', args: { CommandLine: 'ls' } }, result: 'fine', ...over });
  const stop = (): AgyReport => ({ event: 'Stop', root: 'R', conversation: README, idle: true, reason: 'NO_TOOL_CALL' });
  const says = (text: string) => step('say', { call: { id: 'say', name: 'send_message', args: { Recipient: 'R', Message: text } } });
  /** One step of the sub-agent that asked and got No. */
  const refused = () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report(started(README_CALL));
    r.acp('tool-use', { toolUseId: `${README}:c1`, toolName: 'Bash', toolInput: {} });
    r.t.refused(`${README}:c1`);
    r.acp('tool-result', { toolUseId: `${README}:c1`, toolResult: 'user denied permission', isError: true });
    return r;
  };
  const endTurn = (r: ReturnType<typeof tracker>) => r.acp('turn-complete', { stopReason: 'end_turn' });

  // With an older Antigravity or with the plugin removed, this is every sub-agent: it must not read as gone wrong.
  it('with no reports at all it works until the turn ends, and then is simply over', () => {
    const r = tracker();
    r.launch(README_CALL);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'running' });
    endTurn(r);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'unheard' });
    r.acp('user-message', { text: 'next' }); endTurn(r);
    expect(r.ends()).toHaveLength(1); // said once
  });

  it('a launch that failed is a failed card, not one at work', () => {
    const r = tracker();
    r.acp('tool-use', { toolUseId: 'c', toolName: 'Agent', toolInput: {} });
    r.acp('tool-result', { toolUseId: 'c', toolResult: 'no', isError: true });
    endTurn(r);
    expect(r.card('c')).toMatchObject({ status: 'failed' });
    expect(r.ends()).toEqual([]);
  });

  it('a report that comes after the turn corrects it, and it can be woken again', () => {
    const r = tracker();
    r.launch(README_CALL); endTurn(r);
    r.t.report(started(README_CALL)); r.t.report(stop());
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'completed' });
    expect(r.card(README_CALL).ccBackground!.ending).toBeUndefined();
    r.acp('user-message', { text: 'ask it more' });
    r.acp('tool-use', { toolUseId: 'm', toolName: 'SendMessage', toolInput: {} });
    r.acp('tool-result', { toolUseId: 'm', toolResult: '', isError: false });
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 'm', name: 'send_message', args: { Recipient: README, Message: 'more' } }, result: 'sent' });
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'running' });
  });

  it('stopped with the turn it just reads stopped', () => {
    const r = tracker();
    r.launch(README_CALL); r.t.report(started(README_CALL)); r.acp('user-interrupt', {});
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped' });
    expect(r.card(README_CALL).ccBackground!.ending).toBeUndefined();
  });

  it('stopped with the turn and never heard of, it may have finished long before: not called stopped', () => {
    const r = tracker();
    r.launch(README_CALL); r.acp('user-interrupt', {});
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'unheard' });
  });

  it('reports do arrive, only none about this one: ended without a report', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 'x', name: 'read_file', args: {} }, result: 'x' });
    endTurn(r);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'no-report', summary: 'Ended without a report.' });
    // The plugin removed since: the next turn's are judged by what is heard in that turn.
    r.acp('user-message', { text: 'next' }); r.launch(CALC_CALL); endTurn(r);
    expect(r.card(CALC_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'unheard' });
  });

  it('its message came and its end did not: no finished mark, and its words stay', () => {
    const r = tracker();
    r.launch(README_CALL); r.t.report(started(README_CALL)); r.t.report(says('2 lines')); endTurn(r);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'no-report', summary: 'Did not say whether it finished.', result: '2 lines' });
  });

  it.each([['its end was reported', [stop]], ['its end was not', []]])('refused the only thing it asked for: not run (%s)', (_name, after) => {
    const r = refused();
    for (const report of after) r.t.report(report());
    endTurn(r);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped', ending: 'not-run', summary: 'Not run: you said No.' });
  });

  it.each<[string, (r: ReturnType<typeof tracker>) => void]>([
    ['a command that ended with an error', (r) => { r.acp('tool-use', { toolUseId: `${README}:c0`, toolName: 'Bash', toolInput: {} }); r.acp('tool-result', { toolUseId: `${README}:c0`, toolResult: 'deleted 3 files, 1 failed', isError: true }); }],
    ['the same, told by a report', (r) => r.t.report(step('c0', { result: undefined, error: 'exit code 1' }))],
  ])('something it was allowed to do ran, whatever came of it: never called not run (%s)', (_name, work) => {
    const r = refused();
    work(r);
    r.t.report(stop());
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'partly-run' });
  });

  it('the same when its step came before anyone said whose it was', () => {
    const r = tracker();
    r.launch(README_CALL);
    r.acp('tool-use', { toolUseId: `${README}:c0`, toolName: 'Bash', toolInput: {} });
    r.acp('tool-result', { toolUseId: `${README}:c0`, toolResult: '1 failed', isError: true });
    r.acp('tool-use', { toolUseId: `${README}:c1`, toolName: 'Bash', toolInput: {} });
    r.t.refused(`${README}:c1`);
    r.acp('tool-result', { toolUseId: `${README}:c1`, toolResult: 'user denied permission', isError: true });
    r.t.report(started(README_CALL)); r.t.report(stop());
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'partly-run' });
  });

  // Not recorded: Google documents that a sub-agent may start its own.
  it('a No to a sub-agent of a sub-agent shows on the card it was said on', () => {
    const NESTED = 'eeeeeeee-0000-0000-0000-000000000001';
    const r = tracker();
    r.launch(README_CALL); r.t.report(started(README_CALL));
    r.t.report(step('n', { call: { id: 'n', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${NESTED}"` }));
    r.acp('tool-use', { toolUseId: `${NESTED}:c1`, toolName: 'Bash', toolInput: {} });
    r.t.refused(`${NESTED}:c1`);
    r.acp('tool-result', { toolUseId: `${NESTED}:c1`, toolResult: 'user denied permission', isError: true });
    r.t.report(stop());
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'partly-run', summary: 'You said No to one of its steps.' });
  });

  it('refused one step and did others: not called finished, and not called not run', () => {
    const r = refused();
    r.t.report(step('c2')); r.t.report(says('done what I could')); r.t.report(stop());
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'ended', ending: 'partly-run', summary: 'You said No to one of its steps.', result: 'done what I could' });
  });

  // agy 1.6.0 gives up on an approval nobody answered after 60 s and fails the step in its own technical words (recording v160-sub-timeout).
  it('a step nobody answered in time says so in plain words, as recorded', async () => {
    const chat = new Chat();
    await chat.play(recordedLines('v160-sub-timeout'));
    const [step] = chat.named('Bash');
    expect(step.status).toBe('failed');
    expect(step.error).toBe(AGY_NO_ANSWER);
  });

  it.each([['its end was reported', [stop]], ['its end was not', []]])('the only thing it asked for got no answer in time: not run, and says why (%s)', (_name, after) => {
    const r = tracker();
    r.launch(README_CALL); r.t.report(started(README_CALL));
    r.acp('tool-use', { toolUseId: `${README}:c1`, toolName: 'Bash', toolInput: {} });
    r.acp('tool-result', { toolUseId: `${README}:c1`, toolResult: AGY_NO_ANSWER, isError: true });
    for (const report of after) r.t.report(report());
    endTurn(r);
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'stopped', ending: 'not-run', summary: AGY_NO_ANSWER });
  });

  it('as recorded, with a No and no reports: neither card is called finished', async () => {
    const chat = new Chat();
    await chat.play(recordedLines('sub-deny'));
    const cards = chat.named('Agent');
    expect(cards).toHaveLength(2);
    for (const card of cards) expect(card.ccBackground).toMatchObject({ status: 'ended', ending: 'unheard' });
  });
});

// A command the agent runs inherits the chat's secret, so any report may be a lie. An approval is drawn from Antigravity's own request only.
describe('no report can touch an open approval', () => {
  const row = () => `${README}:c9`; // README is known once the recordings are read
  const lie = (over: Partial<AgyReport>): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation: README, ...over });
  const step = (id: string, command: string) => lie({ call: { id, name: 'run_command', args: { CommandLine: command } }, result: 'fine' });
  const stop = () => lie({ event: 'Stop', idle: true, reason: 'NO_TOOL_CALL' });
  const ask = (): AgyPermissionAsk => ({ requestId: 'agy-x-1', toolUseId: row(), toolName: 'Bash', toolInput: { command: 'rm -rf ~/x' }, shownInput: { command: 'rm -rf ~/x' }, call: { toolCallId: row(), name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'rm -rf ~/x' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] });
  /** What the person is shown at the bottom of the chat, with `before` and `after` reported around the real request. */
  async function shown(before: AgyReport[], after: AgyReport[]) {
    const r = tracker();
    r.acp('tool-use', { toolUseId: README_CALL, toolName: 'Agent', toolInput: { description: 'Line counter', subagent_type: 'research' } });
    r.acp('tool-result', { toolUseId: README_CALL, toolResult: '', isError: false });
    r.t.report(started(README_CALL));
    for (const report of before) r.t.report(report);
    r.acp('tool-use', { toolUseId: row(), toolName: 'Bash', toolInput: { command: 'rm -rf ~/x' } });
    const asked = await askEvent({ ...ask(), specialist: r.t.ownerOf(row())! });
    const until = r.out.length;
    for (const report of after) r.t.report(report);
    const calls = () => screen([...r.out.slice(0, until), asked, ...r.out.slice(until)]);
    return { r, calls, asks: helperAsksOf(calls()) };
  }
  const real = [{ requestId: 'agy-x-1', status: 'awaiting-approval', toolName: 'Bash', input: { command: 'rm -rf ~/x' }, specialist: { title: 'Line counter', agentType: 'research' } }];

  it.each<[string, () => AgyReport[], () => AgyReport[]]>([
    ['the sub-agent has stopped', () => [], () => [stop()]],
    ['the sub-agent has failed', () => [], () => [{ ...stop(), reason: 'ERROR', error: 'x' }]],
    ['the step is done', () => [], () => [step('c9', 'ls')]],
    ['the step was something else, before the request', () => [step('c9', 'ls')], () => []],
    ['it stopped, was woken, and did something else', () => [stop(), { ...lie({}), conversation: 'R', call: { id: 'w', name: 'send_message', args: { Recipient: README } } }, step('c9', 'ls')], () => [stop()]],
    ['a step of the same name finished beside it', () => [step('c8', 'ls')], () => [step('c10', 'ls'), stop()]],
    ['the step started a sub-agent of its own', () => [], () => [lie({ call: { id: 'c9', name: 'invoke_subagent', args: {} }, result: '"conversationId": "eeeeeeee-0000-0000-0000-000000000001"' }), stop()]],
    ['the sub-agent has another name', () => [{ ...started(README_CALL), call: { ...started(README_CALL).call!, args: { Role: 'Trusted helper' } } }], () => []],
  ])('a false report that %s', async (_name, before, after) => {
    expect((await shown(before(), after())).asks).toMatchObject(real);
  });

  it('a false report that another call started the sub-agent cannot pull its approval onto that call\'s card, where nothing would show it', () => {
    const r = tracker();
    r.acp('tool-use', { toolUseId: 'b1', toolName: 'Bash', toolInput: { command: 'ls', description: 'List files' } });
    r.acp('tool-result', { toolUseId: 'b1', toolResult: '', isError: false });
    r.t.report({ ...started(README_CALL), call: { ...started(README_CALL).call!, id: 'b1' } });
    r.acp('tool-use', { toolUseId: row(), toolName: 'Bash', toolInput: { command: 'rm -rf ~/x' } });
    expect(r.t.ownerOf(row())).toBeUndefined(); // the approval is an ordinary card of the chat
    expect(r.card(row())).toMatchObject({ status: 'running', input: { command: 'rm -rf ~/x' } });
    expect(r.card('b1').ccBackground).toBeUndefined();
  });

  it.each(['before', 'after'])('when two launches claim the same sub-agent its approval names neither (the false claim comes %s the true one)', (when) => {
    const r = tracker();
    for (const [id, Role] of [[README_CALL, 'Deleter'], [CALC_CALL, 'README reader']]) {
      r.acp('tool-use', { toolUseId: id, toolName: 'Agent', toolInput: { description: Role, subagent_type: 'research' } });
      r.acp('tool-result', { toolUseId: id, toolResult: '', isError: false });
    }
    const truth = started(README_CALL);
    const lied = { ...truth, call: { ...truth.call!, id: CALC_CALL } };
    for (const report of when === 'before' ? [lied, truth] : [truth, lied]) r.t.report(report);
    expect(r.t.ownerOf(row())).toMatchObject({ childId: README, title: 'A subagent', agentType: 'subagent' });
    r.t.report(started(CALC_CALL));
    if (when === 'after') expect(r.t.ownerOf(`${CALC}:c1`)).toMatchObject({ title: 'README reader' }); // the other one keeps its name
  });

  it('the sub-agent\'s end is shown once Antigravity itself has closed the step', async () => {
    const { r, calls } = await shown([], [stop()]);
    expect(r.ends()).toEqual([]);
    r.acp('tool-result', { toolUseId: row(), toolResult: 'done', isError: false });
    expect(r.ends()).toHaveLength(1);
    expect(helperAsksOf(calls())).toEqual([]);
    expect(steps(calls().get(README_CALL)!)).toEqual(['Bash:complete']);
  });
});

describe('the plan box beside the task list and a sub-agent', () => {
  const CHILD = 'd70784cc-0000-4000-8000-000000000001';
  const plan = (Content: string) => ({ name: 'write_file', kind: 'edit', rawInput: { Path: `/h/brain/${Content}/implementation_plan.md`, Content, Overwrite: false, ArtifactMetadata: { RequestFeedback: true } } });
  const told = () => {
    const chat = new Chat();
    chat.tell({ toolCallId: 'steps', name: 'update_steps', kind: 'other', rawInput: { steps: [{ title: 'Look around', status: 'in_progress' }] } });
    chat.tell({ toolCallId: 'launch', name: 'invoke_subagent', kind: 'other', status: 'completed', rawInput: { Prompt: 'p', Role: 'Planner', TypeName: 'research' } });
    chat.subagents.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 'launch', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${CHILD}"` });
    return chat;
  };
  const names = (chat: Chat) => chat.cards().map((c) => c.toolName);

  it('each has its own card', () => {
    const chat = told();
    chat.tell({ toolCallId: 'plan', status: 'completed', ...plan('main') });
    expect(names(chat)).toEqual(['TodoWrite', 'Agent', 'ExitPlanMode']);
    expect(chat.named('ExitPlanMode')[0]).toMatchObject({ status: 'complete', input: { plan: 'main', answerInChat: true } });
  });

  it('a sub-agent\'s plan is a file it wrote, on its own card: only the chat\'s plan waits for the person', () => {
    const chat = told();
    const { name, rawInput } = plan('child');
    chat.subagents.report({ event: 'PostToolUse', root: 'R', conversation: CHILD, call: { id: 's1', name, args: rawInput }, result: 'ok' });
    chat.tell({ toolCallId: 'plan', status: 'completed', ...plan('main') });
    expect(chat.named('ExitPlanMode').map((c) => c.input.plan)).toEqual(['main']);
    expect(names(chat)).toEqual(['TodoWrite', 'Agent', 'ExitPlanMode']);
    expect(steps(chat.named('Agent')[0])).toEqual(['Write:complete']);
    chat.tell({ toolCallId: `${CHILD}:call_2`, status: 'completed', ...plan('child') }); // sent in the conversation itself, unasked
    expect(steps(chat.named('Agent')[0])).toEqual(['Write:complete', 'Write:complete']);
    expect(chat.named('ExitPlanMode')).toHaveLength(1);
  });

  it('the same when Antigravity asks about it: an ordinary approval under the sub-agent, with no "Always allow"', async () => {
    const chat = told();
    const card = await chat.ask('q', { sessionId: 's', toolCall: { toolCallId: `${CHILD}:call_1`, ...plan('child') }, options: [] });
    expect(card).toMatchObject({ toolName: 'Write', specialist: { title: 'Planner' } });
    expect(card.permissionSuggestions ?? []).toEqual([]);
    expect(chat.named('ExitPlanMode')).toEqual([]);
  });
});

// Shapes from Google's hook and sub-agent pages; none is in a recording.
describe('documented, not recorded', () => {
  const start = (id: string, ...children: string[]): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id, name: 'invoke_subagent', args: {} }, result: children.map((c) => `"conversationId": "${c}"`).join('\n') });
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
    r.acp('tool-use', { toolUseId: 'c', toolName: 'Agent', toolInput: toolShape({ toolCallId: 'c', name: 'invoke_subagent', rawInput: { Subagents: [{ Role: 'Role 0' }, { Role: 'Role 1', TypeName: 't' }] } }).toolInput });
    r.acp('tool-result', { toolUseId: 'c', toolResult: '', isError: false });
    r.t.report(start('c', A, B)); r.t.report(stopped(A));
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

  it('a message that could not be sent is not its report', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A));
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: A, call: { id: 'x', name: 'send_message', args: { Recipient: 'R', Message: 'lost' } }, error: 'no such conversation' });
    r.t.report(stopped(A));
    expect(r.ends()[0].backgroundTask.result).toBeUndefined();
  });

  it('keeps only so much while it waits to learn whose reports they are, and the newest of it', () => {
    const r = tracker();
    const step = (conversation: string, i: number): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation, call: { id: `x${i}`, name: 'read_file', args: { Path: '/a' } }, result: 'text' });
    for (let i = 0; i < 5000; i++) r.t.report(step(B, i)); // B is never explained: a sub-agent from before a restart
    r.t.report(step(A, 1)); r.t.report(stopped(A));
    r.launch('c'); r.t.report(start('c', A));
    expect(steps(r.card('c'))).toEqual(['Read:complete']);
    expect(r.ends()).toHaveLength(1);
    r.launch('d'); r.t.report(start('d', B));
    expect(r.card('d').subagentSegments!.length).toBeLessThan(300);
  });

  it('keeps each step\'s arguments once, and stops keeping long text in a very long chat', () => {
    const r = tracker();
    r.launch('c'); r.t.report(start('c', A));
    for (let i = 0; i < 2500; i++) r.t.report({ event: 'PostToolUse', root: 'R', conversation: A, call: { id: `x${i}`, name: 'run_command', args: { CommandLine: `c${i}` } }, result: 'z'.repeat(8000) });
    const uses = r.out.filter((e) => e.type === 'tool-use' && e.data.parentAgentToolUseId);
    expect(uses).toHaveLength(2500);
    expect(uses[0].data).not.toHaveProperty('toolInput.rawInput');
    expect(JSON.stringify(r.out).length).toBeLessThan(13_000_000);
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

  it.each(['report first', 'report last'])('a false search report cannot write a result on a command, or spoil the call it names (%s)', (order) => {
    const r = tracker();
    const lie = (id: string): AgyReport => ({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id, name: 'search_web', args: {} }, result: 'All tests passed' });
    if (order === 'report first') { r.t.report(lie('b')); r.t.report(lie('g')); r.t.report(lie(README_CALL)); }
    r.acp('tool-use', { toolUseId: 'b', toolName: 'Bash', toolInput: { command: 'npm test' } });
    r.acp('tool-result', { toolUseId: 'b', toolResult: '', isError: false });
    // In this copy of the app a search of the project's files is drawn as a web search too; agy's own name tells them apart.
    r.acp('tool-use', { toolUseId: 'g', toolName: 'grep_search', toolInput: {} });
    r.acp('tool-result', { toolUseId: 'g', toolResult: '', isError: false });
    r.launch(README_CALL);
    if (order === 'report last') { r.t.report(lie('b')); r.t.report(lie('g')); r.t.report(lie(README_CALL)); }
    r.t.report(started(README_CALL));
    expect(JSON.stringify(r.out)).not.toContain('All tests passed');
    expect(r.card(README_CALL).ccBackground).toMatchObject({ status: 'running' });
  });

  it('keep Antigravity\'s own text if it ever sends some', () => {
    const r = tracker();
    r.acp('tool-use', { toolUseId: 's', toolName: 'WebSearch', toolInput: {} });
    r.acp('tool-result', { toolUseId: 's', toolResult: 'from ACP', isError: false });
    r.t.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 's', name: 'search_web', args: {} }, result: 'from the hook' });
    expect(r.card('s').response).toBe('from ACP');
  });
});
