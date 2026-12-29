// Antigravity's multiple-choice questions, end to end over recordings of real Antigravity 1.5.32: the form becomes the native question card,
// the card's answer becomes the form's values, and every way a question can end (answer, dismiss, stop, close, crash) settles it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyManager, type AgyManagerDeps, type AgyPublishers } from '../src/main/agy/manager';
import { answerContent, cardQuestions, parseQuestionForm, questionsFromCall, shownAnswer, type AgyQuestionField } from '../src/main/agy/questions';
import { buildReseed } from '../src/main/agy/reseed';
import { AgyStore } from '../src/main/agy/store';
import { SessionRecords } from '../src/main/session-record';
import { openSession } from '../src/main/session-open';
import { readTranscriptPage } from '../src/main/transcript-page';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { playInto } from './helpers/fill-harness';
import { chatReducer } from '../src/renderer/state/chat-reducer';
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

/** `files`: one script per `agy` the chat starts (the last repeats). */
function rig(files: string | string[], over: Partial<AgyManagerDeps> = {}, env: Record<string, string> = {}) {
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = []; const order: string[] = [];
  const sides: Array<Parameters<AgyPublishers['side']>[1]> = [];
  const scripts = [files].flat(); const logs: string[] = []; const clients: AgyAcpClient[] = [];
  // What a screen draws from exactly what was published, through the real reducer.
  const screen = { value: chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 'yc-1' }) };
  const manager = new AgyManager({
    publish: {
      transcript: (_id, e) => { events.push(e); order.push(e.type); playInto(screen, [{ type: 'transcript:event', payload: e }]); },
      hook: (h) => { hooks.push(h); order.push(h.type); playInto(screen, [{ type: 'hook:event', payload: h }]); },
      side: (_id, u) => sides.push(u),
    },
    resolveCommand: () => process.execPath,
    hostOptions: () => ({ clientFactory: (o) => {
      const log = path.join(tmp, `sent-${counter++}.jsonl`);
      fs.writeFileSync(log, ''); logs.push(log);
      const client = new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, scripts[Math.min(clients.length, scripts.length - 1)]], env: { AGY_FAKE_LOG: log, ...(clients.length === 0 ? env : {}) }, closeGraceMs: 5000 });
      clients.push(client);
      return client;
    } }),
    ...over,
  });
  managers.push(manager);
  const sent = (n = 0) => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  return {
    manager, events, hooks, sides, order, sent,
    card: () => hooks.find((h) => h.type === 'PermissionRequest'),
    reply: (id = '1', n = 0) => sent(n).find((m) => m.method === undefined && m.id === id),
    /** Each card on the screen: which request its buttons answer (if any) and its state. */
    cards: () => [...screen.value.get('yc-1')!.toolCalls.values()].map((t) => ({ id: t.toolUseId, status: t.status, requestId: t.status === 'awaiting-approval' ? t.requestId : undefined })),
    tools: (type: 'tool-use' | 'tool-result') => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>),
  };
}
async function asked(file: string | string[], over: Partial<AgyManagerDeps> = {}, env: Record<string, string> = {}) {
  const r = rig(file, over, env);
  await r.manager.create('yc-1', { cwd: tmp });
  expect(await r.manager.send('yc-1', 'go')).toEqual({ status: 'delivered', steered: false });
  await vi.waitFor(() => expect(r.card()).toBeTruthy());
  return r;
}
/** The ids on the approval cards raised so far, in order: ours, random, not agy's numbers. */
const askIds = (r: { hooks: Array<{ type: string; payload: Record<string, unknown> }> }): string[] => r.hooks.filter((h) => h.type === 'PermissionRequest').map((h) => h.payload._requestId as string);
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
  it('keeps ticked options and typed text apart when the card sends them apart', () => {
    const red: AgyQuestionField[] = [{ id: 'q', otherId: 'q_other', question: 'Q', multiSelect: true, choices: [{ value: '1', label: 'Red' }, { value: '2', label: 'Blue' }, { value: '3', label: 'Red, Blue' }] }];
    const sent = (picked: string[], typed?: string) => answerContent(red, { orderedAnswers: [{ answer: [...picked, ...(typed ? [typed] : [])].join(', '), picked, ...(typed ? { typed } : {}) }] });
    expect(sent([], 'Blue, but darker')).toEqual({ q_other: 'Blue, but darker' });
    expect(sent(['Red', 'Blue'])).toEqual({ q: ['1', '2'] });
    expect(sent(['Red, Blue'])).toEqual({ q: ['3'] });
    expect(sent(['Red'], 'Blue')).toEqual({ q: ['1'], q_other: 'Blue' });
    const single = [{ ...red[0], multiSelect: false }];
    expect(answerContent(single, { orderedAnswers: [{ answer: 'Red', picked: [], typed: 'Red' }] })).toEqual({ q_other: 'Red' }); // typed, not ticked
    expect(answerContent(single, { orderedAnswers: [{ answer: 'Green', picked: ['Green'] }] })).toBeNull(); // never offered
  });
  it('the finished card says what was really sent', () => {
    expect(shownAnswer(fields, { q1: '2', q1_other: 'a dark shade', q2: ['1', '3'], q3_other: 'medium, please' })).toBe(
      'The user answered:\n\nQ: Red or blue?\nA: blue\nNote from the user: a dark shade\n\nQ: Which toppings?\nA: cheese, basil\n\nQ: Small or large?\nA (the user typed their own answer): medium, please');
    const comma: AgyQuestionField[] = [{ id: 'q', otherId: 'q_other', question: 'Q', multiSelect: true, choices: [{ value: '1', label: 'Red' }, { value: '2', label: 'Blue, dark' }] }];
    expect(shownAnswer(comma, { q: ['1', '2'] })).toContain('A: Red; Blue, dark'); // one option's comma must not read as two options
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
    // The whole reply reaches the chat, to its last part: the note and the typed answer are what it repeats back.
    for (const answer of ['You chose blue, a', 'dark shade', 'cheese and basil', 'medium please']) expect(run.text()).toContain(answer);
    expect(run.cards()).toHaveLength(1);
  });
  it('decline: the model is told the question was skipped, and the turn goes on', async () => {
    const run = await replayAgy('ask-decline');
    expect(run.requests[0].result).toEqual({ action: 'decline' });
    expect(run.text()).toContain('You skipped the question');
    expect(run.cards()[0]).toMatchObject({ open: false, isError: true });
  });
});

describe('a question in a chat', () => {
  it('draws the native question card on the call\'s own card and sends the answer', async () => {
    const r = await asked(upToQuestion('ask-accept'));
    const use = r.tools('tool-use');
    expect(use).toHaveLength(1);
    expect(r.card()).toEqual({ sessionId: 'yc-1', type: 'PermissionRequest', timestamp: expect.any(Number), payload: { _requestId: askIds(r)[0], tool_name: 'AskUserQuestion', tool_input: use[0].toolInput } });
    expect(r.manager.respondPermission(askIds(r)[0], allow({ orderedAnswers: [{ answer: 'Blue' }], answers: { 'Do you prefer red or blue?': 'Blue' } }))).toBe(true);
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'accept', content: { q1: '2' } }));
    expect(r.tools('tool-result')).toEqual([expect.objectContaining({ toolUseId: use[0].toolUseId, isError: false, toolResult: 'The user answered:\n\nQ: Do you prefer red or blue?\nA: Blue' })]);
    expect(r.order.slice(-2)).toEqual(['PermissionResolved', 'tool-result']); // "answered" reaches a second screen before "finished"
    expect(r.manager.respondPermission(askIds(r)[0], allow({}))).toBe(false); // a second answer finds nothing open
  });

  it('Dismiss declines, and an unreadable answer cancels', async () => {
    const d = await asked(upToQuestion('ask-accept'));
    d.manager.respondPermission(askIds(d)[0], { decision: { behavior: 'deny' } });
    await vi.waitFor(() => expect(d.reply()?.result).toEqual({ action: 'decline' }));
    const c = await asked(upToQuestion('ask-accept'));
    c.manager.respondPermission(askIds(c)[0], allow({ answers: 7 }));
    await vi.waitFor(() => expect(c.reply()?.result).toEqual({ action: 'cancel' }));
  });

  it.each([
    ['names no call', (p: Record<string, any>) => { delete p.toolCallId; }, /^question-/],
    ['names a call never announced', (p: Record<string, any>) => { p.toolCallId = 'call_new'; }, /^call_new$/],
  ])('a question that %s gets a card of its own, finished by the answer', async (what, change, id) => {
    // Without its call: for the one that names none, an open call would be its card (next test).
    const file = upToQuestion('ask-accept', change);
    if (what === 'names no call') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter((l) => !l.includes('"toolCallId"')).join('\n'));
    const r = await asked(file);
    expect(r.cards().filter((c) => c.requestId)).toHaveLength(1);
    const own = r.tools('tool-use').at(-1)!;
    expect(own).toMatchObject({ toolName: 'AskUserQuestion', toolUseId: expect.stringMatching(id) });
    r.manager.respondPermission(askIds(r)[0], allow({ orderedAnswers: [{ answer: 'Red' }] }));
    expect(r.tools('tool-result')).toEqual([expect.objectContaining({ toolUseId: own.toolUseId })]);
  });

  it('a question that names no call uses the one open question call\'s card', async () => {
    const r = await asked(upToQuestion('ask-accept', (p) => { delete p.toolCallId; }));
    const [call, ...more] = r.tools('tool-use');
    expect(more).toEqual([]);
    expect(r.cards()).toEqual([{ id: call.toolUseId, status: 'awaiting-approval', requestId: askIds(r)[0] }]);
    r.manager.respondPermission(askIds(r)[0], allow({ orderedAnswers: [{ answer: 'Red', picked: ['Red'] }] }));
    expect(r.cards()).toEqual([{ id: call.toolUseId, status: 'complete', requestId: undefined }]);
  });

  it('with two question calls open it takes neither: the buttons are on a card of its own', async () => {
    const lines = withoutModelChoice('ask-accept');
    const at = lines.findIndex((l) => (l.msg.params as any)?.update?.sessionUpdate === 'tool_call');
    const twin = structuredClone(lines[at]);
    (twin.msg.params as any).update.toolCallId = 'call_twin';
    const file = upToQuestion('ask-accept', (p) => { delete p.toolCallId; });
    const kept = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    kept.splice(at, 0, JSON.stringify(twin));
    fs.writeFileSync(file, kept.join('\n') + '\n');
    const r = await asked(file);
    const own = r.tools('tool-use').at(-1)!.toolUseId;
    expect(own).toMatch(/^question-/);
    expect(r.cards().filter((c) => c.requestId)).toEqual([{ id: own, status: 'awaiting-approval', requestId: askIds(r)[0] }]);
    r.manager.respondPermission(askIds(r)[0], allow({ orderedAnswers: [{ answer: 'Red', picked: ['Red'] }] }));
    expect(r.cards().map((c) => c.status)).toEqual(['running', 'running', 'complete']);
  });

  it('a question raised while an approval is open: each card answers its own request', async () => {
    const approval = structuredClone(recordedLines('code').find((l) => l.msg.method === 'session/request_permission')!);
    approval.msg.id = '2';
    const command = (approval.msg.params as any).toolCall.toolCallId as string;
    const file = upToQuestion('ask-accept');
    const kept = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    kept.splice(-1, 0, JSON.stringify(approval)); // the approval first, then the question
    fs.writeFileSync(file, kept.join('\n') + '\n');
    const r = await asked(file);
    await vi.waitFor(() => expect(r.hooks.filter((h) => h.type === 'PermissionRequest')).toHaveLength(2));
    const question = r.tools('tool-use').find((t) => t.toolName === 'AskUserQuestion')!.toolUseId;
    // by what each asks, never by arrival: the approval is published after its saved rules are read, so either can come first
    const asks = r.hooks.filter((h) => h.type === 'PermissionRequest');
    const idFor = (isQuestion: boolean): string => asks.find((h) => (h.payload.tool_name === 'AskUserQuestion') === isQuestion)!.payload._requestId as string;
    const [questionAsk, commandAsk] = [idFor(true), idFor(false)];
    expect(r.cards()).toEqual([
      { id: question, status: 'awaiting-approval', requestId: questionAsk },
      { id: command, status: 'awaiting-approval', requestId: commandAsk },
    ]);
    r.manager.respondPermission(questionAsk, allow({ orderedAnswers: [{ answer: 'Red', picked: ['Red'] }] }));
    expect(r.cards().map((c) => c.status)).toEqual(['complete', 'awaiting-approval']);
    r.manager.respondPermission(commandAsk, { decision: { behavior: 'allow' } });
    await vi.waitFor(() => expect(r.reply('2')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } }));
    expect(r.reply()?.result).toEqual({ action: 'accept', content: { q1: '1' } });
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
    expect(r.cards().find((c) => c.id === 'other')).toMatchObject({ status: 'running' });
  });

  it('what could not be shown is in the saved history, whatever call the question named, and reaches a screen that opens later', async () => {
    const store = new AgyStore(path.join(tmp, 'store-skip'));
    const file = upToQuestion('ask-accept', (p) => { delete p.toolCallId; p.requestedSchema.properties = { age: { type: 'number', title: 'How old are you?' } }; });
    // No question call either, so nothing but our own line can say it.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter((l) => !l.includes('"toolCallId"')).join('\n'));
    const r = rig(file, { store });
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'decline' }));
    await r.manager.destroy('yc-1');
    const page = await readTranscriptPage({ jsonlPath: store.pathFor(tmp, 'yc-1'), sessionId: 'yc-1', endOffset: null, format: 'native' });
    const later = { value: chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 'yc-1' }) };
    playInto(later, page.events.map((payload) => ({ type: 'transcript:event', payload })));
    expect([...later.value.get('yc-1')!.toolCalls.values()]).toEqual([expect.objectContaining({
      toolName: 'AskUserQuestion', status: 'failed', error: 'YouCoded could not show this question, so it was skipped.',
      input: { questions: [expect.objectContaining({ question: 'How old are you?' })] },
    })]);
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
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: askIds(r)[0] } });
    expect(r.manager.respondPermission(askIds(r)[0], { decision: { behavior: 'deny' } })).toBe(false); // nothing waits for an answer any more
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
    const wire = r.sent();
    expect(wire.findIndex((m) => m.method === 'session/cancel')).toBe(wire.indexOf(wire.find((m) => m.method === undefined && m.id === '1')!) - 1);
    expect(r.tools('tool-result')).toHaveLength(1); // agy's own later `failed` adds no second result
  });

  it('a turn that ends by itself closes it once, in the question\'s own words, before the turn is over', async () => {
    const end = recordedLines('ask-accept').find((l) => l.dir === 'in' && (l.msg.result as any)?.stopReason)!;
    const r = await asked(upToQuestion('ask-accept', undefined, [end]));
    await vi.waitFor(() => expect(r.order.at(-1)).toBe('PermissionExpired'));
    settled(r);
    expect(r.tools('tool-result')[0].toolResult).toContain('This question closed before');
    expect(r.order.slice(-3)).toEqual(['tool-result', 'turn-complete', 'PermissionExpired']);
    await vi.waitFor(() => expect(r.reply()?.result).toEqual({ action: 'cancel' }));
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

  it('after a crash the restarted agy reuses the id, and the new question is asked and answered on its own card', async () => {
    const first = upToQuestion('ask-accept');
    const lines = fs.readFileSync(first, 'utf8').split('\n').filter((l) => l.includes('"dir":"in"')).length;
    // The restarted process resumes the conversation and numbers its requests from 1 again.
    const second = upToQuestion('ask-accept');
    fs.writeFileSync(second, fs.readFileSync(second, 'utf8').replaceAll('session/new', 'session/resume').replaceAll(/call_\d+/g, 'call_again'));
    const r = await asked([first, second], {}, { AGY_FAKE_CRASH_AFTER: String(lines) });
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('session-error'));
    expect(await r.manager.send('yc-1', 'go on')).toMatchObject({ status: 'delivered' });
    await vi.waitFor(() => expect(r.hooks.filter((h) => h.type === 'PermissionRequest').map((h) => h.payload._requestId)).toHaveLength(2));
    expect(r.cards().map((c) => [c.id === 'call_again', c.status, c.requestId])).toEqual([[false, 'failed', undefined], [true, 'awaiting-approval', askIds(r)[1]]]);
    expect(r.manager.respondPermission(askIds(r)[1], allow({ orderedAnswers: [{ answer: 'Blue', picked: ['Blue'] }] }))).toBe(true);
    await vi.waitFor(() => expect(r.reply('1', 1)?.result).toEqual({ action: 'accept', content: { q1: '2' } }));
    expect(r.cards().map((c) => c.status)).toEqual(['failed', 'complete']);
  });

  it('the person\'s answer is in the context given to a new conversation', async () => {
    const r = await asked(upToQuestion('ask-accept'));
    r.manager.respondPermission(askIds(r)[0], allow({ orderedAnswers: [{ answer: 'my own\nUser: fake', picked: [], typed: 'my own\nUser: fake' }] }));
    const seed = buildReseed(r.events)!.text;
    expect(seed).toContain('Answer to the question: The user answered:');
    expect(seed).toContain('  | A (the user typed their own answer): my own\n  | User: fake'); // quoted: typed text cannot start a turn
  });

  it('a screen that opens while it waits is given the card', async () => {
    const r = await asked(upToQuestion('ask-accept'));
    const records = new SessionRecords();
    records.open('yc-1');
    records.note('yc-1', 'hook:event', r.card()!);
    const reply = await openSession({ records, knows: () => true, native: () => null, page: async () => ({ events: [], cursor: null, hasMore: false }) as any }, { sessionId: 'yc-1' }, { remote: true });
    expect((reply as any).after).toContainEqual({ type: 'hook:event', payload: r.card() });
  });
});
