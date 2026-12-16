// Antigravity's multiple-choice questions, end to end over recordings of real Antigravity 1.5.32: the form becomes the native question card,
// the card's answer becomes the form's values, and every way a question can end (answer, dismiss, stop, close, crash) settles it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyManager, type AgyManagerDeps, type AgyPublishers } from '../src/main/agy/manager';
import { answerContent, cardQuestions, parseQuestionForm, questionsFromCall, type AgyQuestionField } from '../src/main/agy/questions';
import { AgyStore } from '../src/main/agy/store';
import { SessionRecords } from '../src/main/session-record';
import { openSession } from '../src/main/session-open';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { recordedLines, replayAgy, type AgyRecording } from './helpers/agy-replay';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-q-'));
let counter = 0;
const managers: AgyManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const formOf = (name: AgyRecording) => recordedLines(name).find((l) => l.msg.method === 'elicitation/create')!.msg.params as Record<string, any>;

// WHY the answers go too: this chat chooses no model, so agy's answer to the recorder's choice would arrive as the answer to our prompt.
const withoutModelChoice = (name: AgyRecording | 'ask-stop') => recordedLines(name as AgyRecording)
  .filter((l) => {
    const result = (l.msg.result ?? {}) as Record<string, unknown>;
    return l.msg.method !== 'session/set_config_option' && !('configOptions' in result && !('sessionId' in result));
  });

/** The conversation of a recording up to and including its question, optionally with the form or the lines after it changed. */
function upToQuestion(name: AgyRecording, change: (params: Record<string, any>) => void = () => undefined, after: unknown[] = []): string {
  const lines = withoutModelChoice(name);
  const asked = lines.findIndex((l) => l.msg.method === 'elicitation/create');
  const kept = structuredClone(lines.slice(0, asked + 1));
  change(kept[asked].msg.params as Record<string, any>);
  const file = path.join(tmp, `q-${counter++}.jsonl`);
  fs.writeFileSync(file, [...kept, ...after].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function rig(file: string, over: Partial<AgyManagerDeps> = {}, env: Record<string, string> = {}) {
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = []; const order: string[] = [];
  const sides: Array<Parameters<AgyPublishers['side']>[1]> = [];
  const log = path.join(tmp, `sent-${counter++}.jsonl`);
  fs.writeFileSync(log, '');
  const manager = new AgyManager({
    publish: {
      transcript: (_id, e) => { events.push(e); order.push(e.type); },
      hook: (h) => { hooks.push(h); order.push(h.type); },
      side: (_id, u) => sides.push(u),
    },
    resolveCommand: () => process.execPath,
    hostOptions: () => ({ clientFactory: (o) => new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, file], env: { AGY_FAKE_LOG: log, ...env }, closeGraceMs: 5000 }) }),
    ...over,
  });
  managers.push(manager);
  const sent = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  return {
    manager, events, hooks, sides, order, sent,
    card: () => hooks.find((h) => h.type === 'PermissionRequest'),
    reply: () => sent().find((m) => m.method === undefined && m.id === '1'),
    tools: (type: 'tool-use' | 'tool-result') => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>),
  };
}
async function asked(file: string, over: Partial<AgyManagerDeps> = {}, env: Record<string, string> = {}) {
  const r = rig(file, over, env);
  await r.manager.create('yc-1', { cwd: tmp });
  expect(await r.manager.send('yc-1', 'go')).toEqual({ status: 'delivered', steered: false });
  await vi.waitFor(() => expect(r.card()).toBeTruthy());
  return r;
}
const ID = 'agy:yc-1:1';
const allow = (updatedInput: Record<string, unknown>) => ({ decision: { behavior: 'allow', updatedInput } });

describe('reading the form', () => {
  it('reads several questions, single and multiple choice, exactly as the tool call states them', () => {
    const fields = parseQuestionForm(formOf('ask-many'))!;
    expect(cardQuestions(fields)).toEqual([
      { question: 'Red or blue?', header: '', multiSelect: false, options: [{ label: 'red' }, { label: 'blue' }] },
      { question: 'Which toppings?', header: '', multiSelect: true, options: [{ label: 'cheese' }, { label: 'olives' }, { label: 'basil' }] },
      { question: 'Small or large?', header: '', multiSelect: false, options: [{ label: 'small' }, { label: 'large' }] },
    ]);
    const call = recordedLines('ask-many').map((l) => (l.msg.params as any)?.update).find((u) => u?.sessionUpdate === 'tool_call');
    expect(questionsFromCall(call.rawInput)).toEqual(cardQuestions(fields)); // so the question lands on its own call's card
  });

  it('reads plain `enum` choices (in the ACP schema; not yet seen from Antigravity)', () => {
    const form = { mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'string', title: 'A?', enum: ['x', 'y'] }, a_other: { type: 'string' } } } };
    expect(parseQuestionForm(form)![0].choices).toEqual([{ value: 'x', label: 'x' }, { value: 'y', label: 'y' }]);
  });

  const broken: Array<[string, (p: Record<string, any>) => void]> = [
    ['a link form', (p) => { p.mode = 'url'; }],
    ['no schema', (p) => { delete p.requestedSchema; }],
    ['no questions', (p) => { p.requestedSchema.properties = {}; }],
    ['a field that is not a choice', (p) => { p.requestedSchema.properties.age = { type: 'number', title: 'Age?' }; }],
    ['no place for a typed answer', (p) => { delete p.requestedSchema.properties.q1_other; }],
    ['a choice with no value', (p) => { p.requestedSchema.properties.q1.oneOf = [{ title: 'red' }]; }],
  ];
  it.each(broken)('gives up on the whole form for %s', (_what, change) => {
    const form = structuredClone(formOf('ask-accept'));
    change(form);
    expect(parseQuestionForm(form)).toBeNull();
  });

  it('gives up on a limited number of choices, which the card cannot enforce', () => {
    const form = structuredClone(formOf('ask-many'));
    form.requestedSchema.properties.q2.maxItems = 1;
    expect(parseQuestionForm(form)).toBeNull();
  });
});

describe('answering the form', () => {
  const fields = parseQuestionForm(formOf('ask-many'))!;
  it('sends choices as the form\'s values, notes and typed answers in the free-text field', () => {
    // The same content the recording got from real Antigravity, which answered "blue, a dark shade, with cheese and basil … medium please".
    const recorded = recordedLines('ask-many').find((l) => l.dir === 'out' && l.msg.id === '1')!.msg.result as { content: unknown };
    expect(answerContent(fields, { orderedAnswers: [{ answer: 'blue', note: 'a dark shade' }, { answer: 'cheese, basil' }, { answer: 'medium please' }] })).toEqual(recorded.content);
  });
  it('reads the wording-keyed answers of an older screen the same way', () => {
    expect(answerContent(fields, { answers: { 'Red or blue?': 'red', 'Which toppings?': 'olives, hot, spicy', 'Small or large?': 'small' }, notes: { 'Small or large?': 'ish' } }))
      .toEqual({ q1: '1', q2: ['2'], q2_other: 'hot, spicy', q3: '1', q3_other: 'ish' });
  });
  it('keeps a label that contains a comma whole', () => {
    const comma: AgyQuestionField[] = [{ id: 'q', otherId: 'q_other', question: 'Q', multiSelect: true, choices: [{ value: '1', label: 'salt' }, { value: '2', label: 'salt, pepper' }] }];
    expect(answerContent(comma, { orderedAnswers: [{ answer: 'salt, pepper' }] })).toEqual({ q: ['2'] });
    expect(answerContent(comma, { orderedAnswers: [{ answer: 'salt, pepper, salt, mine' }] })).toEqual({ q: ['2', '1'], q_other: 'mine' });
  });
  it.each([undefined, null, 'x', {}, { orderedAnswers: [1, 2, 3] }, { answers: [] }, { answers: { 'Red or blue?': 4 } }])('finds no answer in %j and never throws', (input) => {
    expect(answerContent(fields, input)).toBeNull();
  });
});

describe('what real Antigravity did with each reply', () => {
  it('accept: the chosen option reaches the model, on one card', async () => {
    const run = await replayAgy('ask-accept');
    expect(run.requests[0].result).toEqual({ action: 'accept', content: { q1: '2' } });
    expect(run.text()).toBe('You chose blue.');
    expect(run.cards()).toEqual([expect.objectContaining({ id: run.questions[0].toolUseId, name: 'AskUserQuestion', open: false, isError: false })]);
  });
  it('several questions: choices, a note and a typed answer all reach the model', async () => {
    const run = await replayAgy('ask-many');
    expect(run.text()).toBe('You chose blue, a dark shade, with cheese and basil toppings, and size "medium please".');
    expect(run.cards()).toHaveLength(1);
  });
  it('decline: the model is told the question was skipped, and the turn goes on', async () => {
    const run = await replayAgy('ask-decline');
    expect(run.requests[0].result).toEqual({ action: 'decline' });
    expect(run.text()).toBe('You skipped the question without choosing red or blue.');
    expect(run.cards()[0]).toMatchObject({ open: false, isError: true });
  });
});

describe('a question in a chat', () => {
  it('draws the native question card on the call\'s own card and sends the answer', async () => {
    const r = await asked(upToQuestion('ask-accept'));
    const use = r.tools('tool-use');
    expect(use).toHaveLength(1);
    expect(r.card()).toEqual({ sessionId: 'yc-1', type: 'PermissionRequest', timestamp: expect.any(Number), payload: { _requestId: ID, tool_name: 'AskUserQuestion', tool_input: use[0].toolInput } });
    expect(r.manager.respondPermission(ID, allow({ orderedAnswers: [{ answer: 'Blue' }], answers: { 'Do you prefer red or blue?': 'Blue' } }))).toBe(true);
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'accept', content: { q1: '2' } }));
    expect(r.tools('tool-result')).toEqual([expect.objectContaining({ toolUseId: use[0].toolUseId, isError: false, toolResult: 'The user answered:\n\nQ: Do you prefer red or blue?\nA: Blue' })]);
    expect(r.order.slice(-2)).toEqual(['PermissionResolved', 'tool-result']); // "answered" reaches a second screen before "finished"
    expect(r.manager.respondPermission(ID, allow({}))).toBe(false); // a second answer finds nothing open
  });

  it('Dismiss declines, and an unreadable answer cancels', async () => {
    const d = await asked(upToQuestion('ask-accept'));
    d.manager.respondPermission(ID, { decision: { behavior: 'deny' } });
    await vi.waitFor(() => expect(d.reply()?.result).toEqual({ action: 'decline' }));
    const c = await asked(upToQuestion('ask-accept'));
    c.manager.respondPermission(ID, allow({ answers: 7 }));
    await vi.waitFor(() => expect(c.reply()?.result).toEqual({ action: 'cancel' }));
  });

  it.each([
    ['names no call', (p: Record<string, any>) => { delete p.toolCallId; }, /^question-/],
    ['names a call never announced', (p: Record<string, any>) => { p.toolCallId = 'call_new'; }, /^call_new$/],
  ])('a question that %s gets a card of its own, finished by the answer', async (_what, change, id) => {
    const r = await asked(upToQuestion('ask-accept', change));
    const own = r.tools('tool-use').at(-1)!;
    expect(own).toMatchObject({ toolName: 'AskUserQuestion', toolUseId: expect.stringMatching(id) });
    r.manager.respondPermission(ID, allow({ orderedAnswers: [{ answer: 'Red' }] }));
    expect(r.tools('tool-result')).toEqual([expect.objectContaining({ toolUseId: own.toolUseId })]);
  });

  it('a form it cannot draw is declined with a note, and no card waits', async () => {
    const r = rig(upToQuestion('ask-accept', (p) => { p.requestedSchema.properties.age = { type: 'number', title: 'Age?' }; }));
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'decline' }));
    expect(r.card()).toBeUndefined();
    expect(r.sides).toContainEqual({ kind: 'question-skipped' });
    expect(r.tools('tool-result')).toEqual([expect.objectContaining({ isError: true })]);
  });

  it('an undrawable question naming another tool\'s call leaves that tool running', async () => {
    const tool = { t: 0, dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'tool_call', toolCallId: 'other', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } } } } };
    const bad = { t: 0, dir: 'in', msg: { jsonrpc: '2.0', id: '2', method: 'elicitation/create', params: { toolCallId: 'other', mode: 'url' } } };
    const r = await asked(upToQuestion('ask-accept', undefined, [tool, bad]));
    await vi.waitFor(() => expect(r.sides).toContainEqual({ kind: 'question-skipped' }));
    expect(r.tools('tool-result')).toEqual([]);
  });

  it('a question whose card cannot be published is cancelled, not left waiting', async () => {
    const r = rig(upToQuestion('ask-accept'), { publish: { transcript: () => undefined, side: () => undefined, hook: () => { throw new Error('publisher broke'); } } });
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'cancel' }));
  });
});

describe('a question nobody answered', () => {
  const settled = (r: Awaited<ReturnType<typeof asked>>) => {
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: ID } });
    expect(r.manager.pendingPermissionEvents('yc-1')).toEqual([]);
    expect(r.tools('tool-result')).toHaveLength(1);
    expect(r.tools('tool-result')[0]).toMatchObject({ isError: true });
  };

  it('Stop closes it and the turn ends as stopped (recorded order: cancel, then the reply)', async () => {
    const file = path.join(tmp, 'stop.jsonl');
    fs.writeFileSync(file, withoutModelChoice('ask-stop').map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r = await asked(file);
    expect(r.manager.stop('yc-1')).toBe(true);
    settled(r);
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('user-interrupt'));
    expect(r.reply()?.result).toEqual({ action: 'cancel' });
    expect(r.tools('tool-result')).toHaveLength(1); // agy's own later `failed` adds no second result
  });

  it('closing the chat cancels it, and the saved copy holds a finished question for the next start', async () => {
    const store = new AgyStore(path.join(tmp, 'store'));
    const r = await asked(upToQuestion('ask-accept'), { store });
    await r.manager.destroy('yc-1');
    settled(r);
    expect(r.reply()?.result).toEqual({ action: 'cancel' });
    const saved = await store.readEvents(tmp, 'yc-1');
    expect(saved.filter((e) => e.type === 'tool-result').map((e) => (e.data as any).toolUseId)).toEqual([r.tools('tool-use')[0].toolUseId]);
  });

  it('a crash closes it', async () => {
    // The fake exits once it has written every line of the recording up to and including the question.
    const file = upToQuestion('ask-accept');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"dir":"in"')).length;
    const r = await asked(file, {}, { AGY_FAKE_CRASH_AFTER: String(lines) });
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('session-error'));
    await vi.waitFor(() => settled(r));
  });

  it('a screen that opens while it waits is given the card', async () => {
    const r = await asked(upToQuestion('ask-accept'));
    expect(r.manager.pendingPermissionEvents('yc-1')).toEqual([expect.objectContaining({ payload: r.card()!.payload })]);
    const records = new SessionRecords();
    records.open('yc-1');
    records.note('yc-1', 'hook:event', r.card()!);
    const reply = await openSession({ records, knows: () => true, native: () => null, page: async () => ({ events: [], cursor: null, hasMore: false }) as any }, { sessionId: 'yc-1' }, { remote: true });
    expect((reply as any).after).toContainEqual({ type: 'hook:event', payload: r.card() });
  });
});
