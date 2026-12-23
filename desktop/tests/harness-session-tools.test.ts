// What happens when the model calls tools inside a turn: validation, the permission ladder (rules, cards, floors,
// path guards, remembered grants), the loop's own guards, questions put to the person, pictures coming back from
// tools, and which tools a session offers the model in the first place. Everything runs through the real
// HarnessSession over a scripted model (helpers/harness-turn.ts, harness-fakes.ts). Plain-turn behaviour is in
// harness-session.test.ts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession, rememberedRulesFor } from '../src/main/harness/harness-session';
import { BashTool } from '../src/main/harness/tools/bash';
import { WebFetchTool } from '../src/main/harness/tools/web-fetch';
import { createTaskTool } from '../src/main/harness/tools/task';
import { settleAdminCapability, resetAdminCapabilityForTests } from '../src/main/harness/admin-capability';
import { PermissionBroker, type AskRequest, type AskDecision } from '../src/main/harness/permission-broker';
import { decidePermission } from '../src/main/harness/permission-engine';
import { buildChildDecide } from '../src/main/harness/specialists/child-permissions';
import { rulesForMode, DESTRUCTIVE_DENY_LIST, type NativePermissionMode, type PermissionRule, type PermissionDecision } from '../src/shared/permission-types';
import { siteKeyFor } from '../src/shared/site-key';
import { MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES_PER_TURN, MAX_ATTACHMENT_BYTES, imageNote, imageDimensions } from '../src/main/harness/image-support';
import { frameSkillInvocation } from '../src/main/harness/skills/skill-invocation';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { CLOUD_DEFAULT, resolveProfile } from '../src/main/harness/capability-profile';
import { CORE_TOOLS } from '../src/main/harness/tools';
import { defineTool } from '../src/main/harness/tools/registry';
import type { SkillCatalog } from '../src/main/harness/skills/skill-catalog';
import type { HarnessManifest } from '../src/shared/harness-manifest';
import type { NativeTool } from '../src/main/harness/tools/types';
import type { TranscriptEvent } from '../src/shared/types';
import { pngHeader, providerFileBytes } from './helpers/image-fixtures';
import { malformedEv } from './helpers/transcript-events';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { HARNESS, makeOpts, makeSession, fakeTool, scriptModel, FAKE_SESSION_CWD } from './helpers/harness-fakes';
import { ALLOW, ASK, DENY, collect, ofType, stopReasonOf, playing, rig, runTurn, answering, expectPaired } from './helpers/harness-turn';
import { looseData } from '../src/shared/transcript-event-types';

const call = (id: string, name: string, input: unknown) => stream(toolCallChunk(id, name, input), finishChunk('tool-calls'));
const say = (text = 'ok') => stream(...textChunks('b', text), finishChunk('stop'));
/** One tool call, then the model's closing line. */
const oneCall = (name: string, input: unknown) => scriptedModel([call('c1', name, input), say()]);
const results = (events: TranscriptEvent[]) => ofType(events, 'tool-result');
const resultText = (events: TranscriptEvent[], n = 0) => String(results(events)[n].data.toolResult);
const calls = (t: NativeTool) => (t as any).calls as any[];
const askedTools = (askUser: ReturnType<typeof answering>) => askUser.mock.calls.map((c) => c[0].toolName);

describe('a tool call meets the permission ladder', () => {
  it('validates first, then asks the rules, then the person: each refusal reaches the model as a result it can act on', async () => {
    // Deny by rule: generic words, or the rule's own reason when it carries one. Never executed, the loop carries on.
    const write = fakeTool('Write'); const seen: any[] = [];
    const denied = await runTurn(scriptedModel([call('c1', 'Write', { file_path: 'x.ts' }), say()], seen), { tools: [write], decide: async () => DENY });
    expect(results(denied.events)[0].data.isError).toBe(true);
    expect(resultText(denied.events)).toMatch(/blocked by a permission rule/);
    expect(JSON.stringify(seen[1])).toMatch(/blocked by a permission rule/);
    expect(calls(write)).toHaveLength(0);
    expect(denied.events.some((e) => e.type === 'turn-complete')).toBe(true);
    const reasoned = await runTurn(oneCall('Write', { file_path: 'x.ts' }), { tools: [write], decide: async () => ({ ...DENY, message: 'The Write tool is not available to this specialist.' }) });
    expect(resultText(reasoned.events)).toBe('The Write tool is not available to this specialist.');   // a specialist must read WHY, or it retries the same call

    // Ask: yes runs it, no is "user declined"; no handler wired is a configuration error, not a cancel.
    const yes = answering({ behavior: 'allow' }); const w1 = fakeTool('Write');
    const allowed = await runTurn(oneCall('Write', { file_path: 'x.ts' }), { tools: [w1], decide: async () => ASK, askUser: yes });
    expect(yes).toHaveBeenCalledTimes(1);
    expect(yes.mock.calls[0][0].toolName).toBe('Write');
    expect(calls(w1)).toHaveLength(1);
    expect(results(allowed.events)[0].data.isError).toBe(false);
    const no = answering({ behavior: 'deny' }); const w2 = fakeTool('Write');
    const declined = await runTurn(oneCall('Write', { file_path: 'x.ts' }), { tools: [w2], decide: async () => ASK, askUser: no });
    expect(resultText(declined.events)).toMatch(/user declined/i);
    // WHY: a "no" must reach the model flagged as a failure, or it would read the refusal as the tool having worked.
    expect(results(declined.events)[0].data.isError).toBe(true);
    expect(calls(w2)).toHaveLength(0);
    const w3 = fakeTool('Write');
    const unwired = await runTurn(oneCall('Write', { file_path: 'x.ts' }), { tools: [w3], decide: async () => ASK });
    expect(results(unwired.events)[0].data.isError).toBe(true);
    expect(resultText(unwired.events)).toMatch(/No approval handler is wired/);
    expect(unwired.events.some((e) => e.type === 'user-interrupt')).toBe(false);
    expect(unwired.events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(calls(w3)).toHaveLength(0);

    // Cancel: the turn ends as an interrupt, every call is answered, and the NEXT send ships valid history.
    const w4 = fakeTool('Write');
    const canceled = rig(scriptedModel([call('c1', 'Write', { file_path: 'x.ts' }), say()]), { tools: [w4], decide: async () => ASK, askUser: async () => ({ behavior: 'canceled' }) });
    await canceled.session.send('go');
    expect(canceled.events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(canceled.events.some((e) => e.type === 'turn-complete')).toBe(false);
    expect(calls(w4)).toHaveLength(0);
    const synth = canceled.events.find((e) => e.type === 'tool-result' && e.data.toolResult === 'Canceled: the user interrupted this action.')!;
    expect(synth).toBeTruthy();
    expect(looseData(synth).isError).toBe(true);
    expect(looseData(synth).toolUseId).toBe('c1');
    expect(expectPaired(canceled.session).results).toEqual(expectPaired(canceled.session).calls);
    await canceled.session.send('again');
    expect(ofType(canceled.events, 'turn-complete')).toHaveLength(1);

    // Wrong arguments: a corrective result, never executed, the rules never consulted (validation comes first).
    const w5 = fakeTool('Write'); const decide = vi.fn(async () => ALLOW);
    const bad = await runTurn(scriptedModel([call('c1', 'Write', { file_path: 123 }), say()]), { tools: [w5], decide });
    expect(results(bad.events)[0].data.isError).toBe(true);
    expect(resultText(bad.events)).toMatch(/Invalid arguments/);
    expect(calls(w5)).toHaveLength(0);
    expect(decide).not.toHaveBeenCalled();
    expect(bad.events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('names the valid parameters when the model invents one, and a corrected retry never counts toward a repeat loop', async () => {
    const grep = fakeTool('Grep', { schema: z.object({ pattern: z.string(), ignore_case: z.boolean().optional() }).strict() });
    const askUser = answering({ behavior: 'allow' });
    const wrong = () => call('c', 'Grep', { pattern: 'x', '-i': true });
    const { events } = await runTurn(scriptedModel([wrong(), wrong(), call('c3', 'Grep', { pattern: 'x', ignore_case: true }), say('found it')]), { tools: [grep], decide: async () => ALLOW, askUser });
    expect(results(events)).toHaveLength(3);
    expect(results(events)[0].data.isError).toBe(true);
    expect(resultText(events)).toBe('Invalid arguments for Grep: unknown parameter(s) "-i". Valid parameters: pattern, ignore_case. Fix the arguments and call again.');
    expect(results(events)[2].data.isError).toBeFalsy();
    expect(calls(grep)).toEqual([{ pattern: 'x', ignore_case: true }]);
    expect(askedTools(askUser)).not.toContain('doom_loop');
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('answers a call whose own checks throw, so the history stays paired and the turn completes', async () => {
    // WHY: an uncompilable regex in the secret-path check once escaped the turn and every later request failed on the unanswered call.
    const brittle = fakeTool('Read', { permissionSubject: () => { throw new Error('Range out of order in character class'); } });
    const { session, events } = await runTurn(scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: '/tmp/x' } }] }, { text: 'carrying on' }]), { tools: [brittle], decide: async () => ALLOW });
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(results(events)[0].data).toMatchObject({ isError: true });
    expect(resultText(events)).toContain('Range out of order');
    expect(calls(brittle)).toHaveLength(0);
    const history = session.acceptedHistory().messages as any[];
    const at = history.findIndex((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool-call'));
    expect(history[at + 1].role).toBe('tool');
  });

  it('survives a failing permission check or approval card: every announced call is answered with the reason, and nothing half-runs', async () => {
    for (const failure of ['decision', 'approval broker'] as const) {
      // Two calls, the check fails: both answered as errors (not as "declined"), none run, one session error, next send works.
      const read = fakeTool('Read'); const seen: any[] = [];
      const error = new Error('permission store EACCES');
      const first = rig(scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls')), say('next reply')], seen),
        { tools: [read], decide: async () => { if (failure === 'decision') throw error; return ASK; }, askUser: async () => { throw error; } });
      await first.session.send('first');
      expect(ofType(first.events, 'tool-use').map((e) => e.data.toolUseId)).toEqual(['c1', 'c2']);
      expect(results(first.events).map((e) => e.data.toolUseId)).toEqual(['c1', 'c2']);
      expect(results(first.events).every((e) => e.data.isError && !/user declined|user interrupted/i.test(e.data.toolResult ?? ''))).toBe(true);
      expect(resultText(first.events)).toContain('permission store EACCES');
      expect(ofType(first.events, 'session-error')[0].data.text).toContain('permission store EACCES');
      expect(calls(read)).toHaveLength(0);
      await first.session.send('next');
      expect(seen).toHaveLength(2);
      expect(ofType(first.events, 'session-error')).toHaveLength(1);

      // The failure on the SECOND of three calls keeps the first result and withdraws the third.
      const r2 = fakeTool('Read'); let n = 0;
      const later = await runTurn(scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }),
        toolCallChunk('c3', 'Read', { file_path: 'c.ts' }), finishChunk('tool-calls'))]),
      { tools: [r2], decide: async () => { if (++n === 2) { if (failure === 'decision') throw new Error('permission lookup unavailable'); return ASK; } return ALLOW; },
        askUser: async () => { throw new Error('permission lookup unavailable'); } });
      const rs = results(later.events);
      expect(rs.map((e) => e.data.toolUseId)).toEqual(['c1', 'c2', 'c3']);
      expect(rs[0].data.toolResult).toBe('Read ran');
      expect(rs[0].data.isError).toBe(false);
      expect(rs[1].data.toolResult).toContain('permission lookup unavailable');
      expect(rs[2].data.toolResult).toMatch(/not run/i);
      // Back-to-back reads start together, so c3 may already have looked; its result is discarded, never delivered.
      expect(calls(r2).map((a) => a.file_path)).toEqual(['a.ts', 'c.ts']);
      expect(rs[2].data.toolResult).not.toContain('Read ran');
      expect(ofType(later.events, 'session-error')[0].data.text).toContain('permission lookup unavailable');

      // An AbortError from a failing check is a session error while the turn is live...
      const r3 = fakeTool('Read'); const seen3: any[] = [];
      const abortErr = Object.assign(new Error('permission storage aborted independently'), { name: 'AbortError' });
      const aborted = rig(scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls')), say('usable')], seen3),
        { tools: [r3], decide: async () => { if (failure === 'decision') throw abortErr; return ASK; }, askUser: async () => { throw abortErr; } });
      await aborted.session.send('first');
      expect(results(aborted.events).map((e) => [e.data.toolUseId, e.data.isError])).toEqual([['c1', true], ['c2', true]]);
      expect(resultText(aborted.events)).toContain('permission storage aborted independently');
      expect(ofType(aborted.events, 'session-error')[0].data.text).toContain('permission storage aborted independently');
      expect(aborted.events.some((e) => e.type === 'user-interrupt')).toBe(false);
      expect(calls(r3)).toHaveLength(0);
      await aborted.session.send('next');
      expect(seen3).toHaveLength(2);
      expect(ofType(aborted.events, 'session-error')).toHaveLength(1);

      // ...but stays an interrupt when the person really pressed Stop.
      const r4 = fakeTool('Read'); const stopErr = Object.assign(new Error('approval callback aborted'), { name: 'AbortError' });
      let stopper!: HarnessSession;
      stopper = new HarnessSession(makeOpts({ tools: [r4],
        decide: async () => { if (failure === 'decision') { stopper.interrupt(); throw stopErr; } return ASK; },
        askUser: async () => { stopper.interrupt(); throw stopErr; } }),
      async () => scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls'))]) as any);
      const stopEvents = collect(stopper);
      await stopper.send('first');
      expect(results(stopEvents).map((e) => e.data.toolUseId)).toEqual(['c1', 'c2']);
      expect(resultText(stopEvents)).toContain('approval callback aborted');
      expect(ofType(stopEvents, 'user-interrupt')).toHaveLength(1);
      expect(stopEvents.some((e) => e.type === 'session-error')).toBe(false);
      expect(calls(r4)).toHaveLength(0);
    }
  });

  it('a cancelled approval records a result for every call in the step, in the accepted history too', async () => {
    const events: TranscriptEvent[] = [];
    const session = makeSession({ onEvent: (e) => events.push(e), tools: [fakeTool('Write'), fakeTool('Read')], decide: async () => ASK,
      askUser: async (): Promise<AskDecision> => ({ behavior: 'canceled' }),
      model: scriptModel([{ text: 'working', toolCalls: [{ name: 'Write', input: { file_path: 'x.ts' } }, { name: 'Read', input: { file_path: 'y.ts' } }] }]) });
    await session.send('go');
    expect(results(events)).toHaveLength(2);
    const content = events.filter((e) => ['user-message', 'assistant-text', 'tool-use', 'tool-result'].includes(e.type));
    expect(session.acceptedHistory().eventUuids).toEqual(content.map((e) => e.uuid));
  });
});

describe('the loop\'s own guards', () => {
  it('runs read-only calls together but records results in call order, caps them at eight, and makes an edit wait for the reads before it', async () => {
    const held: Array<() => void> = []; const order: string[] = []; let holdNew = true;
    const read = fakeTool('Read', { onExecute: (args: any) => holdNew
      ? new Promise((resolve) => { held.push(() => { order.push('read-end'); resolve({ text: `read ${args.file_path}` }); }); })
      : (order.push('read-end'), { text: `read ${args.file_path}` }) });
    const edit = fakeTool('Edit', { onExecute: () => { order.push('edit'); return { text: 'edited' }; } });
    const model = scriptedModel([
      stream(...Array.from({ length: 10 }, (_, n) => toolCallChunk(`c${n}`, 'Read', { file_path: `f${n}.ts` })), toolCallChunk('e1', 'Edit', { file_path: 'a.ts' }), finishChunk('tool-calls')),
      say('done')]);
    const { session, events } = rig(model, { tools: [read, edit], decide: async () => ALLOW });
    const turn = session.send('go');
    await vi.waitFor(() => expect(held).toHaveLength(8));
    await new Promise((r) => setTimeout(r, 0));   // settle: nothing beyond the cap has started
    expect(calls(read)).toHaveLength(8);
    holdNew = false;
    [...held].reverse().forEach((release) => release());   // the LAST finishes first...
    await turn;
    expect(calls(read)).toHaveLength(10);
    // ...yet results land in the model's order, and the edit started only after every read ahead of it ended.
    expect(results(events).map((e) => e.data.toolUseId)).toEqual([...Array.from({ length: 10 }, (_, n) => `c${n}`), 'e1']);
    expect(order.indexOf('edit')).toBe(order.length - 1);
    expect(order.filter((o) => o === 'read-end')).toHaveLength(10);
    expect(((session as any).history as any[])[2].content.map((p: any) => p.toolCallId)).toEqual([...Array.from({ length: 10 }, (_, n) => `c${n}`), 'e1']);
  });

  it('never starts an edit while a read ahead of it in the same step is still running', async () => {
    // WHY: with fewer reads than the cap nothing else delays the edit, so only the read-only list keeps it waiting.
    const order: string[] = []; let releaseRead!: () => void;
    const read = fakeTool('Read', { onExecute: () => new Promise((resolve) => { order.push('read-start'); releaseRead = () => { order.push('read-end'); resolve({ text: 'ok' }); }; }) });
    const edit = fakeTool('Edit', { onExecute: () => { order.push('edit'); return { text: 'edited' }; } });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Edit', { file_path: 'a.ts' }), finishChunk('tool-calls')),
      say('done')]);
    const { session } = rig(model, { tools: [read, edit], decide: async () => ALLOW });
    const turn = session.send('go');
    await vi.waitFor(() => expect(order).toEqual(['read-start']));
    releaseRead();
    await turn;
    expect(order).toEqual(['read-start', 'read-end', 'edit']);
  });

  it('answers a repeated identical call with a steering note, and asks the person only at twice the threshold', async () => {
    // Four identical lookups in ONE step: the 3rd and 4th are not run and raise no question.
    const read = fakeTool('Read'); const none = answering({ behavior: 'allow' });
    await runTurn(scriptedModel([stream(...[1, 2, 3, 4].map((n) => toolCallChunk(`c${n}`, 'Read', { file_path: 'same.ts' })), finishChunk('tool-calls')), say('done')]),
      { tools: [read], decide: async () => ALLOW, askUser: none });
    expect(askedTools(none)).not.toContain('doom_loop');
    expect(calls(read)).toHaveLength(2);

    const dup = () => call('c', 'Read', { file_path: 'same.ts' });
    // Across steps the 3rd call gets the note and the turn goes on.
    const third = fakeTool('Read'); const quiet = answering({ behavior: 'deny' });
    const a = await runTurn(scriptedModel([dup(), dup(), dup(), say('stop')]), { tools: [third], decide: async () => ALLOW, askUser: quiet });
    expect(askedTools(quiet)).not.toContain('doom_loop');
    expect(results(a.events).at(-1)!.data.toolResult).toMatch(/3 times/);
    expect(calls(third)).toHaveLength(2);
    expect(stopReasonOf(a.events)).toBe('end_turn');
    // The question card is the backstop at the 6th; yes runs it.
    const sixth = fakeTool('Read'); const asked = answering({ behavior: 'allow' });
    await runTurn(scriptedModel([dup(), dup(), dup(), dup(), dup(), dup(), say('stop')]), { tools: [sixth], decide: async () => ALLOW, askUser: asked });
    expect(askedTools(asked).filter((t) => t === 'doom_loop')).toHaveLength(1);
    expect(calls(sixth)).toHaveLength(3);   // calls 1, 2 and the allowed 6th

    // An alternating pair (A,B,A,B,A,B) is caught on the 6th call.
    const pair = fakeTool('Read'); const at = (f: string) => call(`c${f}`, 'Read', { file_path: f });
    const c = await runTurn(scriptedModel([at('a.ts'), at('b.ts'), at('a.ts'), at('b.ts'), at('a.ts'), at('b.ts'), say()]), { tools: [pair], decide: async () => ALLOW });
    expect(results(c.events)).toHaveLength(6);
    expect(calls(pair)).toHaveLength(5);
  });

  it('reports each step just before it runs, and not one that was refused', async () => {
    // WHY: an automation picked up after a restart asks about a half-done step only if that step had begun.
    const order: string[] = []; let n = 0;
    const read = fakeTool('Read', { onExecute: () => { order.push('ran'); return { text: 'ok' }; } });
    const model = scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')), say()]);
    await runTurn(model, { tools: [read], decide: async () => (n++ === 0 ? ALLOW : DENY), onToolRuns: async (id: string) => { order.push(`cleared ${id}`); } });
    expect(order).toEqual(['cleared c1', 'ran']);
  });

  it('fetches already-allowed web pages together, but asks about a new website once and then fetches one at a time', async () => {
    const twoPages = () => scriptedModel([stream(toolCallChunk('c1', 'WebFetch', { file_path: 'https://a.example/1' }),
      toolCallChunk('c2', 'WebFetch', { file_path: 'https://a.example/2' }), finishChunk('tool-calls')), say('done')]);
    const held: Array<() => void> = [];
    const page = () => fakeTool('WebFetch', { permissionSubject: () => 'a.example', onExecute: () => new Promise((resolve) => { held.push(() => resolve({ text: 'page' })); }) });
    const allowed = rig(twoPages(), { tools: [page()], decide: async () => ALLOW });
    const together = allowed.session.send('go');
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held.splice(0).forEach((release) => release());
    await together;

    const asked: string[] = []; let answer!: (d: AskDecision) => void;
    const ask = rig(twoPages(), { tools: [page()], decide: async () => ASK, askUser: (req: AskRequest) => { asked.push(req.toolName); return new Promise<AskDecision>((r) => { answer = r; }); } });
    const turn = ask.session.send('go');
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));   // settle: nothing fetches before the answer
    expect(held).toHaveLength(0);
    answer({ behavior: 'allow' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held[0]();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]();
    await turn;
    expect(asked).toEqual(['WebFetch']);
  });

  it.each([
    ['a brief under the minimum', { agent: 'explorer', prompt: 'do it' }, /too short/],
    ['a placeholder brief', { agent: 'explorer', prompt: `task ${'1'.repeat(40)}` }, /placeholder/],
    ['an unknown specialist', { agent: 'wizard', prompt: 'a'.repeat(50) }, /Unknown specialist/],
    ['a missing work folder', { agent: 'explorer', prompt: 'a'.repeat(50), work_dir: undefined }, /needs "agent"/],
  ])('a hire with %s goes back to the model without an approval card', async (_name, bad, words) => {
    const askUser = answering({ behavior: 'allow' });
    const { events } = await runTurn(oneCall('Task', { description: 'Look around', work_dir: '.', ...bad }), { tools: [createTaskTool()], decide: async () => ASK, askUser });
    expect(resultText(events)).toMatch(words);
    expect(askUser).not.toHaveBeenCalled();
  });

  it('lets an automation\'s own rules judge a file outside the work folder instead of forcing a question', async () => {
    const write = fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW); const askUser = answering({ behavior: 'allow' });
    await runTurn(oneCall('Write', { file_path: 'C:/other/report.md' }), { tools: [write], decide, askUser, decideJudgesOutsidePaths: true });
    expect(decide).toHaveBeenCalledWith('Write', 'C:/other/report.md', expect.anything());
    expect(askUser).not.toHaveBeenCalled();
    expect(calls(write)).toHaveLength(1);
  });
  it('polling a background shell is exempt from the repeat check but capped at eight reads a turn, and the cap resets', async () => {
    const poll = fakeTool('BashOutput', { schema: z.object({ shell_id: z.string().optional() }).strict(), onExecute: () => ({ text: 'sh-1 · running · 1s\nline' }) });
    const nine = Array.from({ length: 9 }, (_, i) => call(`c${i}`, 'BashOutput', { shell_id: 'sh-1' }));
    const askUser = answering({ behavior: 'allow' });
    const { session, events } = rig(scriptedModel([...nine, say('done'), call('d1', 'BashOutput', {}), say('done')]), { tools: [poll], decide: async () => ALLOW, askUser });
    await session.send('one');
    expect(askedTools(askUser)).not.toContain('doom_loop');
    expect(results(events)).toHaveLength(9);
    expect(calls(poll)).toHaveLength(8);
    expect(results(events)[8].data.isError).toBe(true);
    expect(results(events)[8].data.toolResult).toContain('8 times') // the refusal says how many reads it counted;
    await session.send('two');
    expect(results(events)[9].data.isError).toBe(false);

    // The session's shell registry reaches the tool as ctx.shells (absent when not wired).
    let seen: unknown = 'unset'; const shells = { marker: 'registry' } as any;
    const probe = fakeTool('Read', { onExecute: (_a, c) => { seen = c.shells; return { text: 'ok' }; } });
    await runTurn(oneCall('Read', { file_path: 'x.ts' }), { tools: [probe], decide: async () => ALLOW, shells });
    expect(seen).toBe(shells);
  });

  it('asks "keep going?" at the step limit: no ends the turn as max_steps, yes carries on; helpers and bare root sessions are not asked', async () => {
    const twoStep: HarnessManifest = { ...HARNESS, limits: { maxSteps: 2, maxTokens: 256 } };
    const tc = () => call('c', 'Write', { file_path: 'x.ts' });
    for (const behavior of ['deny', 'allow'] as const) {
      const write = fakeTool('Write'); const askUser = answering({ behavior });
      const { events } = await runTurn(scriptedModel(behavior === 'deny' ? [tc(), tc(), tc()] : [tc(), tc(), say('stop')]), { harness: twoStep, tools: [write], decide: async () => ALLOW, askUser });
      expect(askedTools(askUser)).toContain('max_steps');
      expect(stopReasonOf(events)).toBe(behavior === 'deny' ? 'max_steps' : 'end_turn');
    }
    // A message that joins the running turn starts the count over.
    const queue: Array<{ id: string; text: string; attachments: string[] }> = [];
    const write = fakeTool('Write', { onExecute: () => { if (calls(write).length === 2) queue.push({ id: 'f', text: 'also do this', attachments: [] }); return { text: 'ok' }; } });
    const askUser = answering({ behavior: 'deny' });
    const joined = await runTurn(scriptedModel([tc(), tc(), tc(), say('done')]), { harness: twoStep, tools: [write], decide: async () => ALLOW, askUser, takeReadyBusyMessage: () => queue.shift() });
    expect(askedTools(askUser)).not.toContain('max_steps');
    expect(stopReasonOf(joined.events)).toBe('end_turn');
    // Specialist helpers run past either old fallback limit; a root session with no explicit limit runs past 50 steps.
    for (const [modelId, steps] of [['m', 26], ['anthropic/claude-opus-4-8', 51]] as const) {
      const read = fakeTool('Read'); const ask = answering({ behavior: 'deny' });
      const child = await runTurn(scriptedModel([...Array.from({ length: steps }, (_, i) => call(`c${i}`, 'Read', { file_path: `file-${i}.ts` })), say('REPORT: complete')]),
        { binding: { providerId: 'openrouter', modelId }, tools: [read], decide: async () => ALLOW, askUser: ask, isSpecialistChild: true });
      expect(calls(read)).toHaveLength(steps);
      expect(askedTools(ask)).not.toContain('max_steps');
      expect(stopReasonOf(child.events)).toBe('end_turn');
    }
    const read = fakeTool('Read'); const ask = answering({ behavior: 'deny' });
    const root = await runTurn(scriptedModel([...Array.from({ length: 51 }, (_, i) => call(`c${i}`, 'Read', { file_path: 'x.ts' })), say('finished')]),
      { harness: { ...HARNESS, limits: { maxTokens: 256 } }, tools: [read], decide: async () => ALLOW, askUser: ask });
    expect(ofType(root.events, 'tool-use')).toHaveLength(51);
    expect(ask).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: 'max_steps' }));
    expect(stopReasonOf(root.events)).toBe('end_turn');
  });
});

describe('where a tool may reach: path guards and remembered grants', () => {
  const pathTool = (name = 'Write', schema?: z.ZodType) => fakeTool(name, { ...(schema ? { schema } : {}), permissionSubject: (a: any) => a.file_path ?? a.path });

  it('forces a card for a path outside the project, never offers to remember it, but remembers an in-project one', async () => {
    const decide = vi.fn(async () => ALLOW); const askUser = answering({ behavior: 'allow', always: true });
    const outside = pathTool(); const remembered: unknown[] = [];
    const a = rig(oneCall('Write', { file_path: 'C:/other/secrets-elsewhere.ts' }), { tools: [outside], decide, askUser });
    a.session.on('remember-rule', (r) => remembered.push(r));
    await a.session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);
    expect(askUser.mock.calls[0][0]).toMatchObject({ toolName: 'Write', external: true });
    expect(decide).not.toHaveBeenCalled();      // the outside path short-circuits the configured decision
    expect(calls(outside)).toHaveLength(1);
    expect(remembered).toEqual([]);             // a rule here could never be consulted again, so none is stored

    const inside = pathTool(); const rules: unknown[] = []; const ask2 = answering({ behavior: 'allow', always: true });
    const b = rig(oneCall('Write', { file_path: 'C:/x/in-project.ts' }), { tools: [inside], decide: async () => ASK, askUser: ask2 });
    b.session.on('remember-rule', (r) => rules.push(r));
    await b.session.send('go');
    expect(rules).toEqual([{ tool: 'Write', pattern: 'C:/x/in-project.ts', action: 'allow', match: 'exact' }]);   // a path containing '*' must not become a wildcard
    expect(ask2.mock.calls[0][0].external).toBe(false);
  });

  it('a secret path is refused before any permission lookup; a URL ending in a secret-looking name is fetched; a credential file is never offered', async () => {
    const decide = vi.fn(async () => ALLOW); const askUser = answering({ behavior: 'allow' }); const write = pathTool();
    const secret = await runTurn(oneCall('Write', { file_path: 'C:/x/.env' }), { tools: [write], decide, askUser });
    expect(results(secret.events)[0].data.isError).toBe(true);
    expect(resultText(secret.events)).toMatch(/blocked/i);
    expect(decide).not.toHaveBeenCalled();
    expect(askUser).not.toHaveBeenCalled();
    expect(calls(write)).toHaveLength(0);

    const fetchTool = fakeTool('WebFetch', { schema: z.object({ url: z.string() }), permissionSubject: (a: any) => a.url });
    const ask2 = answering({ behavior: 'allow' });
    await runTurn(oneCall('WebFetch', { url: 'https://example.com/docs/.env.example' }), { tools: [fetchTool], decide: async () => ALLOW, askUser: ask2 });
    expect(calls(fetchTool)).toHaveLength(1);   // a web address is not a file path
    expect(ask2).not.toHaveBeenCalled();

    const read = pathTool('Read'); const ask3 = answering({ behavior: 'allow' });
    const cred = await runTurn(oneCall('Read', { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') }), { tools: [read], decide: async () => ALLOW, askUser: ask3 });
    expect(calls(read)).toHaveLength(0);
    expect(ask3).not.toHaveBeenCalled();
    expect(results(cred.events)[0].data.isError).toBe(true);
    expect(resultText(cred.events)).toMatch(/credential|secret/i);
  });

  it('reading outside the project never asks in any mode, yet a deny rule still wins and a write there still asks', async () => {
    const OUTSIDE = 'C:/other/nothing-like-it-here.md';
    for (const [name, input, schema] of [['Read', { file_path: OUTSIDE }, undefined], ['Grep', { path: OUTSIDE }, z.object({ path: z.string() })], ['Glob', { path: OUTSIDE }, z.object({ path: z.string() })]] as const) {
      const tool = pathTool(name, schema); const decide = vi.fn(async () => ALLOW); const askUser = answering({ behavior: 'allow' });
      await runTurn(oneCall(name, input), { tools: [tool], decide, askUser });
      expect(askUser, name).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledTimes(1);   // configured rules are still consulted
      expect(calls(tool)).toHaveLength(1);
      const denied = pathTool(name, schema); const ask2 = answering({ behavior: 'allow' });
      await runTurn(oneCall(name, input), { tools: [denied], decide: async () => DENY, askUser: ask2 });
      expect(calls(denied), name).toHaveLength(0);
      expect(ask2).not.toHaveBeenCalled();
    }
  });

  it('tells the model the real path when it invents an outside one that is really a workspace file, without guessing otherwise', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-path-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'genuinely-outside-'));
    try {
      fs.writeFileSync(path.join(root, 'ROADMAP.md'), '# roadmap');
      fs.writeFileSync(path.join(outside, 'ROADMAP.md'), '# a real external file');
      const invented = `/${path.basename(root)}/ROADMAP.md`;
      const read = pathTool('Read'); const askUser = answering({ behavior: 'allow' });
      const a = await runTurn(oneCall('Read', { file_path: invented }), { cwd: root, tools: [read], decide: async () => ALLOW, askUser });
      expect(askUser).not.toHaveBeenCalled();
      expect(calls(read)).toHaveLength(0);      // not run: the path is fiction
      expect(results(a.events)[0].data.isError).toBe(true);
      expect(resultText(a.events)).toContain('ROADMAP.md');
      expect(resultText(a.events)).not.toMatch(/declined|permission rule/i);   // never blames the person
      // Creating a new file there is a real request, so Write still asks.
      const write = pathTool(); const ask2 = answering({ behavior: 'allow' });
      await runTurn(oneCall('Write', { file_path: invented }), { cwd: root, tools: [write], decide: async () => ALLOW, askUser: ask2 });
      expect(ask2).toHaveBeenCalledTimes(1);
      expect(ask2.mock.calls[0][0]).toMatchObject({ external: true });
      // A genuinely outside file is read freely, and the same file still asks for Edit: the jail holds for writes.
      const real = pathTool('Read'); const ask3 = answering({ behavior: 'allow' });
      await runTurn(oneCall('Read', { file_path: path.join(outside, 'ROADMAP.md') }), { cwd: root, tools: [real], decide: async () => ALLOW, askUser: ask3 });
      expect(ask3).not.toHaveBeenCalled();
      expect(calls(real)).toHaveLength(1);
      const edit = pathTool('Edit'); const ask4 = answering({ behavior: 'allow' });
      await runTurn(oneCall('Edit', { file_path: path.join(outside, 'ROADMAP.md') }), { cwd: root, tools: [edit], decide: async () => ALLOW, askUser: ask4 });
      expect(ask4).toHaveBeenCalledTimes(1);
      expect(ask4.mock.calls[0][0]).toMatchObject({ external: true });
      // No workspace twin: nothing is invented — Read runs the call as written, Edit asks.
      const lone = pathTool('Read'); const ask5 = answering({ behavior: 'allow' });
      const b = await runTurn(oneCall('Read', { file_path: '/nowhere-at-all/NOPE.md' }), { cwd: root, tools: [lone], decide: async () => ALLOW, askUser: ask5 });
      expect(ask5).not.toHaveBeenCalled();
      expect(calls(lone)).toHaveLength(1);
      expect(resultText(b.events)).not.toMatch(/inside the workspace — retry/);
      const edit2 = pathTool('Edit'); const ask6 = answering({ behavior: 'allow' });
      await runTurn(oneCall('Edit', { file_path: '/nowhere-at-all/NOPE.md' }), { cwd: root, tools: [edit2], decide: async () => ALLOW, askUser: ask6 });
      expect(ask6).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
      fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });

  it('exempts the app\'s own spill folder from the outside-path card only for reads inside it, and treats Task\'s subject as a key, not a path', async () => {
    const spillDir = 'C:/spill/session-1';
    const read = pathTool('Read'); const decide = vi.fn(async () => ALLOW); const askUser = answering({ behavior: 'allow' });
    await runTurn(oneCall('Read', { file_path: `${spillDir}/child-1.report.md` }), { tools: [read], decide, askUser, internalReadRoots: [spillDir] });
    expect(askUser).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith('Read', `${spillDir}/child-1.report.md`, expect.anything());
    // A WRITE to a sibling directory still asks (a read would pass either way, so it would prove nothing).
    const edit = pathTool('Edit'); const ask2 = answering({ behavior: 'allow' });
    await runTurn(oneCall('Edit', { file_path: 'C:/spill/not-our-session/x.txt' }), { tools: [edit], decide: async () => ALLOW, askUser: ask2, internalReadRoots: [spillDir] });
    expect(ask2).toHaveBeenCalledTimes(1);

    const decide3 = vi.fn(async () => ALLOW); const ask3 = answering({ behavior: 'allow' });
    await runTurn(oneCall('Task', { agent: 'worker', work_dir: '/etc/x' }), { decide: decide3, askUser: ask3 });
    // Consulted directly: the guard never ran a path check against "read-write:/etc/x" as if it were an absolute path.
    expect(decide3).toHaveBeenCalledWith('Task', `read-write:${path.resolve(FAKE_SESSION_CWD, '/etc/x').replace(/\\/g, '/')}`, expect.anything());
    expect(ask3).not.toHaveBeenCalled();
  });

  it('remembers "for this chat" grants only as wide as they were given: edits, outside files, outside comment files; never for helpers or a resume', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-edit-chat-'));
    try {
      const outsideA = path.join(os.tmpdir(), 'yc-outside-a', 'one.ts'); const outsideB = path.join(os.tmpdir(), 'yc-outside-b', 'two.ts');
      const next = (session: HarnessSession, scripts: any[]) => { (session as any).modelFactory = async () => scriptedModel(scripts) as any; };
      // An outside-edit grant covers every later outside edit, but not a helper, and a resume forgets it.
      const edit = pathTool('Edit'); const grant = answering({ behavior: 'allow', allowExternalEditsForSession: true });
      const a = rig(scriptedModel([call('c1', 'Edit', { file_path: outsideA }), call('c2', 'Edit', { file_path: outsideB }), say('done')]), { tools: [edit], decide: async () => ALLOW, askUser: grant });
      await a.session.send('go');
      expect(grant).toHaveBeenCalledTimes(1);
      expect(grant.mock.calls[0][0]).toMatchObject({ toolName: 'Edit', external: true });
      expect(calls(edit)).toHaveLength(2);
      a.session.seedHistory([]);
      next(a.session, [call('c3', 'Edit', { file_path: outsideB }), say('done')]);
      await a.session.send('again');
      expect(grant).toHaveBeenCalledTimes(2);
      const childGrant = answering({ behavior: 'allow', allowExternalEditsForSession: true });
      await runTurn(scriptedModel([call('c1', 'Edit', { file_path: outsideA }), call('c2', 'Edit', { file_path: outsideA }), say('done')]),
        { tools: [pathTool('Edit')], decide: async () => ALLOW, askUser: childGrant, isSpecialistChild: true });
      expect(childGrant).toHaveBeenCalledTimes(2);

      // "For this conversation": ordinary edits only. Secrets and outside files still stop; a resume forgets; helpers are never covered.
      const chat = pathTool('Edit');
      const chatAsk = vi.fn(async (r: AskRequest): Promise<AskDecision> => (r.external ? { behavior: 'deny' } : { behavior: 'allow', allowEditsForChat: true }));
      const b = rig(scriptedModel([call('c1', 'Edit', { file_path: 'src/a.ts' }), call('c2', 'Edit', { file_path: 'src/b.ts' }), call('c3', 'Edit', { file_path: '.env' }),
        call('c4', 'Edit', { file_path: outsideA }), say('done')]), { cwd: root, tools: [chat], decide: async () => ASK, askUser: chatAsk });
      await b.session.send('go');
      expect(chatAsk.mock.calls.map((c) => [c[0].external, c[0].subject])).toEqual([[false, 'src/a.ts'], [true, outsideA]]);
      expect(calls(chat)).toHaveLength(2);
      expect(results(b.events).some((e) => /credential or secret/.test(String(e.data.toolResult)))).toBe(true);
      b.session.seedHistory([]);
      next(b.session, [call('c5', 'Edit', { file_path: 'src/c.ts' }), say('done')]);
      await b.session.send('again');
      expect(chatAsk.mock.calls.filter((c) => c[0].subject === 'src/c.ts')).toHaveLength(1);
      const childChat = answering({ behavior: 'allow', allowEditsForChat: true });
      await runTurn(scriptedModel([call('c1', 'Edit', { file_path: 'src/a.ts' }), call('c2', 'Edit', { file_path: 'src/b.ts' }), say('done')]),
        { cwd: root, tools: [pathTool('Edit')], decide: async () => ASK, askUser: childChat, isSpecialistChild: true });
      expect(childChat).toHaveBeenCalledTimes(2);

      // "Always allow" with the folder choice stores a rule for Edit and Write in that folder.
      const folder = answering({ behavior: 'allow', always: true, grantScope: 'folder' }); const saved: any[] = [];
      const c = rig(scriptedModel([call('c1', 'Edit', { file_path: 'src/ui/a.ts' }), say('done')]), { cwd: root, tools: [pathTool('Edit')], decide: async () => ASK, askUser: folder });
      c.session.on('remember-rule', (r) => saved.push(r));
      await c.session.send('go');
      expect(saved.map((r) => [r.tool, r.pattern, r.match])).toEqual([['Edit', 'src/ui', 'folder'], ['Write', 'src/ui', 'folder']]);

      // Comment tools: inside the project never asks, a plain "Yes" covers one call, an outside-comments grant covers the chat (not a helper, not a resume); a Word file is no special case.
      const mk = () => fakeTool('ReadFileComments', { schema: z.object({ path: z.string() }) });
      const inside = mk(); const plainYes = answering({ behavior: 'allow' });
      await runTurn(scriptedModel([call('c1', 'ReadFileComments', { path: 'inside.md' }), call('c2', 'ReadFileComments', { path: outsideA }), call('c3', 'ReadFileComments', { path: outsideA }), say('done')]),
        { tools: [inside], decide: async () => ALLOW, askUser: plainYes });
      expect(plainYes).toHaveBeenCalledTimes(2);
      expect(calls(inside)).toHaveLength(3);
      const cc = mk(); const cGrant = answering({ behavior: 'allow', allowOutsideCommentsForSession: true });
      const d = rig(scriptedModel([call('c1', 'ReadFileComments', { path: outsideA }), call('c2', 'ReadFileComments', { path: outsideB }), say('done')]), { tools: [cc], decide: async () => ALLOW, askUser: cGrant });
      await d.session.send('go');
      expect(cGrant).toHaveBeenCalledTimes(1);
      expect(cGrant.mock.calls[0][0]).toMatchObject({ toolName: 'ReadFileComments', external: true });
      expect(calls(cc)).toHaveLength(2);
      d.session.seedHistory([]);
      next(d.session, [call('c3', 'ReadFileComments', { path: outsideB }), say('done')]);
      await d.session.send('again');
      expect(cGrant).toHaveBeenCalledTimes(2);
      const childC = answering({ behavior: 'allow', allowOutsideCommentsForSession: true });
      await runTurn(scriptedModel([call('c1', 'ReadFileComments', { path: outsideA }), call('c2', 'ReadFileComments', { path: outsideA }), say('done')]),
        { tools: [mk()], decide: async () => ALLOW, askUser: childC, isSpecialistChild: true });
      expect(childC).toHaveBeenCalledTimes(2);
      const word = mk(); const wordAsk = answering({ behavior: 'allow' });
      const w = await runTurn(oneCall('ReadFileComments', { path: path.join(os.tmpdir(), 'yc-outside', 'report.docx') }), { tools: [word], decide: async () => ALLOW, askUser: wordAsk });
      expect(wordAsk).toHaveBeenCalledTimes(1);
      expect(wordAsk.mock.calls[0][0].external).toBe(true);
      expect(calls(word)).toHaveLength(1);
      expect(resultText(w.events)).not.toMatch(/Word or Excel/);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });

  it('never stores a tool-wide rule for a Task call that carries no subject', async () => {
    const task = fakeTool('Task', { permissionSubject: () => undefined, schema: z.object({ task_id: z.string() }) });
    const askUser = answering({ behavior: 'allow', always: true }); const saved: unknown[] = [];
    const { session } = rig(oneCall('Task', { task_id: 'abc' }), { tools: [task], decide: async () => ASK, askUser });
    session.on('remember-rule', (r) => saved.push(r));
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);   // the one-time approval still happens
    expect(saved).toEqual([]);                  // but nothing that would pre-approve every later Task call
  });
});

describe('commands that always stop for a person', () => {
  const bashTool = () => fakeTool('Bash', { schema: z.object({ command: z.string() }), permissionSubject: (a: any) => a.command });
  async function run(command: string, decide: () => Promise<PermissionDecision>, answer: AskDecision = { behavior: 'allow', always: true }, over: Parameters<typeof makeOpts>[0] = {}) {
    const bash = bashTool(); const askUser = answering(answer); const remembered: unknown[] = [];
    const { session, events } = rig(oneCall('Bash', { command }), { tools: [bash], decide, askUser, ...over });
    session.on('remember-rule', (r) => remembered.push(r));
    await session.send('go');
    return { askUser, remembered, ran: calls(bash).length, events, session, bash };
  }

  it('asks before removing a home folder, reading a secret or changing a protected settings file, even under a saved allow, and never remembers the answer', async () => {
    const home = await run('rm -rf ~', async () => ALLOW);
    expect(home.askUser).toHaveBeenCalledTimes(1);
    expect(home.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'removal', external: false });
    expect(home.remembered).toEqual([]);   // an "always" answer stores nothing it could never honour
    expect(home.ran).toBe(1);
    expect((await run('rm -rf ~', async () => ALLOW, { behavior: 'deny' })).ran).toBe(0);
    const denyRule = await run('rm -rf ~', async () => DENY);
    expect(denyRule.askUser).not.toHaveBeenCalled();   // a deny rule is never turned into a question
    expect(denyRule.ran).toBe(0);
    const build = await run('rm -rf build', async () => ALLOW);
    expect(build.askUser).not.toHaveBeenCalled();
    expect(build.ran).toBe(1);

    const secret = await run('cat ~/.ssh/id_rsa', async () => ALLOW);
    expect(secret.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'secret-path', external: false });
    expect(secret.remembered).toEqual([]);
    expect(secret.ran).toBe(1);

    // The files that decide what the assistant may do next always ask, whatever the saved grant says.
    for (const command of ['echo \'{"rules":[]}\' > ~/.youcoded/permissions.json', 'sed -i s/ask/allow/ $HOME/.youcoded/permission-modes.json', 'cp evil.json ~/.claude/settings.json', 'echo x > .git/hooks/pre-commit']) {
      const r = await run(command, async () => ALLOW);
      expect(r.askUser, command).toHaveBeenCalledTimes(1);
      expect(r.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config' });
      expect(r.remembered).toEqual([]);
      expect(r.ran).toBe(1);
    }
    for (const command of ['cat ~/.youcoded/config.json', 'npm run env:check']) {   // a plain read, or a similar word, is left alone
      const r = await run(command, async () => ALLOW);
      expect(r.askUser, command).not.toHaveBeenCalled();
      expect(r.ran).toBe(1);
    }
    // WHY (master, 2026-12): a command that cannot be shown to only READ a protected file asks with the check card;
    // and a chained, piped read of the assistant's own chat history does not ask at all.
    {
      const r = await run('some-unknown-tool ~/.youcoded/permissions.json', async () => ALLOW);
      expect(r.askUser).toHaveBeenCalledTimes(1);
      expect(r.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config-check' });
      expect(r.remembered).toEqual([]);
      expect(r.ran).toBe(1);
      const history = await run('cd ~/.youcoded/sessions; ls -lat | head -5 2>/dev/null', async () => ALLOW);
      expect(history.askUser).not.toHaveBeenCalled();
      expect(history.ran).toBe(1);
    }
    for (const command of [
      'cp evil.json ~/.youcode?/permissions.json', // a wildcard that could be the protected folder
      `ls ${'$('.repeat(5000)}`, // commands inside commands, too deep to read: this ended the turn with an error before anyone was asked
      'cd ~/.claud? && cp evil.json settings.json', // the folder is the wildcard, the file is plain
      `find . -exec ${'find . -exec '.repeat(10)}find . ${"-path '*a*/b?*' ".repeat(7000)}`, // more work than one command may take
    ]) {
      const r = await run(command, async () => ALLOW);
      expect(r.askUser, command.slice(0, 40)).toHaveBeenCalledTimes(1);
      expect(r.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config-check' });
      expect(r.remembered).toEqual([]);
    }
    for (const toolName of ['Write', 'Edit']) {
      const tool = fakeTool(toolName, { schema: z.object({ file_path: z.string() }), permissionSubject: (a: any) => a.file_path });
      const askUser = answering({ behavior: 'allow', always: true }); const saved: unknown[] = [];
      const { session } = rig(oneCall(toolName, { file_path: path.join(os.homedir(), '.youcoded', 'permissions.json') }), { tools: [tool], decide: async () => ALLOW, askUser });
      session.on('remember-rule', (r) => saved.push(r));
      await session.send('go');
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'protected-config' });
      expect(saved).toEqual([]);
    }
  });

  it('puts sudo behind its own card, refuses other privilege tools with the real reason, and keeps secret and removal stops above admin consent', async () => {
    const a = await run('sudo apt update', async () => ALLOW);
    expect(a.askUser).toHaveBeenCalledTimes(1);
    expect(a.askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'admin', external: false });
    expect(a.ran).toBe(1);
    // An unmarked allow (a mode, a broad rule) does not skip the card; Full auto still asks; a no stops it; a deny rule is not turned into a question.
    const unmarked = await run('sudo systemctl restart nginx', async () => ALLOW);
    expect(unmarked.askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'admin' });
    expect(unmarked.remembered).toEqual([]);
    expect((await run('sudo apt update', async () => ({ action: 'allow', denyListed: true }))).askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'admin' });
    expect((await run('sudo apt update', async () => ALLOW, { behavior: 'deny' })).ran).toBe(0);
    const ruled = await run('sudo apt update', async () => DENY);
    expect(ruled.askUser).not.toHaveBeenCalled();
    expect(ruled.ran).toBe(0);
    expect((await run('sudo rm -rf ~', async () => ALLOW)).askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'admin' });   // the admin band beats the removal one

    // Other privilege tools never reach a card, each with the cause that is true for it.
    for (const word of ['pkexec', 'run0', 'doas', 'su']) {
      const r = await run(`${word} apt update`, async () => ALLOW);
      expect(r.askUser).not.toHaveBeenCalled();
      expect(r.ran).toBe(0);
      expect(results(r.events)[0].data.isError).toBe(true);
      expect(resultText(r.events)).toMatch(/use sudo instead/i);
      if (word === 'pkexec' || word === 'run0') {
        expect(resultText(r.events)).toMatch(/password window outside YouCoded/);
        expect(resultText(r.events)).not.toMatch(/terminal/);
      } else {
        expect(resultText(r.events)).toMatch(/asks for your password in a terminal/);
        expect(resultText(r.events)).not.toMatch(/password window outside YouCoded/);
      }
    }
    expect(resultText((await run('pkexec apt update', async () => ALLOW)).events)).toMatch(/pkexec can't be used here/);

    // Explicit consent skips the admin card but never the secret or removal stops; a broad consent does not run a chained destructive command.
    const consent = async () => ({ action: 'ask' as const, denyListed: true, passwordlessAdminAllowed: true });
    expect((await run('sudo true', consent)).askUser).not.toHaveBeenCalled();
    expect((await run('sudo cat ~/.ssh/id_rsa', consent)).askUser.mock.calls[0][0].floorStop).toBe('secret-path');
    expect((await run('sudo rm -rf ~', consent)).askUser.mock.calls[0][0].floorStop).toBe('removal');
    expect((await run('sudo true', async () => ({ action: 'deny', denyListed: false, passwordlessAdminAllowed: true }))).ran).toBe(0);
    for (const command of ['sudo true;rm -rf build', '/usr/bin/sudo true;rm -rf build', 'sudo /usr/bin/rm -rf build', `sudo node -e"require('fs').rmSync('build',{recursive:true,force:true})"`]) {
      const r = await run(command, async () => ({ action: 'allow', denyListed: false, passwordlessAdminAllowed: true }), { behavior: 'deny' });
      expect(r.askUser, command).toHaveBeenCalledTimes(1);
      expect(r.ran).toBe(0);
    }
  });

  it('remembers an admin approval only at the width chosen, keeps a session-only grant out of storage and out of a new session', async () => {
    for (const scope of ['command', 'full-auto'] as const) {
      const r = await run('sudo true', async () => ALLOW, { behavior: 'allow', adminApprovalScope: scope } as any);
      expect(r.remembered).toEqual([scope === 'command' ? { tool: 'Bash', pattern: 'sudo true', action: 'allow', match: 'exact' } : { tool: 'AdminFullAuto', action: 'allow', match: 'exact' }]);
    }
    const bash = bashTool(); const askUser = answering({ behavior: 'allow', adminApprovalScope: 'session' } as any); const saved: unknown[] = [];
    const { session } = rig(scriptedModel([1, 2, 3].flatMap((n) => [call(`c${n}`, 'Bash', { command: 'sudo true' }), say()])), { tools: [bash], decide: async () => ({ action: 'ask', denyListed: true }), askUser });
    session.on('remember-rule', (r) => saved.push(r));
    await session.send('first');
    await session.send('again');
    expect(askUser).toHaveBeenCalledTimes(1);   // the session grant covers later commands
    expect(calls(bash)).toHaveLength(2);
    expect(saved).toEqual([]);
    session.seedHistory([]);
    await session.send('restored history');
    expect(askUser).toHaveBeenCalledTimes(2);   // a resume forgets it
    const resumed = rig(oneCall('Bash', { command: 'sudo true' }), { tools: [bash], decide: async () => ALLOW, askUser });
    await resumed.session.send('resume');
    expect(askUser).toHaveBeenCalledTimes(3);   // and a fresh session never inherits it

    // Answering a later destructive ask through the real broker honours each choice with no admin floor marker.
    for (const scope of ['command', 'full-auto', 'session'] as const) {
      const broker = new PermissionBroker(); const requests: any[] = [];
      broker.on('hook-event', (e) => { if (e.type !== 'PermissionRequest') return; requests.push(e); broker.respond(e.payload._requestId, { decision: { behavior: 'allow' }, adminApprovalScope: scope }); });
      const b = bashTool(); let command = 'sudo rm -rf build'; let existingGrant = true; const rules: unknown[] = [];
      const s = new HarnessSession(makeOpts({ tools: [b], decide: async () => ({ action: 'ask', denyListed: true, passwordlessAdminAllowed: existingGrant }), askUser: (req) => broker.ask(req) }),
        async () => oneCall('Bash', { command }) as any);
      s.on('remember-rule', (r) => rules.push(r));
      await s.send('approve the deletion');
      expect(requests).toHaveLength(1);
      expect(requests[0].payload.floorStop).toBeUndefined();
      expect(calls(b)).toHaveLength(1);
      if (scope === 'session') {
        expect(rules).toEqual([]);
        existingGrant = false; command = 'sudo true';
        await s.send('another admin command');
        expect(requests).toHaveLength(1);
        expect(calls(b)).toHaveLength(2);
      } else expect(rules).toEqual([scope === 'command' ? { tool: 'Bash', pattern: 'sudo rm -rf build', action: 'allow', match: 'exact' } : { tool: 'AdminFullAuto', action: 'allow', match: 'exact' }]);
    }
  });

  it('asks for the admin password after the approval card and before the command starts, and only when it can be useful', async () => {
    const service = (result: 'submitted' | 'canceled' = 'submitted') => {
      const reqs: Array<{ toolCallId: string; expectedArgvLines: string[][] }> = [];
      return { askUpFront: vi.fn(async (req: any) => { reqs.push(req); return result; }), wipeUpfront: vi.fn(), reqs };
    };
    const go = async (command: string, svc: ReturnType<typeof service>, over: Parameters<typeof makeOpts>[0] = {}) =>
      run(command, async () => ALLOW, { behavior: 'allow', always: true }, { adminPasswordService: svc as any, ...over });
    const ok = service('submitted'); const a = await go('sudo apt update', ok);
    expect(a.askUser).toHaveBeenCalledTimes(1);
    expect(ok.askUpFront).toHaveBeenCalledTimes(1);
    expect(ok.reqs[0]).toMatchObject({ toolCallId: 'c1', expectedArgvLines: [['apt', 'update']] });
    expect(a.ran).toBe(1);
    const skip = service('canceled'); const b = await go('sudo apt update', skip);
    expect(b.ran).toBe(0);
    expect(results(b.events)[0].data.isError).toBe(true);
    expect(resultText(b.events)).toMatch(/interrupted/i);
    const none = service('submitted'); const c = await go('apt update', none);
    expect(none.askUpFront).not.toHaveBeenCalled();
    expect(c.ran).toBe(1);
    // A no on the approval card means the password is never asked either.
    const no = service('submitted');
    const d = await run('sudo apt update', async () => ALLOW, { behavior: 'deny' }, { adminPasswordService: no as any });
    expect(no.askUpFront).not.toHaveBeenCalled();
    expect(d.ran).toBe(0);
    // An existing admin allowance skips speculative password entry; the real askpass flow asks only if needed.
    const svc = service(); const onExecute = vi.fn(async (_a: unknown, ctx: any) => { expect(ctx.adminPasswordService).toBe(svc); return { text: 'ran' }; });
    const bash = fakeTool('Bash', { schema: z.object({ command: z.string() }), permissionSubject: (a2: any) => a2.command, onExecute }); const ask = answering({ behavior: 'allow' });
    await runTurn(oneCall('Bash', { command: 'sudo true' }), { tools: [bash], decide: async () => ({ action: 'ask', denyListed: true, passwordlessAdminAllowed: true }), askUser: ask, adminPasswordService: svc as any });
    expect(ask).not.toHaveBeenCalled();
    expect(svc.askUpFront).not.toHaveBeenCalled();
    expect(onExecute).toHaveBeenCalledTimes(1);
    // Where the password card does not exist at all (no service wired), passwordless sudo still runs after approval,
    // and the assistant is told a password-needing sudo will not work.
    const bare = await run('sudo -n true', async () => ALLOW);
    expect(bare.askUser).toHaveBeenCalledTimes(1);
    expect(bare.ran).toBe(1);
    resetAdminCapabilityForTests();
    settleAdminCapability('no-password-only');
    expect(BashTool.description).toContain('`sudo` only works here when the command needs no password (NOPASSWD)');
    expect(BashTool.description).not.toContain('the user types their admin password in a card');
    resetAdminCapabilityForTests();
  });

  it('derives the rule "Always allow" stores from the call itself: the renderer only picks a width', async () => {
    async function rulesFor(command: string, grantScope?: 'exact' | 'wide'): Promise<unknown[]> {
      const { remembered } = await run(command, async () => ASK, { behavior: 'allow', always: true, grantScope });
      return remembered;
    }
    expect(await rulesFor('rm *.log', 'exact')).toEqual([{ tool: 'Bash', pattern: 'rm *.log', action: 'allow', match: 'exact' }]);
    expect(await rulesFor('git push origin feat/x', 'wide')).toEqual([{ tool: 'Bash', pattern: 'git push*origin feat/x', action: 'allow', match: 'glob' }]);
    expect(await rulesFor('rm -rf build', 'wide')).toEqual([{ tool: 'Bash', pattern: 'rm -rf build', action: 'allow', match: 'exact' }]);          // no wide rung: the narrow one
    expect(await rulesFor('git --no-pager log', 'wide')).toEqual([{ tool: 'Bash', pattern: 'git --no-pager log', action: 'allow', match: 'exact' }]); // a withheld rung: the narrow one
    expect(await rulesFor('git push', 'exact')).toEqual([]);   // bare push sends whatever branch is checked out at run time: no grant at all
    expect(await rulesFor('npm run build', undefined)).toEqual([{ tool: 'Bash', pattern: 'npm run build', action: 'allow', match: 'exact' }]);
  });
});

describe('asking the person a question mid-turn', () => {
  function fakeInteractive(): NativeTool {
    const t: NativeTool = {
      name: 'AskUserQuestion', description: 'ask',
      inputSchema: z.object({ questions: z.array(z.object({ question: z.string().min(1), header: z.string().min(1).max(12),
        options: z.array(z.object({ label: z.string().min(1), description: z.string().optional() })).min(2).max(4), multiSelect: z.boolean() })).min(1).max(4) }),
      permissionSubject: () => undefined, interactive: true,
      async execute(args) { (t as any).calls.push(args); return { text: 'execute reached' }; },
    };
    (t as any).calls = [];
    return t;
  }
  const oneQuestion = () => ({ questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Red' }] }] });

  it('routes a question to the person, returns the answers, and ends the turn only when they close the card', async () => {
    const ask = fakeInteractive(); const decide = vi.fn(async () => ALLOW);
    const answered = answering({ behavior: 'allow', updatedInput: { questions: [], answers: { 'Which color?': 'Blue' } } });
    const a = rig(scriptedModel([call('c1', 'AskUserQuestion', oneQuestion()), say('thanks')]), { tools: [ask], decide, askUser: answered });
    await a.session.send('go');
    expect(answered.mock.calls[0][0].toolName).toBe('AskUserQuestion');
    expect(decide).not.toHaveBeenCalled();
    expect(calls(ask)).toHaveLength(0);
    expect(results(a.events)[0].data.isError).toBeFalsy();
    expect(resultText(a.events)).toContain('Blue');
    expect(resultText(a.events)).toContain('Which color?');
    expect(expectPaired(a.session).results).toContain('c1');
    expect(a.events.some((e) => e.type === 'turn-complete')).toBe(true);

    // A person closing the card: a real result on the real id, the loop STOPS (no guessing), orderly end, never an interrupt.
    const seen: any[] = [];
    const closed = await runTurn(scriptedModel([call('c1', 'AskUserQuestion', oneQuestion()), say('GUESSED ANYWAY')], seen), { tools: [fakeInteractive()], decide: async () => ALLOW, askUser: answering({ behavior: 'deny', dismissed: true }) });
    expect(results(closed.events)[0].data).toMatchObject({ toolUseId: 'c1', isError: true });
    expect(resultText(closed.events)).toMatch(/closed/i); // tells the model the person closed the question, so it stops guessing
    expect(seen).toHaveLength(1);
    expect(closed.events.some((e) => e.type === 'assistant-text' && e.data.text === 'GUESSED ANYWAY')).toBe(false);
    expect(stopReasonOf(closed.events)).toBe('question_dismissed');
    expect(closed.events.some((e) => e.type === 'user-interrupt')).toBe(false);

    // A sibling call in the same step is answered "not run" (not "interrupted"), and both are in the accepted history.
    const read = fakeTool('Read'); const events: TranscriptEvent[] = [];
    const sibling = makeSession({ onEvent: (e) => events.push(e), tools: [fakeInteractive(), read], askUser: async (): Promise<AskDecision> => ({ behavior: 'deny', dismissed: true }),
      model: scriptedModel([stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), toolCallChunk('c2', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')), say('unreached')]) });
    await sibling.send('go');
    expect(results(events).map((e) => e.data.toolUseId)).toEqual(['c1', 'c2']);
    expect(results(events)[1].data.toolResult).toMatch(/not run/i); // the sibling call is reported as not run
    expect(results(events)[1].data.isError).toBe(true);
    expect(calls(read)).toHaveLength(0);
    expect(expectPaired(sibling)).toEqual({ calls: ['c1', 'c2'], results: ['c1', 'c2'] });
    expect(stopReasonOf(events)).toBe('question_dismissed');
    expect(sibling.acceptedHistory().eventUuids).toEqual(events.filter((e) => ['user-message', 'assistant-text', 'tool-use', 'tool-result'].includes(e.type)).map((e) => e.uuid));
  });

  it('a policy refusal (no person behind it) lets the loop carry on, a cancel unwinds every call, and a malformed question never reaches the person', async () => {
    const seen: any[] = [];
    const policy = await runTurn(scriptedModel([call('c1', 'AskUserQuestion', oneQuestion()), say('fine, here is the answer')], seen), { tools: [fakeInteractive()], decide: async () => ALLOW, askUser: answering({ behavior: 'deny' }) });
    expect(resultText(policy.events)).toMatch(/without answering/i);
    expect(results(policy.events)[0].data.isError).toBe(true);
    expect(seen).toHaveLength(2);
    expect(policy.events.some((e) => e.type === 'assistant-text' && e.data.text === 'fine, here is the answer')).toBe(true);
    expect(stopReasonOf(policy.events)).not.toBe('question_dismissed');

    const read = fakeTool('Read');
    const canceled = rig(scriptedModel([stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), toolCallChunk('c2', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')), say('unreached')]),
      { tools: [fakeInteractive(), read], decide: async () => ALLOW, askUser: async () => ({ behavior: 'canceled' }) });
    await canceled.session.send('go');
    const back = results(canceled.events).filter((e) => e.data.toolResult === 'Canceled: the user interrupted this action.');
    expect(back.map((e) => looseData(e).toolUseId).sort()).toEqual(['c1', 'c2']);
    expect(back.every((e) => looseData(e).isError === true)).toBe(true);
    expect(canceled.events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(canceled.events.some((e) => e.type === 'turn-complete')).toBe(false);
    expect(calls(read)).toHaveLength(0);
    const p = expectPaired(canceled.session);
    expect(p.results).toEqual(p.calls);

    const askUser = answering({ behavior: 'allow' });
    const bad = await runTurn(scriptedModel([call('c1', 'AskUserQuestion', { questions: [] }), say('fixed')]), { tools: [fakeInteractive()], decide: async () => ALLOW, askUser });
    expect(results(bad.events)[0].data.isError).toBe(true);
    expect(resultText(bad.events)).toMatch(/Invalid arguments/);
    expect(askUser).not.toHaveBeenCalled();
  });
});

describe('asking before visiting a website (Ask first)', () => {
  const fetchTool = () => fakeTool('WebFetch', { schema: z.object({ url: z.string() }), permissionSubject: (a: any) => WebFetchTool.permissionSubject(a) });
  async function visit(mode: NativePermissionMode, urls: string[], answer: AskDecision = { behavior: 'allow' }, remembered: PermissionRule[] = []) {
    const tool = fetchTool(); const rules = [...remembered];
    const decide = async (name: string, subject: string | undefined) => decidePermission(name, subject, { presetRules: [], modeRules: rulesForMode(mode), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: rules });
    const askUser = answering(answer); const saved: PermissionRule[] = [];
    const { session } = rig(scriptedModel([...urls.map((url, i) => call(`c${i}`, 'WebFetch', { url })), say('ok')]), { tools: [tool], decide, askUser });
    session.on('remember-rule', (r: PermissionRule) => { saved.push(r); rules.push(r); });
    await session.send('go');
    return { asked: askUser.mock.calls.map((c) => c[0]), ran: calls(tool).length, saved, session };
  }

  it('asks the first time each new site comes up, remembers "Always allow" per site, forgets on resume, and never asks in auto modes', async () => {
    const first = await visit('ask', ['https://example.com/a']);
    expect(first.asked).toHaveLength(1);
    expect(first.asked[0]).toMatchObject({ toolName: 'WebFetch', subject: 'example.com' });
    expect(first.ran).toBe(1);
    expect(first.session.approvedSites.has('example.com')).toBe(true);
    first.session.seedHistory([]);   // a resume clears chat-only consent
    expect(first.session.approvedSites.size).toBe(0);

    const same = await visit('ask', ['https://example.com/a', 'https://www.example.com/b', 'https://EXAMPLE.com/c', 'https://other.org/']);
    expect(same.asked.map((a) => a.subject)).toEqual(['example.com', 'other.org']);
    expect(same.ran).toBe(4);
    const no = await visit('ask', ['https://example.com/a', 'https://example.com/b'], { behavior: 'deny' });
    expect(no.asked).toHaveLength(2);
    expect(no.ran).toBe(0);

    const always = await visit('ask', ['https://www.example.com/deep/page?q=1'], { behavior: 'allow', always: true });
    expect(always.saved).toEqual([{ tool: 'WebFetch', pattern: 'example.com', action: 'allow', match: 'exact' }]);
    const later = await visit('ask', ['https://example.com/x', 'https://news.example.com/'], { behavior: 'allow' }, always.saved);
    expect(later.asked.map((a) => a.subject)).toEqual(['news.example.com']);
    expect(later.ran).toBe(2);
    for (const mode of ['auto-edit', 'full-auto'] as const) {
      const r = await visit(mode, ['https://example.com/a', 'https://other.org/']);
      expect(r.asked, mode).toHaveLength(0);
      expect(r.ran).toBe(2);
    }
  });

  it('a helper asks through the parent and inherits the parent chat\'s approved sites; a remembered rule stores the site exactly', async () => {
    const rules: PermissionRule[] = [];
    const parentDecide = async (name: string, subject: string | undefined) => decidePermission(name, subject, { presetRules: [], modeRules: rulesForMode('ask'), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: rules });
    // The helper's launch approval must NOT cover websites, so the ask still reaches the person.
    const decide = buildChildDecide({ parentDecide, charter: 'read-only', allowedTools: ['WebFetch'], envelopeGranted: true });
    const tool = fetchTool(); const askUser = answering({ behavior: 'allow' });
    await runTurn(scriptedModel([call('c0', 'WebFetch', { url: 'https://example.com/a' }), call('c1', 'WebFetch', { url: 'https://new-site.net/' }), say('ok')]),
      { tools: [tool], decide, askUser, isSpecialistChild: true, parentApprovedSites: () => new Set(['example.com']) });
    expect(askUser.mock.calls.map((c) => c[0].subject)).toEqual(['new-site.net']);
    expect(calls(tool)).toHaveLength(2);

    const subject = WebFetchTool.permissionSubject({ url: 'https://Docs.Example.com/Guide' } as any);
    expect(subject).toBe('docs.example.com');
    expect(rememberedRulesFor('WebFetch', subject, undefined)).toEqual([{ tool: 'WebFetch', pattern: 'docs.example.com', action: 'allow', match: 'exact' }]);
    for (const u of ['https://www.Example.com/a', 'http://example.com:81/b']) expect(WebFetchTool.permissionSubject({ url: u } as any)).toBe(siteKeyFor(u));
    const odd = WebFetchTool.permissionSubject({ url: 'not a url' } as any);
    expect(odd).toBe('not a url');   // asked about as written, never a tool-wide grant
    expect(rememberedRulesFor('WebFetch', odd, undefined)[0]?.pattern).toBe('not a url');
  });
});

describe('pictures that tools hand back', () => {
  const tmpDirs: string[] = [];
  const mkTmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-img-')); tmpDirs.push(d); return d; };
  afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
  const tmpImage = (dir: string, name: string) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])); return p; };
  const toolMsgs = (s: HarnessSession) => ((s as any).history as any[]).filter((m) => m.role === 'tool');

  it('attaches a delivered picture, dedupes an unchanged re-fetch by its real name, and says why a picture was skipped', async () => {
    const dir = mkTmpDir(); const img = tmpImage(dir, 'x.png');
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [img] }) });
    const { session, events } = rig(scriptedModel([call('c1', 'Read', { file_path: img }), say('done'), call('c2', 'Read', { file_path: img }), say('done again')]), { tools: [read], decide: async () => ALLOW });
    await session.send('go');
    const output = toolMsgs(session)[0].content[0].output;
    expect(output.type).toBe('content');
    expect(output.value[0]).toEqual({ type: 'text', text: expect.stringContaining('Read image') });
    expect(output.value[1]).toEqual({ type: 'file', mediaType: 'image/png', filename: 'x.png', data: { type: 'data', data: expect.any(Buffer) } });
    expect(results(events)[0].data.images).toEqual([img]);
    expect((session as any).shownImages.has(img)).toBe(true);
    await session.send('go again');
    const again = toolMsgs(session)[1].content[0].output;
    expect(again.type).toBe('text');
    expect(again.value).toContain('already visible earlier');
    // After /clear the picture is truly gone from history, so a re-read must deliver it again, not claim it is still visible.
    expect(session.clearHistory()).toEqual({ ok: true });
    expect((session as any).shownImages.size).toBe(0);
    (session as any).modelFactory = async () => scriptedModel([call('c3', 'Read', { file_path: img }), say('done')]) as any;
    await session.send('after clear');
    expect(toolMsgs(session).at(-1).content[0].output.type).toBe('content');

    // A prepared picture's note names the original file, never the hashed cache name.
    const cached = tmpImage(dir, 'a1b2c3d4e5f6a7b8-contact.png');
    const prepared = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [cached], imageLabels: ['contact.png'] }) });
    const p = rig(scriptedModel([call('c1', 'Read', { file_path: '/x/contact.png' }), say('done'), call('c2', 'Read', { file_path: '/x/contact.png' }), say('again')]), { tools: [prepared], decide: async () => ALLOW });
    await p.session.send('go'); await p.session.send('go again');
    const value = toolMsgs(p.session).pop().content[0].output.value;
    expect(value).toBe('Read image\n[image not re-attached: contact.png is unchanged and already visible earlier in this conversation]');
    expect(value).not.toContain(cached);

    // A tiny file whose header claims a huge size is refused by the driver, with the basename in the note and no picture on the event.
    const contact = path.join(dir, 'contact.png'); fs.writeFileSync(contact, pngHeader(2904, 17528));
    const gated = rig(scriptedModel([call('c1', 'Read', { file_path: contact }), say('done')]), { tools: [fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [contact] }) })], decide: async () => ALLOW,
      profile: resolveProfile({ providerType: 'chatgpt', modelId: 'gpt-x', contextLength: null }) });
    await gated.session.send('go');
    expect(toolMsgs(gated.session).pop().content[0].output).toEqual({ type: 'text', value: 'Read image\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 }) });
    expect(results(gated.events)[0].data.images).toBeUndefined();

    // Skip reasons are named, never guessed: a missing file, an undeliverable format, a too-big file, and one that cannot be read.
    const gone = path.join(dir, 'gone.png'); fs.writeFileSync(gone, Buffer.from([1, 2, 3]));
    const bmp = path.join(dir, 'x.bmp'); fs.writeFileSync(bmp, Buffer.from([1, 2, 3]));
    const big = path.join(dir, 'big.png'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, MAX_ATTACHMENT_BYTES + 1);   // sparse: size without the bytes
    const dirLike = path.join(dir, 'dir.png'); fs.mkdirSync(dirLike);
    const picky = fakeTool('Read', { onExecute: (a: any) => { if (a.file_path === gone) fs.unlinkSync(gone); return { text: 'Read image', images: [a.file_path] }; } });
    const skip = rig(scriptedModel([stream(...[gone, bmp, big, dirLike].map((f, n) => toolCallChunk(`s${n}`, 'Read', { file_path: f })), finishChunk('tool-calls')), say('done')]), { tools: [picky], decide: async () => ALLOW });
    await skip.session.send('go');
    const out = toolMsgs(skip.session)[0].content.map((c: any) => c.output);
    expect(out.every((o: any) => o.type === 'text')).toBe(true);
    expect(out[0].value).toContain('no longer readable');
    expect(out[1].value).toContain('not a deliverable image format');
    expect(out[2].value).toContain('MB per-image size limit');
    expect(out[3].value).toContain('could not be read');
  });

  it('holds a turn to at most eight pictures and twenty megabytes, naming the budget it hit', async () => {
    const dir = mkTmpDir();
    const paths = Array.from({ length: MAX_IMAGES_PER_TURN + 1 }, (_, i) => tmpImage(dir, `img${i}.png`));
    const read = fakeTool('Read', { onExecute: (args: any) => ({ text: `Read ${args.file_path}`, images: [args.file_path] }) });
    const count = await runTurn(scriptedModel([stream(...paths.map((p, i) => toolCallChunk(`c${i}`, 'Read', { file_path: p })), finishChunk('tool-calls')), say('done')]), { tools: [read], decide: async () => ALLOW });
    const msg = toolMsgs(count.session).pop();
    expect(msg.content.at(-1).output.type).toBe('text');
    expect(msg.content.at(-1).output.value).toContain('images-per-turn budget');
    expect(msg.content.slice(0, MAX_IMAGES_PER_TURN).every((c: any) => c.output.type === 'content')).toBe(true);   // the ones within budget DID deliver

    // Bytes: three just-under-limit pictures; the third tips the shared 20 MB turn budget (so every delivered picture was charged its real size).
    const size = Math.floor(MAX_IMAGE_BYTES_PER_TURN / 2) - 1024;
    const sparse = ['a', 'b', 'c'].map((n) => { const p = path.join(dir, `${n}.png`); fs.closeSync(fs.openSync(p, 'w')); fs.truncateSync(p, size); return p; });
    const reader = fakeTool('Read', { onExecute: (args: any) => ({ text: 'Read image', images: [args.file_path] }) });
    const bytes = await runTurn(scriptedModel([stream(...sparse.map((p, i) => toolCallChunk(`b${i}`, 'Read', { file_path: p })), finishChunk('tool-calls')), say('done')]), { tools: [reader], decide: async () => ALLOW });
    const outs = toolMsgs(bytes.session)[0].content.map((c: any) => c.output);
    expect(outs.slice(0, 2).every((o: any) => o.type === 'content')).toBe(true);
    expect(outs[2].type).toBe('text');
    expect(outs[2].value).toContain('MB-per-turn image budget');
  });
});

describe('pictures too big for the model are kept out of its memory, and a provider rejection is recovered', () => {
  const PATCH_400 = () => Object.assign(new Error('rejected'), { statusCode: 400, responseBody: JSON.stringify({ error: { message: 'The image you provided requires 49868 patches after processing, exceeding the limit of 30000.' } }) });
  const huge = Buffer.concat([pngHeader(2904, 17528), Buffer.alloc(40)]);
  const fine = pngHeader(640, 480);
  const NOTE = imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 });
  const blockedHistory = () => ([
    { role: 'user', content: 'look at the sheet' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'Read', input: { file_path: '/tmp/contact.png' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c0', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text: 'Read images' },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: huge }, filename: 'contact.png' },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fine }, filename: 'ok.png' }] } }] },
    { role: 'assistant', content: 'I see them.' },
  ] as any);
  const chatgpt = () => resolveProfile({ providerType: 'chatgpt', modelId: 'gpt-x', contextLength: null });
  const lax = () => ({ ...chatgpt(), imageLimits: { maxEdgePx: 100_000, maxPatches: 1_000_000 } });   // accepts the sheet: only the provider's rejection can trigger a collapse
  const rejectThenOk = (prompts: any[], err: Error) => playing(prompts, stream({ type: 'error', error: err }), stream(...textChunks('a', 'done'), finishChunk('stop')));
  const okModel = (prompts: any[]) => playing(prompts, stream(...textChunks('a', 'ok'), finishChunk('stop')));
  const privateReasoning = { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE-THOUGHT', providerOptions: { openai: { itemId: 'rs_1' } } }] } as any;
  const toolPicture = (s: HarnessSession) => (s as any).history.find((m: any) => m.role === 'tool').content[0].output.value[1].data.data as Buffer;
  const acceptedTool = (s: HarnessSession) => (s.acceptedHistory().messages.find((m: any) => m.role === 'tool') as any).content[0].output;
  const heldShrinker = () => {
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const running = new Promise<void>((r) => { started = r; });
    const edges: number[] = [];
    const images = { prepare: async () => ({ kind: 'unchanged' as const }), preparedPathFor: () => null,
      shrinkBytes: async (bytes: Buffer, limits: any) => {
        edges.push(limits.maxEdgePx);
        if (edges.length === 1) { started(); await gate; }
        const d = imageDimensions(bytes)!; const s = (limits.maxEdgePx * 0.9) / Math.max(d.width, d.height);
        return { bytes: Buffer.concat([pngHeader(Math.floor(d.width * s), Math.floor(d.height * s)), Buffer.alloc(8)]), mediaType: 'image/png' as const };
      } };
    return { images, edges, release, running };
  };
  const expectStripHeld = (s: HarnessSession) => {
    const history = (s as any).history as any[];
    expect(JSON.stringify(history)).not.toContain('PRIVATE-THOUGHT');
    expect((s as any).modelHistory.origins).toHaveLength(history.length);
  };

  it('collapses the offending picture to a note when the provider rejects it, retries once, and never retries without cause', async () => {
    const read = fakeTool('Read'); const prompts: any[] = [];
    const { session, events } = rig(rejectThenOk(prompts, PATCH_400()), { tools: [read], decide: async () => ALLOW, contextLength: 128_000, profile: lax() });
    session.seedHistory(blockedHistory());
    await session.send('uh');
    expect(prompts).toHaveLength(2);
    expect(calls(read)).toHaveLength(0);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(acceptedTool(session)).toEqual({ type: 'content', value: [{ type: 'text', text: 'Read images\n' + NOTE }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fine }, filename: 'ok.png' }] });
    expect(JSON.stringify(prompts[1].prompt)).toContain("above this model's image size limit");

    // A second rejection, or one after output began, surfaces; nothing over the limit means nothing to retry.
    for (const [label, chunks, expectedCalls] of [
      ['second rejection', stream({ type: 'error', error: PATCH_400() }), 2],
      ['after output began', stream(...textChunks('p', 'partial'), { type: 'error', error: PATCH_400() }), 1],
    ] as const) {
      let n = 0;
      const model = new MockLanguageModelV4({ doStream: async () => { n++; return { stream: simulateReadableStream({ chunks }) }; } });
      const r = rig(model, { tools: [], contextLength: 128_000, profile: lax() });
      r.session.seedHistory(blockedHistory());
      await r.session.send('uh');
      expect(n, label).toBe(expectedCalls);
    }
    let plainCalls = 0;
    const plain = rig(new MockLanguageModelV4({ doStream: async () => { plainCalls++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error', error: PATCH_400() }) }) }; } }), { tools: [], contextLength: 128_000, profile: chatgpt() });
    await plain.session.send('plain text');
    expect(plainCalls).toBe(1);
    expect(ofType(plain.events, 'session-error')[0].data.text).toContain('requires 49868 patches');

    // An oversized composer attachment becomes a trailing note, the text stays.
    const att: any[] = [];
    const a = rig(rejectThenOk(att, PATCH_400()), { tools: [], contextLength: 128_000, profile: lax() });
    a.session.seedHistory([{ role: 'user', content: [{ type: 'text', text: '/tmp/huge.png what' }, { type: 'file', mediaType: 'image/png', data: huge }] }, { role: 'assistant', content: 'hm' }] as any);
    await a.session.send('again');
    expect(att).toHaveLength(2);
    expect(a.session.acceptedHistory().messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: '/tmp/huge.png what' }, { type: 'text', text: imageNote({ kind: 'oversized', label: 'image', width: 2904, height: 17528 }) }] });
  });

  it('shrinks pictures a provider calls too wide, remembers the cap, keeps the strip when a switch lands meanwhile, and falls back to a note with no image service', async () => {
    const EDGE_400 = () => Object.assign(new Error('rejected'), { statusCode: 400, responseBody: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
      message: 'messages.21.content.91.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels' } }) });
    const anthropic = () => resolveProfile({ providerType: 'anthropic', modelId: 'claude-x', contextLength: null });
    const wideHistory = () => { const h = blockedHistory(); (h[2] as any).content[0].output.value[1].data.data = Buffer.concat([pngHeader(2160, 1350), Buffer.alloc(40)]); return h; };
    const fakeShrinker = (sink: Array<{ width: number; height: number }>) => ({ prepare: async () => ({ kind: 'unchanged' as const }), preparedPathFor: () => null,
      shrinkBytes: async (bytes: Buffer, limits: any) => {
        const d = imageDimensions(bytes)!; const s = (limits.maxEdgePx * 0.9) / Math.max(d.width, d.height);
        const out = { width: Math.floor(d.width * s), height: Math.floor(d.height * s) }; sink.push(out);
        return { bytes: Buffer.concat([pngHeader(out.width, out.height), Buffer.alloc(8)]), mediaType: 'image/png' as const };
      } });
    // Sent as-is until the provider objects: no picture is touched up front.
    const upfront: any[] = [];
    const u = rig(okModel(upfront), { tools: [], contextLength: 128_000, profile: anthropic() });
    u.session.seedHistory(wideHistory());
    await u.session.send('continue');
    expect(upfront).toHaveLength(1);
    expect(JSON.stringify(upfront[0].prompt)).not.toContain('image not attached');

    const prompts: any[] = []; const shrinks: any[] = [];
    const { session, events } = rig(playing(prompts, stream({ type: 'error', error: EDGE_400() }), say('done'), say('again')), { tools: [], contextLength: 128_000, profile: anthropic(), toolServices: { images: fakeShrinker(shrinks) } as any });
    session.seedHistory(wideHistory());
    expect(session.imageLimits.maxEdgePx).toBe(4096);
    await session.send('continue');
    expect(prompts).toHaveLength(2);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(shrinks).toEqual([{ width: 1800, height: 1125 }]);
    const out = acceptedTool(session);
    expect(out.value[0].text).toBe('Read images');   // nothing was lost, so no note
    expect(out.value.slice(1).map((v: any) => v.filename)).toEqual(['contact.png', 'ok.png']);
    expect(imageDimensions(out.value[1].data.data)).toEqual({ width: 1800, height: 1125 });
    expect(session.imageLimits.maxEdgePx).toBe(2000);   // remembered for the rest of the conversation
    await session.send('more');
    expect(prompts).toHaveLength(3);                    // no second rejection

    // A switch lands while the rejected pictures shrink: the stale result is dropped, the strip holds, the retry fits the newest model.
    const p2: any[] = []; const held = heldShrinker();
    const sw = rig(rejectThenOk(p2, EDGE_400()), { tools: [], contextLength: 128_000, profile: anthropic(), toolServices: { images: held.images } as any });
    const seeded = wideHistory(); seeded.splice(3, 0, privateReasoning);
    sw.session.seedHistory(seeded);
    const sending = sw.session.send('continue');
    await held.running;
    sw.session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, { ...chatgpt(), imageLimits: { maxEdgePx: 1000, maxPatches: 30_000 } });
    held.release();
    await sending;
    expectStripHeld(sw.session);
    expect(held.edges).toEqual([2000, 1000]);
    expect(imageDimensions(toolPicture(sw.session))).toEqual({ width: 900, height: 562 });
    expect(p2).toHaveLength(2);
    expect(JSON.stringify(p2[1].prompt)).not.toContain('PRIVATE-THOUGHT');

    const p3: any[] = [];
    const bare = rig(rejectThenOk(p3, EDGE_400()), { tools: [], contextLength: 128_000, profile: anthropic() });
    bare.session.seedHistory(wideHistory());
    await bare.session.send('continue');
    expect(p3).toHaveLength(2);
    expect(bare.events.some((e) => e.type === 'session-error')).toBe(false);
    expect(acceptedTool(bare.session).value[0].text).toBe('Read images\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2160, height: 1350 }));
  });

  it('collapses only as many pictures as the provider\'s own count needs, the largest first and the newest between equals', async () => {
    const rejectAs = (required: number, limit: number) => Object.assign(new Error('rejected'), { statusCode: 400,
      responseBody: JSON.stringify({ error: { message: `The image you provided requires ${required} patches after processing, exceeding the limit of ${limit}.` } }) });
    const userPic = (text: string, data: Buffer) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'file', mediaType: 'image/png', data }] });
    const note = (w: number, h: number) => ({ type: 'text', text: imageNote({ kind: 'oversized', label: 'image', width: w, height: h }) });
    const opts = { tools: [], contextLength: 128_000, profile: chatgpt() };
    // Under OUR count but over the provider's: collapsed to the note, retried once.
    const a: any[] = []; const one = rig(rejectThenOk(a, rejectAs(49_868, 30_000)), opts);
    one.session.seedHistory([userPic('pic', fine), { role: 'assistant', content: 'seen' }] as any);
    await one.session.send('again');
    expect(a).toHaveLength(2);
    expect(one.events.some((e) => e.type === 'session-error')).toBe(false);
    expect(one.session.acceptedHistory().messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'pic' }, note(640, 480)] });
    expect(JSON.stringify(a[1].prompt)).not.toContain(fine.toString('base64'));
    // The larger one goes first, and only as many as needed.
    const small = pngHeader(640, 480); const big = pngHeader(1280, 960);
    const b: any[] = []; const two = rig(rejectThenOk(b, rejectAs(31_000, 30_000)), opts);
    two.session.seedHistory([userPic('big', big), { role: 'assistant', content: 'a' }, userPic('small', small), { role: 'assistant', content: 'b' }] as any);
    await two.session.send('again');
    const [first, , second] = two.session.acceptedHistory().messages as any[];
    expect(first.content).toEqual([{ type: 'text', text: 'big' }, note(1280, 960)]);
    expect(second.content[1]).toMatchObject({ type: 'file', data: small });
    // Between equals the most recent goes first.
    const older = pngHeader(640, 480); const newer = pngHeader(640, 480);
    const c: any[] = []; const three = rig(rejectThenOk(c, rejectAs(30_100, 30_000)), opts);
    three.session.seedHistory([userPic('older', older), { role: 'assistant', content: 'a' }, userPic('newer', newer), { role: 'assistant', content: 'b' }] as any);
    await three.session.send('again');
    const [o, , n] = three.session.acceptedHistory().messages as any[];
    expect(o.content[1]).toMatchObject({ type: 'file', data: older });
    expect(n.content).toEqual([{ type: 'text', text: 'newer' }, note(640, 480)]);
    // Nothing to collapse: no retry, the provider error surfaces.
    let calls404 = 0;
    const none = rig(new MockLanguageModelV4({ doStream: async () => { calls404++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error', error: rejectAs(49_868, 30_000) }) }) }; } }), opts);
    none.session.seedHistory([{ role: 'user', content: 'words only' }, { role: 'assistant', content: 'ok' }] as any);
    await none.session.send('more words');
    expect(calls404).toBe(1);
    expect(ofType(none.events, 'session-error')[0].data.text).toContain('requires 49868 patches');
  });

  it('applies a stricter model\'s limits on the first request after a switch: shrinks when it can, falls back to a note, survives a second switch or a Stop', async () => {
    const shrinker = (sink: number[], result: 'fit' | 'none') => ({ prepare: async () => ({ kind: 'unchanged' as const }), preparedPathFor: () => null,
      shrinkBytes: async (_b: Buffer, limits: any) => { sink.push(limits.maxEdgePx); return result === 'none' ? null : { bytes: Buffer.concat([pngHeader(300, 600), Buffer.alloc(8)]), mediaType: 'image/png' as const }; } });
    const prompts: any[] = []; const sink: number[] = [];
    const s = rig(okModel(prompts), { tools: [], contextLength: 128_000, profile: lax(), toolServices: { images: shrinker(sink, 'fit') } as any });
    s.session.seedHistory(blockedHistory());
    const before = s.session.acceptedHistory().revision;
    s.session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
    // The switch itself does no picture work; the shrinking happens inside the next turn.
    expect((s.session as any).history[2].content[0].output.value[1].data.data).toBe(huge);
    expect(sink).toEqual([]);
    await s.session.send('now?');
    expect(sink).toHaveLength(1);
    const sent = JSON.stringify(prompts[0].prompt);
    expect(sent).not.toContain(NOTE);
    expect(sent).not.toContain(huge.toString('base64'));
    expect(sent).toContain('now?');   // the new message was not lost
    expect(acceptedTool(s.session).value[0].text).toBe('Read images');
    expect(imageDimensions(acceptedTool(s.session).value[1].data.data)).toEqual({ width: 300, height: 600 });
    expect(s.session.acceptedHistory().revision).toBeGreaterThan(before);
    await s.session.send('again');
    expect(sink).toHaveLength(1);   // once per switch, not once per request

    const p2: any[] = []; const sink2: number[] = [];
    const none = rig(okModel(p2), { tools: [], contextLength: 128_000, profile: lax(), toolServices: { images: shrinker(sink2, 'none') } as any });
    none.session.seedHistory(blockedHistory());
    none.session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
    await none.session.send('now?');
    expect(sink2).toHaveLength(1);
    expect(JSON.stringify(p2[0].prompt)).toContain(NOTE);
    // With no image service at all the picture also becomes the note (and the history is not re-shared).
    const p3: any[] = [];
    const noSvc = rig(okModel(p3), { tools: [], contextLength: 128_000, profile: lax() });
    noSvc.session.seedHistory(blockedHistory());
    noSvc.session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
    await noSvc.session.send('now?');
    expect(JSON.stringify(p3[0].prompt)).toContain(NOTE);
    expect(JSON.stringify(p3[0].prompt)).not.toContain(huge.toString('base64'));

    // A second switch while pictures shrink: the stale result is dropped, the strip holds, the picture fits the newest model.
    const p4: any[] = []; const held = heldShrinker();
    const second = rig(okModel(p4), { tools: [], contextLength: 128_000, profile: lax(), toolServices: { images: held.images } as any });
    const seeded = blockedHistory(); seeded.splice(3, 0, privateReasoning);
    second.session.seedHistory(seeded);
    second.session.setBinding({ providerId: 'openrouter', modelId: 'm' }, null, chatgpt());   // same model, stricter profile: marks the refit without stripping
    const sending = second.session.send('now?');
    await held.running;
    second.session.setBinding({ providerId: 'anthropic', modelId: 'claude-x' }, null, { ...chatgpt(), imageLimits: { maxEdgePx: 500, maxPatches: 30_000 } });   // strips the private reasoning
    held.release();
    await sending;
    expectStripHeld(second.session);
    const dims = imageDimensions(toolPicture(second.session))!;
    expect(Math.max(dims.width, dims.height)).toBeLessThanOrEqual(500);
    expect(held.edges).toEqual([8192, 500, 500]);
    const sentTwo = JSON.stringify(p4[0].prompt);
    for (const gone of ['PRIVATE-THOUGHT', NOTE, huge.toString('base64')]) expect(sentTwo).not.toContain(gone);

    // A Stop while shrinking leaves the pictures for the next request, not the note.
    const p5: any[] = []; const stopHeld = heldShrinker();
    const stopped = rig(okModel(p5), { tools: [], contextLength: 128_000, profile: lax(), toolServices: { images: stopHeld.images } as any });
    stopped.session.seedHistory(blockedHistory());
    stopped.session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
    const sending2 = stopped.session.send('now?');
    await stopHeld.running;
    stopped.session.interrupt();
    stopHeld.release();
    await sending2;
    expect(toolPicture(stopped.session)).toBe(huge);   // untouched: no note, no half-done rewrite
    await stopped.session.send('again');
    expect(stopHeld.edges).toHaveLength(2);
    const sentStop = JSON.stringify(p5.at(-1).prompt);
    expect(sentStop).not.toContain(NOTE);
    expect(sentStop).not.toContain(huge.toString('base64'));
  });

  it('keeps over-limit pictures out of a summary, leaves untouched history alone, and never re-encodes a prepared picture', async () => {
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('s', 'summary'), finishChunk('stop')) }) }; } });
    const s = rig(model, { tools: [], contextLength: 128_000, profile: chatgpt() });
    s.session.seedHistory([...blockedHistory(), { role: 'user', content: 'and now?' }, { role: 'assistant', content: 'later' }] as any);
    await s.session.compactNow();
    expect(prompts.length).toBeGreaterThan(0);
    const fileBytes = (p: any) => p.prompt.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
      .flatMap((c: any) => c.type === 'tool-result' && c.output?.type === 'content' ? c.output.value : [c]).filter((c: any) => c.type === 'file').map(providerFileBytes);
    for (const p of prompts) {
      expect(fileBytes(p).some((b: Buffer) => b.equals(huge))).toBe(false);
      expect(JSON.stringify(p.prompt)).not.toContain(huge.toString('base64'));
    }
    expect(prompts.some((p) => JSON.stringify(p.prompt).includes(NOTE))).toBe(true);   // the summariser saw the note in the picture's place

    // A refused compaction (a turn is running) leaves history and its revision alone.
    const busy = rig(scriptedModel([]), { tools: [], contextLength: 128_000, profile: chatgpt() });
    busy.session.seedHistory(blockedHistory());
    const history = (busy.session as any).history; const revision = busy.session.acceptedHistory().revision;
    (busy.session as any).abort = new AbortController();
    expect(await busy.session.compactNow()).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect((busy.session as any).history).toBe(history);
    expect(busy.session.acceptedHistory().revision).toBe(revision);
    (busy.session as any).abort = null;

    // Nothing over the limit: a re-enforce keeps history identity, the revision and the shown-image cache.
    const lax1 = rig(scriptedModel([]), { tools: [], contextLength: 128_000, profile: lax() });
    lax1.session.seedHistory([...blockedHistory(), { role: 'user', content: [{ type: 'text', text: 'pic' }, { type: 'file', mediaType: 'image/png', data: fine }] }] as any);
    (lax1.session as any).shownImages.set('/tmp/ok.png', { mtime: 1, toolCallId: 'c0' });
    const h = (lax1.session as any).history; const rev = lax1.session.acceptedHistory().revision;
    lax1.session.setBinding((lax1.session as any).binding, undefined, lax());
    expect((lax1.session as any).enforceImageLimits()).toBe(false);
    expect((lax1.session as any).history).toBe(h);
    expect(lax1.session.acceptedHistory().revision).toBe(rev);
    expect((lax1.session as any).shownImages.size).toBe(1);

    // Prepared bytes are stable: the same file part object goes out in every request.
    const sent: any[] = [];
    const stable = rig(playing(sent, say('one'), say('two')), { tools: [], contextLength: 128_000, profile: chatgpt() });
    stable.session.seedHistory([{ role: 'user', content: [{ type: 'text', text: 'pic' }, { type: 'file', mediaType: 'image/png', data: fine }] }, { role: 'assistant', content: 'ok' }] as any);
    const first = (stable.session as any).history[0];
    await stable.session.send('one'); await stable.session.send('two');
    expect((stable.session as any).history[0]).toBe(first);
    expect((stable.session as any).history[0].content[1].data).toBe(fine);
    expect(sent).toHaveLength(2);

    // More pictures than the provider allows: the oldest are replaced by a note, the newest 80 go out.
    const many: any[] = [];
    for (let i = 0; i < 101; i++) {
      many.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'Read', input: { file_path: `/tmp/p${i}.png` } }] });
      many.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 'Read', output: { type: 'content', value: [
        { type: 'text', text: 'Read image' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: pngHeader(100, 100) }, filename: `p${i}.png` }] } }] });
    }
    const wire: any[] = [];
    const capped = rig(okModel(wire), { tools: [], decide: async () => ALLOW, contextLength: 1_000_000, profile: resolveProfile({ providerType: 'anthropic', modelId: 'claude-x', contextLength: null }) });
    capped.session.seedHistory(many);
    await capped.session.send('next');
    const text = JSON.stringify(wire[0].prompt);
    expect((text.match(/"type":"file"/g) ?? []).length).toBe(80);
    expect((text.match(/no longer sent: this conversation holds more pictures/g) ?? []).length).toBe(21);
    expect(text).toContain('p0.png is no longer sent');
    expect(text).not.toContain('p100.png is no longer sent');
  });
});

describe('which tools a session offers the model', () => {
  const names = (s: HarnessSession) => Object.keys((s as any).buildAiTools());
  const catalog: SkillCatalog = {
    list: () => [{ id: 'journal', description: 'Write a journal entry' }, { id: 'theme-builder', description: 'Build a theme' }],
    load: (id) => ({ id, displayName: id, description: 'd', body: 'do the thing', file: `/tmp/skills/${id}/SKILL.md` }),
  };
  const emptyCatalog: SkillCatalog = { list: () => [], load: () => { throw new Error('none'); } };
  const skillSession = (profileOver: Partial<typeof CLOUD_DEFAULT>, skillCatalog: SkillCatalog = catalog, harnessOver: any = {}) =>
    new HarnessSession(makeOpts({ profile: { ...CLOUD_DEFAULT, ...profileOver }, skillCatalog, harness: { schema: 1, id: 'agent', name: 'Agent', systemPrompt: 'sys', tools: [], permissionPolicy: 'ask', ...harnessOver } }), async () => ({}) as any);

  it('offers Skill only to a window that can afford it, only when skills exist, scoped by the allowlist, and re-decides on a model swap', () => {
    expect(names(skillSession({ exposeSkillCatalog: true }))).toContain('Skill');
    expect(names(skillSession({ exposeSkillCatalog: false }))).not.toContain('Skill');
    expect(names(skillSession({ supportsTools: false, exposeSkillCatalog: true }))).toEqual([]);
    expect(names(skillSession({ exposeSkillCatalog: true }, emptyCatalog))).not.toContain('Skill');
    const scoped = (s: HarnessSession) => (s as any).buildAiTools().Skill.description as string;
    expect(scoped(skillSession({ exposeSkillCatalog: true }, catalog, { skills: ['journal'] }))).toContain('journal');
    expect(scoped(skillSession({ exposeSkillCatalog: true }, catalog, { skills: ['journal'] }))).not.toContain('theme-builder');
    expect(names(skillSession({ exposeSkillCatalog: true }, catalog, { skills: ['not-installed'] }))).not.toContain('Skill');
    const all = scoped(skillSession({ exposeSkillCatalog: true }));
    expect(all).toContain('journal'); expect(all).toContain('theme-builder');
    for (const expose of [true, false]) expect(names(skillSession({ exposeSkillCatalog: expose })).filter((n) => !['Skill', 'Task', 'ModelSearch'].includes(n))).toEqual([]);

    const s = skillSession({ exposeSkillCatalog: true });
    expect(names(s)).toContain('Skill');   // WHY: the tool list is built before the swap, as in a live session; a swap must then take Skill away
    s.setBinding({ providerId: 'local', modelId: 'tiny' }, 8_192, { ...CLOUD_DEFAULT, exposeSkillCatalog: false });
    expect(names(s)).not.toContain('Skill');
    s.setBinding({ providerId: 'openrouter', modelId: 'big' }, 200_000, { ...CLOUD_DEFAULT, exposeSkillCatalog: true });
    expect(names(s)).toContain('Skill');
  });

  it('offers delegation (Task and ModelSearch) only when the model can delegate and the session is not itself a helper', () => {
    const mk = (canDelegate: boolean, isSpecialistChild?: boolean) => new HarnessSession(makeOpts({ profile: { ...CLOUD_DEFAULT, canDelegate }, ...(isSpecialistChild ? { isSpecialistChild } : {}) }), async () => ({}) as any);
    expect(names(mk(true))).toEqual(expect.arrayContaining(['Task', 'ModelSearch']));
    expect(names(mk(false))).not.toEqual(expect.arrayContaining(['Task']));
    expect(names(mk(false))).not.toContain('ModelSearch');
    expect(names(mk(true, true))).not.toContain('Task');   // the depth-1 guard: a helper never spawns helpers
    expect(names(mk(true, true))).not.toContain('ModelSearch');
    const s = mk(true);
    s.setBinding({ providerId: 'local', modelId: 'tiny' }, 8_192, { ...CLOUD_DEFAULT, canDelegate: false });
    expect(names(s)).not.toContain('ModelSearch');
    s.setBinding({ providerId: 'openrouter', modelId: 'big' }, 200_000, { ...CLOUD_DEFAULT, canDelegate: true });
    expect(names(s)).toContain('ModelSearch');
  });

  it('hands a small-model session compact tool descriptions with every tool still present, and a tool\'s own raw schema untouched', () => {
    const simplified = (makeSession({ tools: CORE_TOOLS, profile: { ...CLOUD_DEFAULT, maxToolPresentation: 'simplified' } }) as any).buildAiTools();
    const full = (makeSession({ tools: CORE_TOOLS, profile: CLOUD_DEFAULT }) as any).buildAiTools();
    expect(Object.keys(simplified)).toContain('WebSearch');
    expect(Object.keys(simplified)).toHaveLength(CORE_TOOLS.length + 2);   // the core set plus Task and ModelSearch
    expect(Object.keys(full)).toHaveLength(CORE_TOOLS.length + 2);
    expect((simplified.WebSearch.description as string).length).toBeLessThan(200);
    expect((simplified.WebSearch.description as string).length).toBeLessThan((full.WebSearch.description as string).length);
    expect((simplified.Bash.description as string).length).toBeLessThan((full.Bash.description as string).length);

    const raw = { type: 'object' as const, properties: { q: { type: 'string' } }, required: ['q'] };
    const mcp = defineTool({ name: 'mcp__demo__search', description: 'Search the demo server', inputSchema: z.object({}).passthrough(), rawInputSchema: raw, permissionSubject: () => undefined, execute: async () => ({ text: 'ok' }) });
    const built = (makeSession({ extraTools: [mcp] }) as any).buildAiTools();
    expect(JSON.stringify(built['mcp__demo__search'].inputSchema)).toContain('"q"');   // the server owns its argument contract
    const schema = built['Read'].inputSchema.jsonSchema;                               // an ordinary tool is converted to a real JSON Schema
    expect(schema.required).toContain('file_path');
    expect(schema.properties.file_path.type).toBe('string');
  });

  it('attaches whole MCP servers while the window can afford them, drops from the end of the list, and re-decides on a swap', () => {
    const servers = (n: number, toolsEach = 5) => Array.from({ length: n }, (_, i) => ({ id: `srv${i}`, label: `Server ${i}`,
      tools: Array.from({ length: toolsEach }, (_, j) => ({ name: `tool${j}`, description: 'x'.repeat(200), inputSchema: { type: 'object' } })), call: async () => ({ text: 'ok', isError: false }) }));
    const keptOf = (s: HarnessSession, ids: string[]) => { const n = names(s); return ids.filter((id) => n.some((x) => x.startsWith(`mcp__${id}__`))); };
    const roomy = makeSession({ mcpServers: servers(2), contextLength: 200_000 });
    expect(names(roomy).filter((n) => n.startsWith('mcp__srv0__'))).toHaveLength(5);
    expect(names(roomy).filter((n) => n.startsWith('mcp__srv1__'))).toHaveLength(5);
    expect((roomy as any).droppedMcpServers).toEqual([]);

    const tight = makeSession({ mcpServers: servers(3), contextLength: 8_000 });
    const n = names(tight);
    for (const id of ['srv0', 'srv1', 'srv2']) expect([0, 5]).toContain(n.filter((x) => x.startsWith(`mcp__${id}__`)).length);   // all or nothing
    const kept = keptOf(tight, ['srv0', 'srv1', 'srv2']);
    expect(kept).toEqual(['srv0', 'srv1', 'srv2'].slice(0, kept.length));   // always a prefix of the user's order
    expect((tight as any).droppedMcpServers.length).toBeGreaterThan(0);
    expect((tight as any).droppedMcpServers.every((d: string) => d.startsWith('srv'))).toBe(true);
    expect(names(makeSession({ mcpServers: servers(1), supportsTools: false }))).toEqual([]);

    // A later, cheaper server never jumps ahead of an earlier one that did not fit.
    const uneven = [...servers(2), { id: 'srv2', label: 'Server 2', tools: [{ name: 'tool0', description: 'x'.repeat(200), inputSchema: { type: 'object' } }], call: async () => ({ text: 'ok', isError: false }) }];
    const u = makeSession({ mcpServers: uneven, profile: { ...CLOUD_DEFAULT, mcpToolBudgetTokens: 400 } });
    expect(keptOf(u, ['srv0', 'srv1', 'srv2'])).toEqual(['srv0']);
    expect((u as any).droppedMcpServers).toEqual(['srv1', 'srv2']);

    const s = makeSession({ mcpServers: servers(3), profile: { ...CLOUD_DEFAULT, mcpToolBudgetTokens: 20_000 } });
    expect(names(s).filter((x) => x.startsWith('mcp__srv2__'))).toHaveLength(5);
    s.setBinding({ providerId: 'local', modelId: 'small' }, 8_000, { ...CLOUD_DEFAULT, mcpToolBudgetTokens: 750 });
    expect(names(s).filter((x) => x.startsWith('mcp__srv2__'))).toHaveLength(0);
    expect((s as any).droppedMcpServers.length).toBeGreaterThan(0);
  });

  it('Skill is a plain read for permissions (a remembered deny still wins)', () => {
    const layers = (mode: 'ask' | 'auto-edit' | 'full-auto', remembered: any[] = []) => ({ presetRules: [], modeRules: rulesForMode(mode), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: remembered });
    for (const mode of ['ask', 'auto-edit', 'full-auto'] as const) expect(decidePermission('Skill', 'journal', layers(mode)).action, mode).toBe('allow');
    expect(decidePermission('Skill', 'journal', layers('ask', [{ tool: 'Skill', pattern: 'journal', action: 'deny' }])).action).toBe('deny');
  });
});

describe('a skill the person starts by name', () => {
  const BODY = '<skill-instructions name="p:theme-builder">\nBuild a theme.\n</skill-instructions>';
  async function invoke(args?: string, cut?: boolean) {
    const seen: any[] = [];
    const { session, events } = rig(scriptedModel([stream(...textChunks('a', 'ok'), finishChunk('stop'))], seen));
    await session.runSkill({ skillId: 'p:theme-builder', displayName: 'Theme Builder', body: BODY, args, skillPath: '/x/SKILL.md', cut });
    return { events, seen, session };
  }

  it('shows a card (not the whole file as a message), gives the model the instructions with the person\'s words last, and survives a resume', async () => {
    const { events, seen, session } = await invoke('make it purple');
    expect(events.map((e) => e.type)).toContain('skill-invoked');
    expect(events.map((e) => e.type)).not.toContain('user-message');
    const card = events.find((e) => e.type === 'skill-invoked')!;
    expect(card.data).toMatchObject({ skillId: 'p:theme-builder', displayName: 'Theme Builder', skillPath: '/x/SKILL.md' });
    const prompt = JSON.stringify(seen[0]);
    expect(prompt).toContain('Build a theme.');
    expect(prompt.indexOf('Build a theme.')).toBeLessThan(prompt.indexOf('make it purple'));
    expect((session as any).servedSkills.has('p:theme-builder')).toBe(true);   // the model's own Skill call now gets "already loaded"
    const history = rebuildHistory([card]);
    expect(JSON.stringify(history)).toContain('Build a theme.');
    expect(history[0].role).toBe('user');
    expect(rebuildHistory([malformedEv('skill-invoked', { skillId: 'x' }, { sessionId: 's', uuid: 'u', timestamp: 1 })])).toEqual([]);
    expect(((await invoke(undefined, true)).session as any).servedSkills.has('p:theme-builder')).toBe(false);   // a body cut to fit does not count as loaded
  });

  it('frames the instructions as work to do, naming the bare command the person typed and ending on the request to act', () => {
    expect(frameSkillInvocation('p:theme-builder', 'Build a theme.')).toContain('Build a theme.');
    const out = frameSkillInvocation('wecoded-themes-plugin:theme-builder', 'x');
    expect(out).toContain('/theme-builder');
    expect(out).not.toContain('/wecoded-themes-plugin:theme-builder');
    expect(out).toContain('<skill-instructions name="wecoded-themes-plugin:theme-builder">');   // the tag keeps the qualified id
    const asks = frameSkillInvocation('p:x', 'do things');
    expect(asks).toMatch(/Begin following these instructions now/);
    expect(asks).toMatch(/do not summarize/i);
    expect(frameSkillInvocation('p:x', 'INSTRUCTIONS').trimEnd().endsWith('do not summarize them back.')).toBe(true);
  });
});
