// The multi-step agentic turn driver: transcript-event order, history grouping,
// permission sequencing (validate → doom → guards → decide → ask → execute),
// step budgets, doom-loop detection, step retry and interrupt. max_steps and
// doom_loop surface as permission asks, never as new event types.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessSession } from '../src/main/harness/harness-session';
import { deliverToolImages } from '../src/main/harness/tool-images';
import { BashTool } from '../src/main/harness/tools/bash';
import { createTaskTool } from '../src/main/harness/tools/task';
import { settleAdminCapability, resetAdminCapabilityForTests } from '../src/main/harness/admin-capability';
import { isContextOverflow } from '../src/main/providers/context-overflow';
import { MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES_PER_TURN, MAX_ATTACHMENT_BYTES, imageNote, imageDimensions, readImageFromDisk } from '../src/main/harness/image-support';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import * as crypto from 'crypto';
import { pngHeader, providerFileBytes } from './helpers/image-fixtures';
import type { HarnessManifest } from '../src/shared/harness-manifest';
import type { TranscriptEvent } from '../src/shared/types';
import type { NativeTool } from '../src/main/harness/tools/types';
import type { PermissionDecision } from '../src/shared/permission-types';
import { PermissionBroker, type AskRequest, type AskDecision } from '../src/main/harness/permission-broker';
// Scripted-mock builders live in a shared helper — the history-rebuild test
// (Task 10) drives the same mock model so its deep-equal contract exercises the
// exact grouping this suite pins.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { textChunks, toolCallChunk, toolInputChunks, finishChunk, stream, scriptedModel, reasoningChunks } from './helpers/scripted-model';
// Used directly only where a test needs a side effect from inside doStream.
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
// Session-construction scaffolding shared with the other driver suites.
import { HARNESS, makeOpts, fakeTool, makeSession, scriptModel, drainTurn, FAKE_SESSION_CWD } from './helpers/harness-fakes';
import { CLOUD_DEFAULT, resolveProfile, IMAGE_LIMITS_OPENAI } from '../src/main/harness/capability-profile';
import { looseData } from '../src/shared/transcript-event-types';
import { FAKE_SUMMARY, TINY_FAKE_SUMMARY } from './helpers/harness-fakes';

function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}
function types(events: TranscriptEvent[]) { return events.map((e) => e.type); }

const ALLOW: PermissionDecision = { action: 'allow', denyListed: false };

describe('HarnessSession — what is cleared to run', () => {
  // WHY: an automation picked up after a restart asks about a half-done step only if that step had begun.
  it('reports each step just before it runs, and not one that was refused', async () => {
    const order: string[] = [];
    const tool = fakeTool('Read', { onExecute: () => { order.push('ran'); return { text: 'ok' }; } });
    const session = makeSession({
      model: scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: 'a' } }, { name: 'Read', input: { file_path: 'b' } }] }, { text: 'done' }]),
      tools: [tool],
      decide: (() => { let n = 0; return async () => (n++ === 0 ? ALLOW : { action: 'deny' as const, denyListed: false }); })(),
      onToolRuns: async (id: string) => { order.push(`cleared ${id}`); },
    });
    await drainTurn(session, 'go');
    expect(order).toEqual(['cleared c0-0', 'ran']);
  });
});

describe('HarnessSession — multi-step turn driver', () => {
  it.each([
    ['openrouter', { error: { metadata: { error_type: 'context_length_exceeded' } } }, true],
    ['local', { error: { type: 'exceed_context_size_error' } }, true],
    ['chatgpt', { error: { code: 'context_length_exceeded' } }, true],
    ['generic', { error: { code: 'context_length_exceeded' } }, false],
    // Wording now counts as a second line after the structured shape (overflow-patterns.ts, pi's table): the bare code in a message is overflow too.
    ['openrouter', { error: { message: 'context_length_exceeded' } }, true],
    ['openrouter', { error: { metadata: { error_type: 'insufficient_quota' } } }, false],
    // Anthropic via a user's own key: the id is user-chosen, so the envelope decides.
    ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 208000 tokens > 200000 maximum' } }, true],
    ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'messages: text content blocks must be non-empty' } }, false],
    ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'The prompt is too long for this model, maybe' } }, true],
    // A custom endpoint: matched by TYPE (its id is random), on the OpenAI envelope's exact code only.
    ['01HRANDOMID', { error: { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' } }, true, 'openai-compatible'],
    ['01HRANDOMID', { error: { type: 'invalid_request_error', code: 'invalid_value' } }, false, 'openai-compatible'],
    ['01HRANDOMID', { error: { code: 'context_length_exceeded' } }, false, undefined],
  ] as [string, unknown, boolean, string?][])('classifies overflow shapes and wording per %s adapter', (provider, body, expected, type) => {
    expect(isContextOverflow({ statusCode: 400, url: 'https://example.test/responses', responseBody: JSON.stringify(body) }, provider, type)).toBe(expected);
    expect(isContextOverflow({ statusCode: 401, url: 'https://example.test/responses', responseBody: JSON.stringify(body) }, provider, type)).toBe(false);
  });

  it('recovers one structured overflow on a rejected request after completed tools without redoing them', async () => {
    const read = fakeTool('Read');
    const body = JSON.stringify({ error: { metadata: { error_type: 'context_length_exceeded' } } });
    const overflow = Object.assign(new Error('rejected'), { statusCode: 400, responseBody: body });
    const scripts = [
      stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls')),
      stream({ type: 'error', error: overflow }),
      stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')),
      stream(...textChunks('a', 'done'), finishChunk('stop')),
    ];
    const prompts: any[] = [];
    let index = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => {
      prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[index++] ?? stream(finishChunk('stop')) }) };
    } });
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, contextLength: 8192 }), async () => model as any);
    session.seedHistory([{ role: 'user', content: 'original ' + 'x'.repeat(10000) }, { role: 'assistant', content: 'ack' }] as any);
    const events = collect(session);
    await session.send('continue');
    expect(prompts).toHaveLength(4);
    expect((read as any).calls).toHaveLength(1);
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
  });

  it('a custom endpoint’s context-too-long error is recovered with one summary and a retry', async () => {
    // The shape @ai-sdk/openai-compatible throws for an OpenAI-style 400.
    const overflow = Object.assign(new Error('Bad Request'), { statusCode: 400, url: 'https://x.example.com/v1/chat/completions',
      responseBody: JSON.stringify({ error: { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' } }) });
    const scripts = [
      stream({ type: 'error', error: overflow }),
      stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')),
      stream(...textChunks('a', 'done'), finishChunk('stop')),
    ];
    let index = 0;
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: scripts[index++] ?? stream(finishChunk('stop')) }) }) });
    const profile = resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null });
    const session = new HarnessSession(makeOpts({ binding: { providerId: '01HRANDOMID', modelId: 'm' }, profile, contextLength: 8192 }), async () => model as any);
    session.seedHistory([{ role: 'user', content: 'original ' + 'x'.repeat(10000) }, { role: 'assistant', content: 'ack' }] as any);
    const events = collect(session);
    await session.send('continue');
    expect(index).toBe(3);
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
  });

  it('caps the next reply using measured provider occupancy when it exceeds the text estimate', async () => {
    const caps: number[] = [];
    let call = 0;
    const scripted = [
      stream(toolCallChunk('read', 'Read', { file_path: 'a' }), finishChunk('tool-calls', 6_000, 10)),
      stream(...textChunks('answer', 'done'), finishChunk('stop', 6_020, 5)),
    ];
    const model = new MockLanguageModelV4({ doStream: async (req: any) => {
      caps.push(req.maxOutputTokens);
      return { stream: simulateReadableStream({ chunks: scripted[call++] }) };
    } });
    const session = new HarnessSession(makeOpts({ tools: [fakeTool('Read')], decide: async () => ALLOW,
      contextLength: 8192, harness: { ...HARNESS, limits: { maxTokens: 16_000 } } }), async () => model as any);
    await session.send('read a small file');
    expect(caps).toHaveLength(2);
    expect(caps[1]).toBeLessThanOrEqual(8192 - 6_000 - 10 - 256);
    expect(caps[1]).toBeGreaterThan(0);
  });

  it('cuts a giant tool result to the room left, identically in the transcript, the saved history and the next request', async () => {
    // On a small window an over-large result is cut, not failed; the cut text says how to read the rest.
    const read = fakeTool('Read', { onExecute: () => ({ text: 'x'.repeat(30_000) }) });
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('big', 'Read', { file_path: 'large.txt' }), finishChunk('tool-calls')),
      stream(...textChunks('answer', 'done'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, contextLength: 8192 }), async () => model as any);
    const events = collect(session);
    await session.send('read file');
    expect((read as any).calls).toHaveLength(1);
    const shown: string = events.find(e => e.type === 'tool-result')!.data.toolResult;
    expect(shown.length).toBeLessThan(30_000);
    expect(shown).toMatch(/truncated.*offset\/limit/s);
    expect(JSON.stringify(session.acceptedHistory().messages)).toContain(JSON.stringify(shown).slice(1, -1));
    expect(JSON.stringify(seen[1])).toContain(JSON.stringify(shown).slice(1, -1));
  });

  it('does not retry an overflow after output has begun', async () => {
    const overflow = Object.assign(new Error('rejected'), { statusCode: 400,
      responseBody: JSON.stringify({ error: { metadata: { error_type: 'context_length_exceeded' } } }) });
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => {
      calls++;
      return { stream: simulateReadableStream({ chunks: stream(...textChunks('p', 'partial'), { type: 'error', error: overflow }) }) };
    } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 8192 }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(calls).toBe(1);
    expect(events.some(e => e.type === 'compact-summary')).toBe(false);
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });

  it.each([
    ['second overflow', { error: { metadata: { error_type: 'context_length_exceeded' } } }, 3],
    ['auth', { error: { metadata: { error_type: 'invalid_api_key' } } }, 1],
    ['network', { error: { message: 'connection lost' } }, 1],
    ['unrecognized', { error: { message: 'something unexpected went wrong' } }, 1],
  ])('does not replay %s indefinitely', async (_label, body, expectedCalls) => {
    const error = Object.assign(new Error('rejected'), { statusCode: 400, responseBody: JSON.stringify(body) });
    const overflow = Object.assign(new Error('rejected'), { statusCode: 400,
      responseBody: JSON.stringify({ error: { metadata: { error_type: 'context_length_exceeded' } } }) });
    const chunks = expectedCalls === 3
      ? [stream({ type: 'error', error: overflow }), stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')),
        stream({ type: 'error', error })]
      : [stream({ type: 'error', error })];
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: chunks[calls++] ?? stream(finishChunk('stop')) }) }) });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 8192 }), async () => model as any);
    session.seedHistory([{ role: 'user', content: 'old ' + 'x'.repeat(10000) }, { role: 'assistant', content: 'ack' }] as any);
    const events = collect(session);
    await session.send('continue');
    expect(calls).toBe(expectedCalls === 3 ? 3 : 1);
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });

  it.each(['before calls', 'during first call', 'after final text'] as const)('accepts queued human input %s inside the same turn, after the whole batch runs', async (arrival) => {
    const read = fakeTool('Read', { onExecute: () => {
      if (arrival === 'during first call' && !(read as any).calls.slice(1).length) queue.push({ id: 'follow', text: 'correct this', attachments: [] });
      return { text: 'done' };
    } });
    const queue: Array<{ id: string; text: string; attachments: string[] }> = [];
    const prompts: any[] = [];
    const model = scriptedModel(arrival === 'after final text'
      ? [stream(...textChunks('a', 'first answer'), finishChunk('stop')), stream(...textChunks('b', 'updated'), finishChunk('stop'))]
      : [stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'updated'), finishChunk('stop'))], prompts);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW,
      takeReadyBusyMessage: () => queue.shift(),
    }), async () => model as any);
    const events = collect(session);
    if (arrival !== 'during first call') session.on('transcript-event', (e: TranscriptEvent) => {
      if (arrival === 'before calls' && e.type === 'tool-use' && e.data.toolUseId === 'c2') queue.push({ id: 'follow', text: 'correct this', attachments: [] });
      if (arrival === 'after final text' && e.type === 'assistant-text' && !events.some(event => event.type === 'user-message' && event.data.text === 'correct this') && queue.length === 0) queue.push({ id: 'follow', text: 'correct this', attachments: [] });
    });
    await session.send('original');
    expect(prompts).toHaveLength(2);
    expect(events.filter(e => e.type === 'user-message').map(e => e.data.text)).toEqual(['original', 'correct this']);
    // The batch the assistant already chose runs in full; nothing is discarded.
    expect((read as any).calls).toHaveLength(arrival === 'after final text' ? 0 : 2);
    if (arrival !== 'after final text') {
      const results = events.filter(e => e.type === 'tool-result');
      expect(results).toHaveLength(2);
      expect(results.every(e => !/not run/i.test(e.data.toolResult ?? ''))).toBe(true);
      expect(events.indexOf(results[1])).toBeLessThan(events.findIndex(e => e.type === 'user-message' && e.data.text === 'correct this'));
    }
    expect(JSON.stringify(prompts[1])).toContain('correct this');
    expect(session.acceptedHistory().eventUuids).toContain(events.find(e => e.type === 'user-message' && e.data.text === 'correct this')!.uuid);
  });

  it('consumes several ready duplicate messages in FIFO order without starting another turn', async () => {
    const queue = ['same', 'same', 'last'].map((text, n) => ({ id: String(n), text, attachments: [] as string[] }));
    const prompts: any[] = [];
    const model = scriptedModel(Array.from({ length: 4 }, (_, n) =>
      stream(...textChunks(`reply-${n}`, `answer-${n}`), finishChunk('stop'))), prompts);
    const session = new HarnessSession(makeOpts({ takeReadyBusyMessage: () => queue.shift() }), async () => model as any);
    const events = collect(session);
    await session.send('first');
    expect(events.filter(e => e.type === 'user-message').map(e => e.data.text)).toEqual(['first', 'same', 'same', 'last']);
    expect(events.filter(e => e.type === 'turn-complete')).toHaveLength(1);
    expect(prompts).toHaveLength(4);
    expect(queue).toHaveLength(0);
  });

  it.each(['allow', 'deny'] as const)('leaves a pending approval open for busy input until the human answers %s', async (behavior) => {
    let answer!: (decision: AskDecision) => void;
    let asked!: () => void;
    const open = new Promise<void>(resolve => { asked = resolve; });
    const decision = new Promise<AskDecision>(resolve => { answer = resolve; });
    const queue: Array<{ id: string; text: string; attachments: string[] }> = [];
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'updated'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ({ action: 'ask', denyListed: false }),
      askUser: () => { asked(); return decision; }, takeReadyBusyMessage: () => queue.shift(),
    }), async () => model as any);
    const events = collect(session);
    const turn = session.send('first');
    await open;
    queue.push({ id: 'follow', text: 'new instructions', attachments: [] });
    expect(events.filter(e => e.type === 'user-message')).toHaveLength(1);
    expect((read as any).calls).toHaveLength(0);
    answer({ behavior } as AskDecision);
    await turn;
    expect((read as any).calls).toHaveLength(behavior === 'allow' ? 2 : 0);
    expect(events.filter(e => e.type === 'tool-result')).toHaveLength(2);
    expect(events.filter(e => e.type === 'user-message').map(e => e.data.text)).toEqual(['first', 'new instructions']);
    expect(JSON.stringify(seen[1])).toContain('new instructions');
  });

  it('restores a claimed message when accepting its event throws', async () => {
    const queue = [{ id: 'follow', text: 'survive', attachments: [] as string[] }];
    const restored: string[] = [];
    const model = scriptedModel([stream(...textChunks('a', 'first'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ tools: [], takeReadyBusyMessage: () => {
      const item = queue.shift();
      return item && { ...item, restore: () => { restored.push(item.id); queue.unshift(item); } };
    } }), async () => model as any);
    session.on('transcript-event', (e: TranscriptEvent) => {
      if (e.type === 'user-message' && e.data.text === 'survive') throw new Error('append refused');
    });
    await session.send('first');
    expect(restored).toEqual(['follow']);
    expect(queue.map(item => item.text)).toEqual(['survive']);
  });

  it.each(['decision', 'approval broker'] as const)('pairs permission %s failure without executing announced calls and permits the next send', async (failure) => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('next', 'next reply'), finishChunk('stop')),
    ], seen);
    const error = new Error('permission store EACCES');
    const session = new HarnessSession(makeOpts({ tools: [read],
      decide: async () => { if (failure === 'decision') throw error; return { action: 'ask', denyListed: false }; },
      askUser: async () => { throw error; },
    }), async () => model as any);
    const events = collect(session);
    await session.send('first');
    expect(events.filter(e => e.type === 'tool-use').map(e => e.data.toolUseId)).toEqual(['c1', 'c2']);
    const results = events.filter(e => e.type === 'tool-result');
    expect(results.map(e => e.data.toolUseId)).toEqual(['c1', 'c2']);
    expect(results.every(e => e.data.isError && !/user declined|user interrupted/i.test(e.data.toolResult ?? ''))).toBe(true);
    expect(results[0].data.toolResult).toContain('permission store EACCES');
    expect(events.find(e => e.type === 'session-error')?.data.text).toContain('permission store EACCES');
    expect((read as any).calls).toHaveLength(0);
    await session.send('next');
    expect(seen).toHaveLength(2);
    expect(events.filter(e => e.type === 'session-error')).toHaveLength(1);
  });

  it.each(['decision', 'approval broker'] as const)('preserves a completed call when a later permission %s fails', async (failure) => {
    const read = fakeTool('Read');
    const model = scriptedModel([stream(
      toolCallChunk('c1', 'Read', { file_path: 'a.ts' }),
      toolCallChunk('c2', 'Read', { file_path: 'b.ts' }),
      toolCallChunk('c3', 'Read', { file_path: 'c.ts' }), finishChunk('tool-calls'))]);
    let decisions = 0;
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => {
      if (++decisions === 2) {
        if (failure === 'decision') throw new Error('permission lookup unavailable');
        return { action: 'ask', denyListed: false };
      }
      return ALLOW;
    }, askUser: async () => { throw new Error('permission lookup unavailable'); } }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const results = events.filter(e => e.type === 'tool-result');
    expect(results.map(e => e.data.toolUseId)).toEqual(['c1', 'c2', 'c3']);
    expect(results[0].data.toolResult).toBe('Read ran');
    expect(results[0].data.isError).toBe(false);
    expect(results[1].data.toolResult).toContain('permission lookup unavailable');
    expect(results[2].data.toolResult).toMatch(/not run/i);
    // Back-to-back reads start together (CONCURRENT_SAFE_TOOLS), so c3 may already have
    // looked at its file; it changes nothing, and its result is discarded, never delivered.
    expect((read as any).calls.map((a: any) => a.file_path)).toEqual(['a.ts', 'c.ts']);
    expect(results[2].data.toolResult).not.toContain('Read ran');
    expect(events.find(e => e.type === 'session-error')?.data.text).toContain('permission lookup unavailable');
  });

  it.each(['decision', 'approval broker'] as const)('reports a permission %s AbortError as a session error while the turn is live', async (failure) => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('next', 'usable'), finishChunk('stop')),
    ], seen);
    const error = Object.assign(new Error('permission storage aborted independently'), { name: 'AbortError' });
    const session = new HarnessSession(makeOpts({ tools: [read],
      decide: async () => { if (failure === 'decision') throw error; return { action: 'ask', denyListed: false }; },
      askUser: async () => { throw error; },
    }), async () => model as any);
    const events = collect(session);
    await session.send('first');
    expect(events.filter(e => e.type === 'tool-result').map(e => [e.data.toolUseId, e.data.isError])).toEqual([['c1', true], ['c2', true]]);
    expect(events.find(e => e.type === 'tool-result')?.data.toolResult).toContain('permission storage aborted independently');
    expect(events.find(e => e.type === 'session-error')?.data.text).toContain('permission storage aborted independently');
    expect(events.some(e => e.type === 'user-interrupt')).toBe(false);
    expect((read as any).calls).toHaveLength(0);
    await session.send('next');
    expect(seen).toHaveLength(2);
    expect(events.filter(e => e.type === 'session-error')).toHaveLength(1);
  });

  it.each(['decision', 'approval broker'] as const)('keeps a genuinely interrupted turn interrupted after a permission %s AbortError', async (failure) => {
    const read = fakeTool('Read');
    const model = scriptedModel([stream(
      toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }), finishChunk('tool-calls'))]);
    const error = Object.assign(new Error('approval callback aborted'), { name: 'AbortError' });
    let session: HarnessSession;
    session = new HarnessSession(makeOpts({ tools: [read],
      decide: async () => { if (failure === 'decision') { session.interrupt(); throw error; } return { action: 'ask', denyListed: false }; },
      askUser: async () => { session.interrupt(); throw error; },
    }), async () => model as any);
    const events = collect(session);
    await session.send('first');
    expect(events.filter(e => e.type === 'tool-result').map(e => e.data.toolUseId)).toEqual(['c1', 'c2']);
    expect(events.find(e => e.type === 'tool-result')?.data.toolResult).toContain('approval callback aborted');
    expect(events.filter(e => e.type === 'user-interrupt')).toHaveLength(1);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
    expect((read as any).calls).toHaveLength(0);
  });

  it('happy path: emits user-message → text → tool-use → tool-result → text → turn-complete IN ORDER', async () => {
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(...textChunks('a', 'Let me read.'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'All done.'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(types(events)).toEqual([
      'user-message', 'assistant-text', 'assistant-thinking', 'tool-use', 'tool-result',
      'assistant-text', 'assistant-thinking', 'turn-complete',
    ]);
    // Distinct partIds per step's text bubble.
    const texts = events.filter((e) => e.type === 'assistant-text');
    expect(texts[0].data.partId).toBeTruthy();
    expect(texts[1].data.partId).toBeTruthy();
    expect(texts[1].data.partId).not.toBe(texts[0].data.partId);
    // tool-use / tool-result carry the Read call.
    const use = events.find((e) => e.type === 'tool-use')!;
    expect(use.data.toolName).toBe('Read');
    expect(use.data.toolInput).toEqual({ file_path: 'x.ts' });
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.toolName).toBe('Read');
    expect(res.data.isError).toBe(false);
    expect(res.data.toolResult).toBe('Read ran');
    // The tool actually executed.
    expect((read as any).calls).toHaveLength(1);
  });

  it('records which company OpenRouter says served each step on the turn-complete usage, and nothing when none is named', async () => {
    // Card #69: lets a later study match cache misses to a change of serving company.
    const read = fakeTool('Read');
    const first = stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
      { ...finishChunk('tool-calls', 10, 2), providerMetadata: { openrouter: { servedBy: 'DeepInfra' } } });
    const second = stream(...textChunks('b', 'done'),
      { ...finishChunk('stop', 20, 3), providerMetadata: { openrouter: { servedBy: 'Fireworks' } } });
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => scriptedModel([first, second]) as any);
    const events = collect(session);
    await session.send('go');
    expect(events.find((e) => e.type === 'turn-complete')!.data.usage).toMatchObject({ servedBy: ['DeepInfra', 'Fireworks'] });
    // A provider that names no company leaves the key absent.
    const plain = new HarnessSession(makeOpts({}), async () => scriptedModel([stream(...textChunks('b', 'hi'), finishChunk('stop', 5, 1))]) as any);
    const plainEvents = collect(plain);
    await plain.send('go');
    expect(plainEvents.find((e) => e.type === 'turn-complete')!.data.usage).not.toHaveProperty('servedBy');
  });

  it('emits cumulative measured usage during a root turn', async () => {
    const read = fakeTool('Read');
    const first = stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
      { ...finishChunk('tool-calls', 10, 2), providerMetadata: { openrouter: { costUsd: 12 } } });
    const second = stream(...textChunks('b', 'done'), finishChunk('stop', 20, 3));
    const model = scriptedModel([first, second]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW,
      pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192, free: false }), async () => model as any);
    const events = collect(session);
    expect(session.currentUsageProgress).toBeNull();
    session.on('transcript-event', (e: TranscriptEvent) => {
      if (looseData(e).usageProgress && looseData(e).usageProgress?.inputTokens === 10) {
        expect(session.currentUsageProgress).toBe(e);
        session.setBinding({ providerId: 'openrouter', modelId: 'new' }, 16_384, undefined,
          { in: 9_000_000, out: 9_000_000 }, true);
      }
    });
    await session.send('go');
    const progress = events.filter((e) => e.type === 'assistant-thinking' && e.data.usageProgress);
    expect(progress).toHaveLength(2);
    expect(progress[0].data).not.toHaveProperty('text');
    expect(progress[0].data).not.toHaveProperty('partId');
    expect(looseData(progress[0]).usageProgress).toMatchObject({ inputTokens: 10, outputTokens: 2,
      // costUsd is the provider's own $12 (ours would be $14): the shown cost prefers what the provider reported.
      costUsd: 12, free: false, contextLength: 8192, contextUsedTokens: 12, providerCostUsd: 12 });
    expect(looseData(progress[1]).usageProgress).toMatchObject({ inputTokens: 30, outputTokens: 5,
      costUsd: 40, free: false, contextLength: 8192, contextUsedTokens: 23 });
    expect(looseData(progress[1]).usageProgress).not.toHaveProperty('providerCostUsd');
    expect(events.indexOf(progress[0])).toBeLessThan(events.findIndex((e) => e.type === 'tool-use'));
    expect(events.indexOf(progress[1])).toBeLessThan(events.findIndex((e) => e.type === 'turn-complete'));
    expect(events.find((e) => e.type === 'turn-complete')!.data.usage).toMatchObject({ costUsd: 40, free: false, contextLength: 8192 });
    expect(session.currentUsageProgress).toBeNull();

    const child = new HarnessSession(makeOpts({ isSpecialistChild: true }), async () => scriptedModel([second]) as any);
    const childEvents = collect(child);
    await child.send('go');
    expect(childEvents.some((e) => looseData(e).usageProgress)).toBe(false);
  });

  it('keeps a usage-silent step estimate out of later measured live progress', async () => {
    const first = stream(...textChunks('a', 'eight888'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage: { inputTokens: {}, outputTokens: {} } });
    const second = stream(...textChunks('b', 'done'), finishChunk('stop', 20, 3));
    const session = new HarnessSession(makeOpts({ tools: [fakeTool('Read')], decide: async () => ALLOW,
      pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192 }),
    async () => scriptedModel([first, second]) as any);
    const events = collect(session);
    await session.send('go');
    const progress = events.filter((e) => looseData(e).usageProgress).map((e) => looseData(e).usageProgress!);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ inputTokens: 20, outputTokens: 3,
      contextUsedTokens: 23, contextLength: 8192, free: false });
    expect(progress[0]).toHaveProperty('liveProgress', true);
    expect(progress[0]).not.toHaveProperty('costUsd'); // known rate, but silent step's bill is unknown
    expect(events.find((e) => e.type === 'turn-complete')!.data.usage).toMatchObject({
      inputTokens: 20, outputTokens: 5, costUsd: 30,
    }); // final accounting still includes the first step's chars/4 estimate
  });

  it('withdraws live cost when a measured request is followed by a usage-silent request', async () => {
    const first = stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
      finishChunk('tool-calls', 10, 2));
    const second = stream(...textChunks('b', 'done'),
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: {}, outputTokens: {} } });
    const session = new HarnessSession(makeOpts({ tools: [fakeTool('Read')], decide: async () => ALLOW,
      pricing: { in: 1_000_000, out: 2_000_000 } }),
    async () => scriptedModel([first, second]) as any);
    const events = collect(session);
    await session.send('go');
    const progress = events.filter((e) => looseData(e).usageProgress).map((e) => looseData(e).usageProgress!);
    expect(progress).toHaveLength(2);
    expect(progress[0]).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsd: 14 });
    expect(progress[1]).toMatchObject({ inputTokens: 10, outputTokens: 2, liveProgress: true });
    expect(progress[1]).not.toHaveProperty('costUsd');
  });

  it('reports provider-metadata-only cache tokens without inventing output or cost', async () => {
    const session = new HarnessSession(makeOpts({ pricing: { in: 1_000_000, out: 2_000_000, cacheRead: 500_000 },
      contextLength: 8192 }), async () => scriptedModel([
      stream(...textChunks('a', 'done'), { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' },
        providerMetadata: { local: { cacheReadTokens: 7 }, openrouter: { cacheWriteTokens: 5 } },
        usage: { inputTokens: {}, outputTokens: {} } }),
    ]) as any);
    const events = collect(session);
    await session.send('go');
    const progress = events.filter((e) => looseData(e).usageProgress).map((e) => looseData(e).usageProgress!);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 7,
      cacheCreationTokens: 5, contextLength: 8192 });
    expect(progress[0]).not.toHaveProperty('contextUsedTokens');
    expect(progress[0]).not.toHaveProperty('costUsd');
    expect(events.find((e) => e.type === 'turn-complete')!.data.usage).toMatchObject({
      inputTokens: 0, outputTokens: 1, cacheReadTokens: 7, cacheCreationTokens: 5,
    });
  });

  it('does not price or estimate completion/context for input-only provider usage', async () => {
    const session = new HarnessSession(makeOpts({ pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192 }),
      async () => scriptedModel([stream(...textChunks('a', 'eight888'), {
        type: 'finish', finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 10 }, outputTokens: {} },
      })]) as any);
    const events = collect(session);
    await session.send('go');
    const progress = looseData(events.find((e) => looseData(e).usageProgress)!).usageProgress!;
    expect(progress).toMatchObject({ inputTokens: 10, outputTokens: 0, liveProgress: true });
    expect(progress).not.toHaveProperty('costUsd');
    expect(progress).not.toHaveProperty('contextUsedTokens');
    expect(events.find((e) => e.type === 'turn-complete')!.data.usage).toMatchObject({
      inputTokens: 10, outputTokens: 2, costUsd: 14,
    });
  });

  it('retains the unpriced signal for a genuinely missing rate card', async () => {
    const session = new HarnessSession(makeOpts({ pricing: null, free: false }),
      async () => scriptedModel([stream(...textChunks('a', 'done'), finishChunk('stop', 10, 2))]) as any);
    const events = collect(session);
    await session.send('go');
    expect(looseData(events.find((e) => looseData(e).usageProgress)!).usageProgress).toMatchObject({ costUsd: null, free: false });
  });

  it('does not fabricate progress for absent usage and clears measured progress on interrupt', async () => {
    const silent = new HarnessSession(makeOpts({}), async () => scriptedModel([
      stream(...textChunks('a', 'done'), { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' } }),
    ]) as any);
    const silentEvents = collect(silent);
    await silent.send('go');
    expect(silentEvents.some((e) => looseData(e).usageProgress)).toBe(false);
    expect(silent.currentUsageProgress).toBeNull();

    const session = new HarnessSession(makeOpts({ tools: [fakeTool('Read')], decide: async () => ALLOW }),
      async () => scriptedModel([stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 10, 2))]) as any);
    const events = collect(session);
    session.on('transcript-event', (e: TranscriptEvent) => {
      if (e.type === 'tool-result') session.interrupt();
    });
    await session.send('go');
    expect(events.some((e) => looseData(e).usageProgress)).toBe(true);
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(session.currentUsageProgress).toBeNull();
  });

  it('clears progress on error and destroy', async () => {
    const read = fakeTool('Read');
    const first = stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 10, 2));
    const model = scriptedModel([first, stream({ type: 'error', error: new Error('provider unavailable') })]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.some((e) => looseData(e).usageProgress)).toBe(true);
    expect(events.some((e) => e.type === 'session-error')).toBe(true);
    expect(session.currentUsageProgress).toBeNull();

    const next = new HarnessSession(makeOpts({}), async () => scriptedModel([stream(...textChunks('b', 'done'), finishChunk('stop', 1, 1))]) as any);
    next.on('transcript-event', (e: TranscriptEvent) => {
      if (e.type === 'assistant-thinking' && e.data.usageProgress) {
        expect(next.currentUsageProgress).toBe(e);
        next.destroy();
        expect(next.currentUsageProgress).toBeNull();
      }
    });
    await next.send('go');
    expect(next.currentUsageProgress).toBeNull();
  });

  it('omits estimated context from progress when only output usage is measured', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'done'), finishChunk('stop', 0, 3))]);
    const session = new HarnessSession(makeOpts({ contextLength: 8192 }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const progress = looseData(events.find((e) => looseData(e).usageProgress)!).usageProgress!;
    expect(progress).toMatchObject({ inputTokens: 0, outputTokens: 3, contextLength: 8192 });
    expect(progress).not.toHaveProperty('contextUsedTokens');
  });

  it('builds history: user / assistant(text+tool-call) / tool(result) / assistant(text)', async () => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    collect(session);
    await session.send('go');
    // The SECOND step's prompt is the accumulated history — it must contain the
    // assistant tool-call and the tool-result output value.
    const p = JSON.stringify(seen[1]);
    expect(p).toContain('go');            // user
    expect(p).toContain('reading');       // assistant text
    expect(p).toContain('tool-call');     // assistant tool-call part
    expect(p).toContain('Read ran');      // tool-result output value
  });

  it('parallel calls in ONE step: ALL tool-use events precede ALL tool-result events; history is assistant[text,c1,c2] + tool[r1,r2]', async () => {
    // All tool-use events come before all results: rebuildHistory groups steps
    // by event adjacency.
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(
        ...textChunks('a', 'reading two'),
        toolCallChunk('c1', 'Read', { file_path: 'a.ts' }),
        toolCallChunk('c2', 'Read', { file_path: 'b.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    // Event order: both uses, THEN both results (in call order).
    const toolEvents = events.filter((e) => e.type === 'tool-use' || e.type === 'tool-result');
    expect(toolEvents.map((e) => `${e.type}:${e.data.toolUseId}`)).toEqual([
      'tool-use:c1', 'tool-use:c2', 'tool-result:c1', 'tool-result:c2',
    ]);
    // History: ONE assistant message [text, c1, c2], then ONE tool message [r1, r2].
    const history = (session as any).history as any[];
    expect(history[1].role).toBe('assistant');
    expect(history[1].content.map((p: any) => p.type)).toEqual(['text', 'tool-call', 'tool-call']);
    expect(history[1].content.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolCallId)).toEqual(['c1', 'c2']);
    expect(history[2].role).toBe('tool');
    expect(history[2].content.map((p: any) => p.toolCallId)).toEqual(['c1', 'c2']);
    expect((read as any).calls).toHaveLength(2);
  });

  it('runs back-to-back read-only calls at the same time but keeps results in the model’s order', async () => {
    // Each Read waits for a release we control: if the loop were serial, the
    // second Read could never start while the first is held, and this test hangs.
    const releases: Array<() => void> = [];
    const startedPaths: string[] = [];
    const read = fakeTool('Read', {
      onExecute: (args: any) => new Promise((resolve) => {
        startedPaths.push(args.file_path);
        releases.push(() => resolve({ text: `read ${args.file_path}` }));
      }),
    });
    const model = scriptedModel([
      stream(
        toolCallChunk('c1', 'Read', { file_path: 'a.ts' }),
        toolCallChunk('c2', 'Read', { file_path: 'b.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    const turn = session.send('go');
    await vi.waitFor(() => expect(startedPaths).toEqual(['a.ts', 'b.ts']));   // both running at once
    releases[1]();   // the SECOND finishes first…
    releases[0]();
    await turn;
    const results = events.filter((e) => e.type === 'tool-result');
    // …yet results are recorded in call order, so history and the saved chat match a serial run.
    expect(results.map((e) => `${e.data.toolUseId}:${e.data.toolResult}`)).toEqual(['c1:read a.ts', 'c2:read b.ts']);
    const history = (session as any).history as any[];
    expect(history[2].content.map((p: any) => p.toolCallId)).toEqual(['c1', 'c2']);
  });

  it('identical lookups in one step: the 3rd and 4th get a steering note, no question card, and are not run', async () => {
    const read = fakeTool('Read');
    const doomAsks: string[] = [];
    const model = scriptedModel([
      stream(
        ...[1, 2, 3, 4].map((n) => toolCallChunk(`c${n}`, 'Read', { file_path: 'same.ts' })),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW,
      askUser: async (req: AskRequest) => { if (req.toolName === 'doom_loop') doomAsks.push(req.toolName); return { behavior: 'allow' } as AskDecision; },
    }), async () => model as any);
    await session.send('go');
    expect(doomAsks).toHaveLength(0);
    expect((read as any).calls).toHaveLength(2);
  });

  const fetchStep = () => scriptedModel([
    stream(
      toolCallChunk('c1', 'WebFetch', { file_path: 'https://a.example/1' }),
      toolCallChunk('c2', 'WebFetch', { file_path: 'https://a.example/2' }),
      finishChunk('tool-calls'),
    ),
    stream(...textChunks('b', 'done'), finishChunk('stop')),
  ]);
  const heldFetch = (held: Array<() => void>) => fakeTool('WebFetch', {
    permissionSubject: () => 'a.example',
    onExecute: () => new Promise((resolve) => { held.push(() => resolve({ text: 'page' })); }),
  });

  it('fetches already-allowed web pages at the same time', async () => {
    const held: Array<() => void> = [];
    const session = new HarnessSession(makeOpts({ tools: [heldFetch(held)], decide: async () => ALLOW }), async () => fetchStep() as any);
    const turn = session.send('go');
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held.forEach((release) => release());
    await turn;
  });

  it('asks about a new website once, one fetch at a time', async () => {
    const held: Array<() => void> = [];
    const asked: string[] = [];
    let answer!: (d: AskDecision) => void;
    const session = new HarnessSession(makeOpts({ tools: [heldFetch(held)],
      decide: async () => ({ action: 'ask', denyListed: false }),
      askUser: (req: AskRequest) => { asked.push(req.toolName); return new Promise<AskDecision>((r) => { answer = r; }); },
    }), async () => fetchStep() as any);
    const turn = session.send('go');
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(held).toHaveLength(0);
    answer({ behavior: 'allow' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held[0]();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]();
    await turn;
    expect(asked).toEqual(['WebFetch']);
  });

  it('starts at most eight lookups at once', async () => {
    const held: Array<() => void> = [];
    let holdNew = true;
    const read = fakeTool('Read', {
      onExecute: (args: any) => holdNew
        ? new Promise((resolve) => { held.push(() => resolve({ text: `read ${args.file_path}` })); })
        : { text: `read ${args.file_path}` },
    });
    const model = scriptedModel([
      stream(...Array.from({ length: 10 }, (_, n) => toolCallChunk(`c${n}`, 'Read', { file_path: `f${n}.ts` })), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const turn = session.send('go');
    await vi.waitFor(() => expect(held).toHaveLength(8));
    await new Promise((r) => setTimeout(r, 0));   // settle: nothing beyond the cap has started
    expect((read as any).calls).toHaveLength(8);
    holdNew = false;
    held.forEach((release) => release());
    await turn;
    expect((read as any).calls).toHaveLength(10);
  });

  it('never starts an Edit before the read-only calls ahead of it have finished', async () => {
    const order: string[] = [];
    let releaseRead!: () => void;
    const read = fakeTool('Read', {
      onExecute: () => new Promise((resolve) => { order.push('read-start'); releaseRead = () => { order.push('read-end'); resolve({ text: 'ok' }); }; }),
    });
    const edit = fakeTool('Edit', { onExecute: () => { order.push('edit'); return { text: 'edited' }; } });
    const model = scriptedModel([
      stream(
        toolCallChunk('c1', 'Read', { file_path: 'a.ts' }),
        toolCallChunk('c2', 'Edit', { file_path: 'a.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read, edit], decide: async () => ALLOW }), async () => model as any);
    const turn = session.send('go');
    await vi.waitFor(() => expect(order).toEqual(['read-start']));
    releaseRead();
    await turn;
    expect(order).toEqual(['read-start', 'read-end', 'edit']);
  });

  it('decide() deny → isError tool-result with the blocked message; model sees refusal; loop continues', async () => {
    const write = fakeTool('Write');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'deny', denyListed: false }) }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.isError).toBe(true);
    expect(res.data.toolResult).toMatch(/blocked by a permission rule/);
    expect((write as any).calls).toHaveLength(0);       // never executed
    expect(JSON.stringify(seen[1])).toMatch(/blocked by a permission rule/); // model receives it
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);       // loop continued to completion
  });

  // A deny's own reason replaces the generic copy, or a specialist retries the same call.
  it('decide() deny WITH a message surfaces that message verbatim instead of the generic copy', async () => {
    const write = fakeTool('Write');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(
      makeOpts({ tools: [write], decide: async () => ({ action: 'deny', denyListed: false, message: 'The Write tool is not available to this specialist.' }) }),
      async () => model as any,
    );
    const events = collect(session);
    await session.send('go');
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.isError).toBe(true);
    expect(res.data.toolResult).toBe('The Write tool is not available to this specialist.');
    expect(res.data.toolResult).not.toMatch(/blocked by a permission rule/);
    expect(JSON.stringify(seen[1])).toMatch(/not available to this specialist/); // model receives the REASON
    expect((write as any).calls).toHaveLength(0);
  });

  it('decide() ask → askUser; allow executes, deny returns "user declined" and does NOT execute', async () => {
    // Scenario A: ask → allow → executes.
    {
      const write = fakeTool('Write');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0].toolName).toBe('Write');
      expect((write as any).calls).toHaveLength(1);
      expect(events.find((e) => e.type === 'tool-result')!.data.isError).toBe(false);
    }
    // Scenario B: ask → deny → refusal, not executed.
    {
      const write = fakeTool('Write');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/user declined/i);
      expect((write as any).calls).toHaveLength(0);
    }
  });

  it('allows external file edits across folders only after a root session grant, and resets on resume', async () => {
    const edit = fakeTool('Edit', { permissionSubject: (args: any) => args.file_path });
    const outsideA = path.join(os.tmpdir(), 'yc-outside-a', 'one.ts');
    const outsideB = path.join(os.tmpdir(), 'yc-outside-b', 'two.ts');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: outsideA }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'Edit', { file_path: outsideB }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', allowExternalEditsForSession: true }));
    const session = new HarnessSession(makeOpts({ tools: [edit], decide: async () => ALLOW, askUser }), async () => model as any);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);
    expect(askUser.mock.calls[0][0]).toMatchObject({ toolName: 'Edit', external: true });
    expect((edit as any).calls).toHaveLength(2);
    session.seedHistory([]);
    const next = scriptedModel([
      stream(toolCallChunk('c3', 'Edit', { file_path: outsideB }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    (session as any).modelFactory = async () => next as any;
    await session.send('again');
    expect(askUser).toHaveBeenCalledTimes(2);
  });

  it('never applies an external-file grant to a specialist child', async () => {
    const edit = fakeTool('Edit', { permissionSubject: (args: any) => args.file_path });
    const outside = path.join(os.tmpdir(), 'yc-outside', 'one.ts');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: outside }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'Edit', { file_path: outside }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', allowExternalEditsForSession: true }));
    const session = new HarnessSession(makeOpts({ tools: [edit], decide: async () => ALLOW, askUser, isSpecialistChild: true }), async () => model as any);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(2);
  });

  it('"for this conversation" quiets ordinary edits only: secrets and outside files still stop, and a resume forgets it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-edit-chat-'));
    const edit = fakeTool('Edit', { permissionSubject: (args: any) => args.file_path });
    const outside = path.join(os.tmpdir(), 'yc-outside-chat', 'one.ts');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: 'src/a.ts' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'Edit', { file_path: 'src/b.ts' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c3', 'Edit', { file_path: '.env' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c4', 'Edit', { file_path: outside }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (r: AskRequest): Promise<AskDecision> => (r.external ? { behavior: 'deny' } : { behavior: 'allow', allowEditsForChat: true }));
    const session = new HarnessSession(makeOpts({ cwd: root, tools: [edit], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    // a.ts asked once; b.ts rode on the grant; .env was refused by the secrets guard before any card; the outside file asked.
    expect(askUser.mock.calls.map((c) => [c[0].external, c[0].subject])).toEqual([[false, 'src/a.ts'], [true, outside]]);
    expect((edit as any).calls).toHaveLength(2);
    expect(events.filter((e) => e.type === 'tool-result').some((e) => /credential or secret/.test(String(e.data.toolResult)))).toBe(true);
    session.seedHistory([]);
    (session as any).modelFactory = async () => scriptedModel([
      stream(toolCallChunk('c5', 'Edit', { file_path: 'src/c.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]) as any;
    await session.send('again');
    expect(askUser.mock.calls.filter((c) => c[0].subject === 'src/c.ts')).toHaveLength(1);
  });

  it('"for this conversation" never applies to a deny-list stop or to a specialist child', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-edit-chat-'));
    const edit = fakeTool('Edit', { permissionSubject: (args: any) => args.file_path });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: 'src/a.ts' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'Edit', { file_path: 'src/b.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', allowEditsForChat: true }));
    const child = new HarnessSession(makeOpts({ cwd: root, tools: [edit], decide: async () => ({ action: 'ask', denyListed: false }), askUser, isSpecialistChild: true }), async () => model as any);
    await child.send('go');
    expect(askUser).toHaveBeenCalledTimes(2);
  });

  it('"Always allow" on an edit with the folder choice emits a rule for Edit and Write in that folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-edit-chat-'));
    const edit = fakeTool('Edit', { permissionSubject: (args: any) => args.file_path });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: 'src/ui/a.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true, grantScope: 'folder' }));
    const session = new HarnessSession(makeOpts({ cwd: root, tools: [edit], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    const remembered: any[] = [];
    session.on('remember-rule', (r) => remembered.push(r));
    await session.send('go');
    expect(remembered.map((r) => [r.tool, r.pattern, r.match])).toEqual([['Edit', 'src/ui', 'folder'], ['Write', 'src/ui', 'folder']]);
  });

  it('asks before a comment tool reaches a file outside the project, and "Allow for this chat" covers every later outside file until resume', async () => {
    const read = fakeTool('ReadFileComments', { schema: z.object({ path: z.string() }) });
    const outsideA = path.join(os.tmpdir(), 'yc-outside-a', 'notes.md');
    const outsideB = path.join(os.tmpdir(), 'yc-outside-b', 'other.md');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'ReadFileComments', { path: outsideA }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'ReadFileComments', { path: outsideB }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', allowOutsideCommentsForSession: true }));
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);
    expect(askUser.mock.calls[0][0]).toMatchObject({ toolName: 'ReadFileComments', external: true });
    expect((read as any).calls).toHaveLength(2);
    session.seedHistory([]);
    (session as any).modelFactory = async () => scriptedModel([
      stream(toolCallChunk('c3', 'ReadFileComments', { path: outsideB }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]) as any;
    await session.send('again');
    expect(askUser).toHaveBeenCalledTimes(2);
  });

  it('a comment tool inside the project never asks, and a plain "Yes" covers only that call', async () => {
    const read = fakeTool('ReadFileComments', { schema: z.object({ path: z.string() }) });
    const outside = path.join(os.tmpdir(), 'yc-outside', 'notes.md');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'ReadFileComments', { path: 'inside.md' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'ReadFileComments', { path: outside }), finishChunk('tool-calls')),
      stream(toolCallChunk('c3', 'ReadFileComments', { path: outside }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(2);
    expect((read as any).calls).toHaveLength(3);
  });

  it('asks for a Word file outside the project like any other outside file', async () => {
    const read = fakeTool('ReadFileComments', { schema: z.object({ path: z.string() }) });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'ReadFileComments', { path: path.join(os.tmpdir(), 'yc-outside', 'report.docx') }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);
    expect(askUser.mock.calls[0][0].external).toBe(true);
    expect((read as any).calls).toHaveLength(1);
    expect(events.find((e) => e.type === 'tool-result')!.data.toolResult).not.toMatch(/Word or Excel/);
  });

  it('never applies the outside-comments grant to a specialist child', async () => {
    const read = fakeTool('ReadFileComments', { schema: z.object({ path: z.string() }) });
    const outside = path.join(os.tmpdir(), 'yc-outside', 'notes.md');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'ReadFileComments', { path: outside }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'ReadFileComments', { path: outside }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', allowOutsideCommentsForSession: true }));
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser, isSpecialistChild: true }), async () => model as any);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(2);
  });

  it('askUser canceled → user-interrupt, turn ends, NO turn-complete', async () => {
    const write = fakeTool('Write');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
    const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
    expect((write as any).calls).toHaveLength(0);
  });

  it('invalid args (schema mismatch) → isError corrective result, tool NOT executed, loop continues', async () => {
    const write = fakeTool('Write', { schema: z.object({ file_path: z.string() }) });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 123 }), finishChunk('tool-calls')),  // wrong type
      stream(...textChunks('b', 'fixed'), finishChunk('stop')),
    ]);
    const decide = vi.fn(async () => ALLOW);
    const session = new HarnessSession(makeOpts({ tools: [write], decide }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.isError).toBe(true);
    expect(res.data.toolResult).toMatch(/Invalid arguments/);
    expect((write as any).calls).toHaveLength(0);
    expect(decide).not.toHaveBeenCalled();               // validation precedes permission
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('unknown parameter → corrective result naming the valid parameters; the corrected call runs; no doom-loop misfire', async () => {
    // A schema-rejected call never enters the doom-loop window, so wrong tries
    // followed by the corrected call must not trip the ask.
    const grep = fakeTool('Grep', { schema: z.object({ pattern: z.string(), ignore_case: z.boolean().optional() }).strict() });
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const wrong = () => stream(toolCallChunk('c', 'Grep', { pattern: 'x', '-i': true }), finishChunk('tool-calls'));
    const model = scriptedModel([
      wrong(), wrong(),
      stream(toolCallChunk('c3', 'Grep', { pattern: 'x', ignore_case: true }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'found it'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [grep], decide: async () => ALLOW, askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const results = events.filter((e) => e.type === 'tool-result');
    expect(results).toHaveLength(3);
    expect(results[0].data.isError).toBe(true);
    expect(results[0].data.toolResult).toBe(
      'Invalid arguments for Grep: unknown parameter(s) "-i". Valid parameters: pattern, ignore_case. Fix the arguments and call again.',
    );
    expect(results[2].data.isError).toBeFalsy();
    expect((grep as any).calls).toEqual([{ pattern: 'x', ignore_case: true }]);   // only the corrected call executed
    expect(askUser.mock.calls.some((c) => c[0].toolName === 'doom_loop')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);           // the turn continued, no crash
  });

  // WHY: the person was asked to approve a hire that then failed at once.
  it.each([
    ['a brief under the minimum', { agent: 'explorer', prompt: 'do it' }, /too short/],
    ['a placeholder brief', { agent: 'explorer', prompt: `task ${'1'.repeat(40)}` }, /placeholder/],
    ['an unknown specialist', { agent: 'wizard', prompt: 'a'.repeat(50) }, /Unknown specialist/],
    ['a missing work folder', { agent: 'explorer', prompt: 'a'.repeat(50), work_dir: undefined }, /needs "agent"/],
  ])('a hire with %s goes back to the model without an approval card', async (_name, bad, words) => {
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('t', 'Task', { description: 'Look around', work_dir: '.', ...bad }), finishChunk('tool-calls')),
      stream(...textChunks('z', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [createTaskTool()], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.find((e) => e.type === 'tool-result')!.data.toolResult).toMatch(words);
    expect(askUser).not.toHaveBeenCalled();
  });

  it('doom loop: the 3rd identical call is answered with a steering note and the turn goes on; the question card is only the backstop at twice the threshold', async () => {
    const dup = () => stream(toolCallChunk('c', 'Read', { file_path: 'same.ts' }), finishChunk('tool-calls'));
    // 3rd identical call: steered, NOT run, no ask, turn completes.
    {
      const read = fakeTool('Read');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
      const model = scriptedModel([dup(), dup(), dup(), stream(...textChunks('z', 'stop'), finishChunk('stop'))]);
      const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect(askUser.mock.calls.some((c) => c[0].toolName === 'doom_loop')).toBe(false);
      const last = events.filter((e) => e.type === 'tool-result').at(-1)!;
      expect(last.data.toolResult).toMatch(/Not run: this exact Read call has now been made 3 times in a row/);
      expect((read as any).calls).toHaveLength(2);
      expect((events.at(-1) as any).data.stopReason).toBe('end_turn');
    }
    // 6th identical call: the old question card, and allow resets the window so the call runs.
    {
      const read = fakeTool('Read');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = scriptedModel([dup(), dup(), dup(), dup(), dup(), dup(), stream(...textChunks('z', 'stop'), finishChunk('stop'))]);
      const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
      collect(session);
      await session.send('go');
      expect(askUser.mock.calls.filter((c) => c[0].toolName === 'doom_loop')).toHaveLength(1);
      expect((read as any).calls).toHaveLength(3);   // calls 1, 2 and the allowed 6th
    }
  });

  it('doom loop: an alternating 2-cycle (A,B,A,B,A,B) is caught with a steering note on the 6th call', async () => {
    const read = fakeTool('Read');
    const call = (f: string) => stream(toolCallChunk(`c${f}`, 'Read', { file_path: f }), finishChunk('tool-calls'));
    const model = scriptedModel([call('a.ts'), call('b.ts'), call('a.ts'), call('b.ts'), call('a.ts'), call('b.ts'), stream(...textChunks('z', 'ok'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const results = events.filter((e) => e.type === 'tool-result');
    expect(results).toHaveLength(6);
    expect(results.slice(0, 5).some((r) => /Not run/.test(String(r.data.toolResult)))).toBe(false);
    expect(String(results[5].data.toolResult)).toMatch(/going round in a circle/);
    expect((read as any).calls).toHaveLength(5);
  });

  it.each([
    { modelId: 'm', steps: 26, tier: 'default (former 25-step)' },
    { modelId: 'anthropic/claude-opus-4-8', steps: 51, tier: 'frontier (former 50-step)' },
  ])('specialist children bypass the $tier fallback without a max_steps ask', async ({ modelId, steps }) => {
    const read = fakeTool('Read');
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
    const toolStep = (i: number) => stream(
      toolCallChunk(`c${i}`, 'Read', { file_path: `file-${i}.ts` }),
      finishChunk('tool-calls'),
    );
    const model = scriptedModel([
      ...Array.from({ length: steps }, (_, i) => toolStep(i + 1)),
      stream(...textChunks('done', 'REPORT: complete'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(
      makeOpts({
        binding: { providerId: 'openrouter', modelId },
        tools: [read],
        decide: async () => ALLOW,
        askUser,
        isSpecialistChild: true,
      }),
      async () => model as any,
    );
    const events = collect(session);

    await session.send('go');

    expect((read as any).calls).toHaveLength(steps);
    expect(askUser.mock.calls.some((call) => call[0].toolName === 'max_steps')).toBe(false);
    expect(events.find((event) => event.type === 'turn-complete')?.data.stopReason).toBe('end_turn');
  });

  it('root sessions without an explicit maxSteps run beyond the former 50-step boundary without asking', async () => {
    const read = fakeTool('Read');
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
    const scripts = Array.from({ length: 51 }, (_, index) =>
      stream(toolCallChunk(`c${index}`, 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
    );
    scripts.push(stream(...textChunks('done', 'finished'), finishChunk('stop')));
    const harness = { ...HARNESS, limits: { maxTokens: 256 } };
    const model = scriptedModel(scripts);
    const session = new HarnessSession(makeOpts({ harness, tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.filter((event) => event.type === 'tool-use')).toHaveLength(51);
    expect(askUser).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: 'max_steps' }));
    expect(events.find((event) => event.type === 'turn-complete')?.data.stopReason).toBe('end_turn');
  });

  it('a message that joins the running turn starts the keep-going count over', async () => {
    const twoStepHarness: HarnessManifest = { ...HARNESS, limits: { maxSteps: 2, maxTokens: 256 } };
    const queue: Array<{ id: string; text: string; attachments: string[] }> = [];
    const write = fakeTool('Write', { onExecute: () => {
      // Arrives during the SECOND step: without a reset that step would reach
      // the two-step limit and ask "keep going?".
      if ((write as any).calls.length === 2) queue.push({ id: 'f', text: 'also do this', attachments: [] });
      return { text: 'ok' };
    } });
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
    const tc = () => stream(toolCallChunk('c', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls'));
    const model = scriptedModel([tc(), tc(), tc(), stream(...textChunks('z', 'done'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ harness: twoStepHarness, tools: [write], decide: async () => ALLOW, askUser,
      takeReadyBusyMessage: () => queue.shift() }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(askUser.mock.calls.some((c) => c[0].toolName === 'max_steps')).toBe(false);
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
  });

  it('maxSteps: allow → loop continues (counter resets); deny → turn-complete stopReason max_steps', async () => {
    const twoStepHarness: HarnessManifest = { ...HARNESS, limits: { maxSteps: 2, maxTokens: 256 } };
    // deny path: two tool-calls hit the budget, ask denies → stopReason max_steps.
    {
      const write = fakeTool('Write');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
      const tc = () => stream(toolCallChunk('c', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls'));
      const model = scriptedModel([tc(), tc(), tc()]);
      const session = new HarnessSession(makeOpts({ harness: twoStepHarness, tools: [write], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect(askUser.mock.calls.some((c) => c[0].toolName === 'max_steps')).toBe(true);
      const done = events.find((e) => e.type === 'turn-complete')!;
      expect(done.data.stopReason).toBe('max_steps');
    }
    // allow path: budget ask allows, counter resets, model then stops normally.
    {
      const write = fakeTool('Write');
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const tc = () => stream(toolCallChunk('c', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls'));
      const model = scriptedModel([tc(), tc(), stream(...textChunks('z', 'stop'), finishChunk('stop'))]);
      const session = new HarnessSession(makeOpts({ harness: twoStepHarness, tools: [write], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect(askUser.mock.calls.some((c) => c[0].toolName === 'max_steps')).toBe(true);
      const done = events.find((e) => e.type === 'turn-complete')!;
      expect(done.data.stopReason).toBe('end_turn');    // continued past the budget, ended normally
    }
  });

  it('usage: per-step usages SUM into the turn-complete usage', async () => {
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 5, 3)),
      stream(...textChunks('b', 'done'), finishChunk('stop', 7, 4)),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.usage).toMatchObject({ inputTokens: 12, outputTokens: 7 });
    expect(typeof done.data.usage!.tokensPerSecond).toBe('number');
  });

  it('interrupt mid-execute: tool sees aborted signal; user-interrupt emitted, no turn-complete', async () => {
    let started = false;
    // A tool that blocks until the abort signal fires (i.e. until interrupt()).
    const slow = fakeTool('Write', {
      onExecute: (_args, ctx) => new Promise((resolve) => {
        started = true;
        ctx.signal.addEventListener('abort', () => resolve({ text: 'Canceled: the user interrupted this operation.', isError: true }));
      }),
    });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'unreached'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [slow], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    const p = session.send('go');
    // Wait for the tool to start executing, then interrupt.
    while (!started) await new Promise((r) => setTimeout(r, 2));
    session.interrupt();
    await p;
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
  });

  it('retry: attempt 1 errors immediately, attempt 2 streams clean → completes, no dup events', async () => {
    const retryable = Object.assign(new Error('temporary upstream'), { statusCode: 503 });
    const model = scriptedModel([
      stream({ type: 'error', error: retryable }),                    // attempt 1: immediate error, emits nothing
      stream(...textChunks('a', 'Hello!'), finishChunk('stop')),      // attempt 2: clean
    ]);
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const texts = events.filter((e) => e.type === 'assistant-text');
    expect(texts.map((e) => e.data.text).join('')).toBe('Hello!');    // no duplicate from attempt 1
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
  });

  // OpenRouter and OpenAI-compatible services put a mid-reply failure on the stream as a bare object; the AI
  // library wraps it with a status code. This fails if that wrapping ever goes away.
  it.each([
    ['a numbered code', { code: 502, message: 'Upstream error' }],
    ['a named type', { type: 'overloaded_error', message: 'Overloaded' }],
  ])('retry: an error sent partway through a reply as a bare object with %s is retried', async (_name, error) => {
    const model = scriptedModel([
      stream(...textChunks('old', 'ABANDONED'), { type: 'error', error }),
      stream(...textChunks('a', 'Hello!'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1], tools: [] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  // The real library against a server whose first reply is cut off: the words come from its flush().
  it('retry: a reply whose connection closes before the finish signal is asked for again', async () => {
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const replies = [chunk({ role: 'assistant', content: 'Hel' }, null), chunk({ role: 'assistant', content: 'Hello!' }, 'stop') + 'data: [DONE]\n\n'];
    let calls = 0;
    const model = createOpenAICompatible({
      name: 'custom', baseURL: 'http://127.0.0.1:9/v1',
      fetch: (async () => new Response(replies[calls++], { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch,
    })('m');
    const session = new HarnessSession(makeOpts({ retryDelays: [1, 1, 1], tools: [] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.filter((e) => e.type === 'session-error')).toEqual([]);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(calls).toBe(2);
  });

  it.each([503, 429, 'ECONNRESET'] as const)('retracts abandoned text and reasoning before transient retry %s', async (failureKind) => {
    const failure = Object.assign(new Error('transient failure'), typeof failureKind === 'number'
      ? { statusCode: failureKind } : { code: failureKind });
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...textChunks('abandoned', 'ABANDONED_ATTEMPT'), ...reasoningChunks('thought', 'old reasoning'),
        ...toolInputChunks('pending', 'Read', JSON.stringify({ file_path: 'pending' })), { type: 'error', error: failure }),
      stream(...textChunks('replacement', 'SUCCESSFUL_ATTEMPT'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ retryDelays: [1], tools: [fakeTool('Read')] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const dropIndex = events.findIndex(e => looseData(e).dropPart);
    const replacementIndex = events.findIndex(e => e.type === 'assistant-text' && e.data.text === 'SUCCESSFUL_ATTEMPT');
    expect(dropIndex).toBeGreaterThanOrEqual(0);
    expect(dropIndex).toBeLessThan(replacementIndex);
    expect(looseData(events[dropIndex]).dropPart!.partIds).toEqual(expect.arrayContaining(['abandoned', 'thought']));
    expect(events.some(e => looseData(e).toolPreparing?.toolCallId === 'pending' && looseData(e).toolPreparing?.cleared)).toBe(true);
    expect(JSON.stringify(session.acceptedHistory())).not.toContain('ABANDONED_ATTEMPT');
    expect(JSON.stringify((session as any).history)).not.toContain('ABANDONED_ATTEMPT');
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it('keeps the half-written answer, on screen and in history, when every retry fails before writing', async () => {
    const failure = Object.assign(new Error('temporary'), { statusCode: 503 });
    const model = scriptedModel([
      stream(...textChunks('old', 'HALF_ANSWER'), { type: 'error', error: failure }),
      stream({ type: 'error', error: failure }),
      stream({ type: 'error', error: new Error('replacement failed') }),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1, 1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.filter(e => looseData(e).dropPart)).toHaveLength(0);
    expect(events.some(e => e.type === 'session-error')).toBe(true);
    expect(JSON.stringify((session as any).history)).toContain('HALF_ANSWER');
    expect(JSON.stringify(session.acceptedHistory())).toContain('HALF_ANSWER');
  });

  const halfThenFail = () => stream(...textChunks('t', 'HALF_ANSWER'),
    { type: 'error', error: Object.assign(new Error('temporary'), { statusCode: 503 }) });
  const expectHalfKept = (session: HarnessSession, events: any[]) => {
    expect(events.filter(e => looseData(e).dropPart?.partIds.includes('t'))).toHaveLength(0);
    expect(JSON.stringify((session as any).history).split('HALF_ANSWER')).toHaveLength(2);
    expect(JSON.stringify(session.acceptedHistory())).toContain('HALF_ANSWER');
  };

  it('keeps the half-written answer when the retry only thinks and then fails', async () => {
    const model = scriptedModel([
      halfThenFail(),
      stream(...reasoningChunks('r', 'hmm'), { type: 'error', error: new Error('replacement failed') }),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.some(e => e.type === 'session-error')).toBe(true);
    expectHalfKept(session, events);
  });

  it.each([
    ['only thinks', [...reasoningChunks('r', 'hmm')]],
    ['writes nothing', []],
    ['writes only blank space', [...textChunks('t', '  \n')]],
  ])('keeps the half-written answer when the retry %s and ends, twice', async (_name, chunks) => {
    const empty = () => stream(...chunks, finishChunk('stop'));
    const model = scriptedModel([halfThenFail(), empty(), empty()]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.find(e => e.type === 'turn-complete')!.data.stopReason).toBe('empty_response');
    expectHalfKept(session, events);
  });

  it('keeps the half-written answer ahead of a background report that arrives after an empty retry', async () => {
    const model = scriptedModel([
      halfThenFail(), stream(finishChunk('stop')), stream(...textChunks('t', 'AFTER_REPORT'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    let spliced = false;
    session.setDeliveryBoundary(async () => { if (!spliced) { spliced = true; await session.spliceNotice('REPORT_TOKEN'); } });
    const events = collect(session);
    await session.send('go');
    expectHalfKept(session, events);
    const history = JSON.stringify((session as any).history);
    expect(history.indexOf('HALF_ANSWER')).toBeLessThan(history.indexOf('REPORT_TOKEN'));
    expect(history).toContain('AFTER_REPORT');
  });

  it('replaces the half-written answer once a retry thinks and then writes, thinking first', async () => {
    const model = scriptedModel([
      halfThenFail(),
      stream(...reasoningChunks('r', 'NEW_THOUGHT'), ...textChunks('t', 'WHOLE_ANSWER'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const at = (f: (e: any) => boolean) => events.findIndex(f);
    const drop = at(e => !!looseData(e).dropPart);
    const thought = at(e => looseData(e).text === 'NEW_THOUGHT');
    const answer = at(e => e.type === 'assistant-text' && e.data.text === 'WHOLE_ANSWER');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(thought).toBeGreaterThan(drop);
    expect(answer).toBeGreaterThan(thought);
    expect(JSON.stringify((session as any).history)).not.toContain('HALF_ANSWER');
  });

  it('replaces the half-written answer when the retry goes straight to a tool call', async () => {
    const model = scriptedModel([
      halfThenFail(),
      stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls')),
      stream(...textChunks('done', 'DONE'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1], tools: [fakeTool('Read')] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.filter(e => looseData(e).dropPart)).toHaveLength(1);
    expect(JSON.stringify((session as any).history)).not.toContain('HALF_ANSWER');
  });

  it("a closed service's card names it as the person added it", async () => {
    const refused = Object.assign(new Error('fetch failed'), { url: 'http://192.168.1.5:1234/v1', cause: { code: 'ECONNREFUSED' } });
    const model = scriptedModel([stream({ type: 'error', error: refused })]);
    Object.defineProperty(model, 'provider', { value: 'Test Cloud.chat' });
    const session = new HarnessSession(makeOpts({ retryDelays: [], checkInternet: async () => true, profile: resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null }) }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.text).toBe("Couldn't reach Test Cloud. Check that it is running, then Try again.");
  });

  // The local engine's verdict on a failed LOAD decides whether the step is asked again.
  const loadFailure = (kind: string, code: string) => Object.assign(new Error('load failed'), {
    statusCode: 500,
    responseBody: JSON.stringify({ error: { code: 500, message: "engine's words", type: 'model_load_failed', metadata: { loadFailure: { kind, code } } } }),
  });

  it('a model the engine can never load is asked ONCE: no retry, one clear error card', async () => {
    const seen: any[] = [];
    const session = new HarnessSession(makeOpts({ retryDelays: [1, 1, 1, 1, 1, 1] }), async () => scriptedModel([
      stream({ type: 'error', error: loadFailure('permanent', 'newer-engine') }),
      stream(...textChunks('t', 'SHOULD_NEVER_RUN'), finishChunk('stop')),
    ], seen) as any);
    const events = collect(session);
    await session.send('go');
    expect(seen).toHaveLength(1);
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.errorKind).toBe('model-load');
    expect(err.data.errorCode).toBe('newer-engine');
    expect(err.data.text).toBe("engine's words");
    expect(events.some((e) => e.type === 'assistant-thinking' && looseData(e).stallWarning)).toBe(false);   // no "trying again" line
  });

  it('a passing engine condition is retried a bounded number of times (twice), then reported', async () => {
    const seen: any[] = [];
    const busy = () => stream({ type: 'error', error: loadFailure('temporary', 'engine-busy') });
    const session = new HarnessSession(makeOpts({ retryDelays: [1, 1, 1, 1, 1, 1] }), async () => scriptedModel([busy(), busy(), busy(), busy(), busy()], seen) as any);
    const events = collect(session);
    await session.send('go');
    expect(seen).toHaveLength(3);                     // the first ask plus two retries - not the whole ladder
    expect(events.some((e) => e.type === 'session-error')).toBe(true);
  });

  it('keeps the final failed attempt partial when the transient retry budget is exhausted', async () => {
    const failure = Object.assign(new Error('temporary'), { statusCode: 503 });
    const model = scriptedModel([
      stream(...textChunks('old', 'abandoned'), { type: 'error', error: failure }),
      stream(...textChunks('new', 'final partial'), { type: 'error', error: failure }),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(events.filter(e => looseData(e).dropPart)).toHaveLength(1);
    expect(JSON.stringify((session as any).history)).toContain('final partial');
    expect(JSON.stringify((session as any).history)).not.toContain('abandoned');
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });

  it('tool-layer guard: path OUTSIDE cwd forces an ask even when decide() allows (external_directory)', async () => {
    // permissionSubject returns an absolute path outside the session cwd (C:/x)
    // → checkPathGuard verdict 'external' → forced ask, short-circuiting decide().
    const write = fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'C:/other/secrets-elsewhere.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [write], decide, askUser }), async () => model as any);
    collect(session);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);            // external forced the ask
    expect(askUser.mock.calls[0][0].toolName).toBe('Write');
    expect(decide).not.toHaveBeenCalled();               // external short-circuits configured decision
    expect((write as any).calls).toHaveLength(1);        // ask allowed → executed
  });

  it("an automation's run lets its own decide judge a file outside the work folder instead of forcing a question", async () => {
    const write = fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'C:/other/report.md' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [write], decide, askUser, decideJudgesOutsidePaths: true }), async () => model as any);
    collect(session);
    await session.send('go');
    expect(decide).toHaveBeenCalledWith('Write', 'C:/other/report.md', expect.anything());
    expect(askUser).not.toHaveBeenCalled();
    expect((write as any).calls).toHaveLength(1);
  });

  // Small models invent absolute paths from the project name ("/myproj/X.md").
  // Asking about a fictional path hangs the turn, so the model is corrected
  // instead — only when the file is confirmed inside the workspace.
  describe('an invented outside path that is really a workspace file', () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-path-'));
      fs.writeFileSync(path.join(root, 'ROADMAP.md'), '# roadmap');
    });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

    it('Read: no ask at all — the model is told the real workspace path', async () => {
      const read = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'Read', { file_path: `/${path.basename(root)}/ROADMAP.md` }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ cwd: root, tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');

      expect(askUser).not.toHaveBeenCalled();
      expect((read as any).calls).toHaveLength(0);       // NOT executed — the path is fiction
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toContain('ROADMAP.md');       // names the real path
      expect(res.data.toolResult).not.toMatch(/declined|permission rule/i); // never blames the user
    });

    it('Write is NOT diverted — creating a new file outside the workspace is a real request', async () => {
      // "Doesn't exist yet" is normal for Write, so nonexistence cannot mean
      // "the model must have meant the workspace copy". This one still asks.
      const write = fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'Write', { file_path: `/${path.basename(root)}/ROADMAP.md` }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ cwd: root, tools: [write], decide: async () => ALLOW, askUser }), async () => model as any);
      collect(session);
      await session.send('go');

      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ external: true });
    });

    // A real outside file reads with no card; Edit on it proves the invented-path
    // divert is not a jail hole.
    it('a REAL file outside the workspace is read with no ask, and the same file still asks for Edit', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'genuinely-outside-'));
      const target = path.join(outside, 'ROADMAP.md');
      fs.writeFileSync(target, '# a real external file');
      try {
        const read = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
        const askRead = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
        const readModel = scriptedModel([
          stream(toolCallChunk('c1', 'Read', { file_path: target }), finishChunk('tool-calls')),
          stream(...textChunks('b', 'ok'), finishChunk('stop')),
        ]);
        const readSession = new HarnessSession(makeOpts({ cwd: root, tools: [read], decide: async () => ALLOW, askUser: askRead }), async () => readModel as any);
        collect(readSession);
        await readSession.send('go');
        expect(askRead).not.toHaveBeenCalled();          // looking at it changes nothing
        expect((read as any).calls).toHaveLength(1);     // and it really ran

        const edit = fakeTool('Edit', { permissionSubject: (a: any) => a.file_path });
        const askEdit = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
        const editModel = scriptedModel([
          stream(toolCallChunk('c1', 'Edit', { file_path: target }), finishChunk('tool-calls')),
          stream(...textChunks('b', 'ok'), finishChunk('stop')),
        ]);
        const editSession = new HarnessSession(makeOpts({ cwd: root, tools: [edit], decide: async () => ALLOW, askUser: askEdit }), async () => editModel as any);
        collect(editSession);
        await editSession.send('go');
        expect(askEdit).toHaveBeenCalledTimes(1);        // the jail still holds for writes
        expect(askEdit.mock.calls[0][0]).toMatchObject({ external: true });
      } finally {
        fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
      }
    });

    // No workspace match: no replacement path is invented.
    it('an outside path with NO workspace match is not diverted — no guessing', async () => {
      const read = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
      const askRead = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const readModel = scriptedModel([
        stream(toolCallChunk('c1', 'Read', { file_path: '/nowhere-at-all/NOPE.md' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const readSession = new HarnessSession(makeOpts({ cwd: root, tools: [read], decide: async () => ALLOW, askUser: askRead }), async () => readModel as any);
      const events = collect(readSession);
      await readSession.send('go');
      expect(askRead).not.toHaveBeenCalled();
      expect((read as any).calls).toHaveLength(1);
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.toolResult).not.toMatch(/inside the workspace — retry/); // no invented replacement

      const edit = fakeTool('Edit', { permissionSubject: (a: any) => a.file_path });
      const askEdit = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const editModel = scriptedModel([
        stream(toolCallChunk('c1', 'Edit', { file_path: '/nowhere-at-all/NOPE.md' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const editSession = new HarnessSession(makeOpts({ cwd: root, tools: [edit], decide: async () => ALLOW, askUser: askEdit }), async () => editModel as any);
      collect(editSession);
      await editSession.send('go');
      expect(askEdit).toHaveBeenCalledTimes(1);
    });
  });

  // Permission boundaries are for changes only: reads outside the workspace
  // never ask, in any mode.
  describe('reads outside the workspace never ask (READ_ONLY_PATH_TOOLS)', () => {
    const OUTSIDE = 'C:/other/nothing-like-it-here.md';   // outside makeOpts' cwd, no workspace twin
    const readCases = [
      { name: 'Read', input: { file_path: OUTSIDE }, schema: undefined },
      { name: 'Grep', input: { path: OUTSIDE }, schema: z.object({ path: z.string() }) },
      { name: 'Glob', input: { path: OUTSIDE }, schema: z.object({ path: z.string() }) },
    ] as const;

    for (const c of readCases) {
      it(`${c.name}: an outside path runs with no ask, in every mode`, async () => {
        const tool = fakeTool(c.name, {
          ...(c.schema ? { schema: c.schema } : {}),
          permissionSubject: (a: any) => a.file_path ?? a.path,
        });
        const decide = vi.fn(async () => ALLOW);
        const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
        const model = scriptedModel([
          stream(toolCallChunk('c1', c.name, c.input), finishChunk('tool-calls')),
          stream(...textChunks('b', 'ok'), finishChunk('stop')),
        ]);
        const session = new HarnessSession(makeOpts({ tools: [tool], decide, askUser }), async () => model as any);
        collect(session);
        await session.send('go');
        expect(askUser).not.toHaveBeenCalled();          // the whole point
        expect(decide).toHaveBeenCalledTimes(1);         // configured rules STILL consulted
        expect((tool as any).calls).toHaveLength(1);
      });

      it(`${c.name}: an explicit deny rule still wins over the outside path`, async () => {
        // The guard stopped forcing an ask; it did not start forcing an allow.
        const tool = fakeTool(c.name, {
          ...(c.schema ? { schema: c.schema } : {}),
          permissionSubject: (a: any) => a.file_path ?? a.path,
        });
        const decide = vi.fn(async () => ({ action: 'deny', denyListed: false } as PermissionDecision));
        const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
        const model = scriptedModel([
          stream(toolCallChunk('c1', c.name, c.input), finishChunk('tool-calls')),
          stream(...textChunks('b', 'ok'), finishChunk('stop')),
        ]);
        const session = new HarnessSession(makeOpts({ tools: [tool], decide, askUser }), async () => model as any);
        collect(session);
        await session.send('go');
        expect((tool as any).calls).toHaveLength(0);     // refused
        expect(askUser).not.toHaveBeenCalled();
      });
    }

    it('a credential path is STILL hard-denied for Read — the secret block is untouched', async () => {
      const read = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const secret = path.join(os.homedir(), '.ssh', 'id_rsa');
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'Read', { file_path: secret }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect((read as any).calls).toHaveLength(0);       // never ran
      expect(askUser).not.toHaveBeenCalled();            // and never offered as a choice
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/credential|secret/i);
    });
  });

  // A URL is not a path: it must not be path-guarded as a credential file.
  it('WebFetch: a URL that ends in a credential-looking name is not path-guarded', async () => {
    const fetchTool = fakeTool('WebFetch', {
      schema: z.object({ url: z.string() }),
      permissionSubject: (a: any) => a.url,
    });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'WebFetch', { url: 'https://example.com/docs/.env.example' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [fetchTool], decide, askUser }), async () => model as any);
    collect(session);
    await session.send('go');
    expect((fetchTool as any).calls).toHaveLength(1);    // fetched, not refused as a secret
    expect(askUser).not.toHaveBeenCalled();
  });

  // internalReadRoots lets a parent Read its own session's spill file (a
  // truncated specialist report) without an outside-workspace ask.
  it('tool-layer guard: internalReadRoots lets the parent Read its own spill path without an ask', async () => {
    const spillDir = 'C:/spill/session-1';
    const read = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: `${spillDir}/child-1.report.md` }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(
      makeOpts({ tools: [read], decide, askUser, internalReadRoots: [spillDir] }), async () => model as any,
    );
    collect(session);
    await session.send('go');
    expect(askUser).not.toHaveBeenCalled();                          // internal root → no forced ask
    expect(decide).toHaveBeenCalledWith('Read', `${spillDir}/child-1.report.md`, expect.anything()); // reaches decide() normally
  });

  // Driven by Edit: outside reads never ask, so only a write can show the
  // exemption widening.
  it('tool-layer guard: internalReadRoots does not widen to a sibling directory — a write there still asks', async () => {
    const spillDir = 'C:/spill/session-1';
    const edit = fakeTool('Edit', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Edit', { file_path: 'C:/spill/not-our-session/x.txt' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(
      makeOpts({ tools: [edit], decide, askUser, internalReadRoots: [spillDir] }), async () => model as any,
    );
    collect(session);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);   // sibling directory outside the exempted root still forces an ask
  });

  // Task's permission subject is a `charter:work_dir` consent key, not a path, so
  // it must skip the path guard. The real Task tool replaces any fake every turn.
  // The expected subject is resolved against the session cwd because Windows
  // attaches a drive letter to '/etc/x'.
  it('tool-layer guard: Task is exempt (NON_PATH_SUBJECT_TOOLS) — its subject is a consent key, not a path', async () => {
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Task', { agent: 'worker', work_dir: '/etc/x' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ decide, askUser }), async () => model as any);
    collect(session);
    await session.send('go');
    // Consulted DIRECTLY (never short-circuited to a forced ask) — the guard
    // never ran checkPathGuard against "read-write:/etc/x" as though it were
    // an absolute path outside C:/x.
    expect(decide).toHaveBeenCalledWith('Task', `read-write:${path.resolve(FAKE_SESSION_CWD, '/etc/x').replace(/\\/g, '/')}`, expect.anything());
    expect(askUser).not.toHaveBeenCalled();
  });

  // An external-directory ask skips decide() forever, so a remembered rule could
  // never be consulted: do not offer to store one.
  describe('"Always allow" on an external-directory ask', () => {
    // permissionSubject returns the raw path so checkPathGuard sees it; cwd is
    // C:/x (makeOpts), so C:/other/... is external and C:/x/... is not.
    const pathTool = () => fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
    const oneWriteTo = (filePath: string) => scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: filePath }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);

    it('does not emit remember-rule when an external path forced the ask', async () => {
      const write = pathTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
      const model = oneWriteTo('C:/other/secrets-elsewhere.ts');
      const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ALLOW, askUser }), async () => model as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      collect(session);
      await session.send('go');
      expect(askUser).toHaveBeenCalledTimes(1);            // the ask still happens
      expect(remembered).toEqual([]);                      // …but nothing is persisted
    });

    it('marks an external-directory ask so the UI can suppress Always-allow', async () => {
      const write = pathTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = oneWriteTo('C:/other/secrets-elsewhere.ts');
      const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ALLOW, askUser }), async () => model as any);
      collect(session);
      await session.send('go');
      expect(askUser.mock.calls[0][0]).toMatchObject({ external: true });
    });

    // The control: an in-project ask still records the rule, and is NOT flagged
    // external — without this, deleting the emit entirely would pass the test above.
    it('still remembers a rule for an in-project ask, and does not flag it external', async () => {
      const write = pathTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
      const model = oneWriteTo('C:/x/in-project.ts');
      const session = new HarnessSession(
        makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }),
        async () => model as any,
      );
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      collect(session);
      await session.send('go');
      // match:'exact' — a file path containing '*' was a wildcard grant on this
      // exact code path until M5 2c.
      expect(remembered).toEqual([{ tool: 'Write', pattern: 'C:/x/in-project.ts', action: 'allow', match: 'exact' }]);
      expect(askUser.mock.calls[0][0].external).toBe(false);
    });
  });

  // A remembered grant beats the deny-list, so a wide enough saved approval let
  // `rm -rf ~` run silently. The removal-target floor (tools/rm-target.ts) sits
  // below every rule and only ever turns an allow into an ask.
  describe('removal-target floor', () => {
    const bashTool = () => fakeTool('Bash', {
      schema: z.object({ command: z.string() }),
      permissionSubject: (a: any) => a.command,
    });
    const oneBash = (command: string) => scriptedModel([
      stream(toolCallChunk('c1', 'Bash', { command }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const run = async (command: string, decide: () => Promise<PermissionDecision>, answer: AskDecision = { behavior: 'allow', always: true }) => {
      const bash = bashTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => answer);
      const session = new HarnessSession(makeOpts({ tools: [bash], decide, askUser }), async () => oneBash(command) as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      collect(session);
      await session.send('go');
      return { askUser, remembered, ran: (bash as any).calls.length };
    };

    it('asks before removing the home folder even when a saved grant allows the command', async () => {
      const { askUser, remembered, ran } = await run('rm -rf ~', async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'removal', external: false });
      expect(remembered).toEqual([]); // an answer of "always" stores nothing it could never honour
      expect(ran).toBe(1);            // the person said yes, so it runs
    });

    it('a no from the person stops the removal', async () => {
      const { ran } = await run('rm -rf ~', async () => ALLOW, { behavior: 'deny' });
      expect(ran).toBe(0);
    });

    it('never turns a deny rule into an ask', async () => {
      const { askUser, ran } = await run('rm -rf ~', async () => ({ action: 'deny', denyListed: false }));
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(0);
    });

    it('leaves an ordinary allowed removal alone', async () => {
      const { askUser, ran } = await run('rm -rf build', async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(1);
    });

    // The secret-path floor (tools/bash-secret-paths.ts): the file tools refuse
    // ~/.ssh and .env, so Bash reading them must at least ask — every time.
    it('asks before a command that names a secret file even when a saved grant allows it', async () => {
      const { askUser, remembered, ran } = await run('cat ~/.ssh/id_rsa', async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'secret-path', external: false });
      expect(remembered).toEqual([]);
      expect(ran).toBe(1);
    });

    // The files that decide what the assistant may do next always ask, even under a saved allow-everything grant.
    it.each([
      'echo \'{"rules":[]}\' > ~/.youcoded/permissions.json',
      'sed -i s/ask/allow/ $HOME/.youcoded/permission-modes.json',
      'cp evil.json ~/.claude/settings.json',
      'echo x > .git/hooks/pre-commit',
    ])('asks before Bash changes a protected settings file, even with a saved allow: %s', async (command) => {
      const { askUser, remembered, ran } = await run(command, async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config' });
      expect(remembered).toEqual([]);
      expect(ran).toBe(1);
    });

    it('a command that cannot be shown to only read a protected file asks with the check card', async () => {
      const { askUser, remembered, ran } = await run('some-unknown-tool ~/.youcoded/permissions.json', async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config-check' });
      expect(remembered).toEqual([]);
      expect(ran).toBe(1);
    });

    it.each([
      'cp evil.json ~/.youcode?/permissions.json', // a wildcard that could be the protected folder
      `ls ${'$('.repeat(5000)}`, // commands inside commands, too deep to read: this ended the turn with an error before anyone was asked
      'cd ~/.claud? && cp evil.json settings.json', // the folder is the wildcard, the file is plain
      `find . -exec ${'find . -exec '.repeat(10)}find . ${"-path '*a*/b?*' ".repeat(7000)}`, // more work than one command may take
    ])('a command that could change a protected file asks with the check card, even with a saved allow: %#', async (command) => {
      const { askUser, remembered } = await run(command, async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'protected-config-check' });
      expect(remembered).toEqual([]);
    });

    it('a read of the assistant\'s own chat history, chained and piped, does not ask', async () => {
      const { askUser, ran } = await run('cd ~/.youcoded/sessions; ls -lat | head -5 2>/dev/null', async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(1);
    });

    it('a plain read of a protected file does not ask', async () => {
      const { askUser, ran } = await run('cat ~/.youcoded/config.json', async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(1);
    });

    it.each(['Write', 'Edit'])('asks before the %s tool changes ~/.youcoded/permissions.json even with a saved allow', async (toolName) => {
      const tool = fakeTool(toolName, { schema: z.object({ file_path: z.string() }), permissionSubject: (a: any) => a.file_path });
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
      const target = require('path').join(require('os').homedir(), '.youcoded', 'permissions.json');
      const session = new HarnessSession(makeOpts({ tools: [tool], decide: async () => ALLOW, askUser }), async () => scriptedModel([
        stream(toolCallChunk('c1', toolName, { file_path: target }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'ok'), finishChunk('stop')),
      ]) as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      collect(session);
      await session.send('go');
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'protected-config' });
      expect(remembered).toEqual([]);
    });

    it('leaves a command that only mentions a similar word alone', async () => {
      const { askUser, ran } = await run('npm run env:check', async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(1);
    });
  });

  // A visible `sudo` always asks, even under a saved allow, because yes opens a
  // password prompt in the app. doas/su/pkexec/run0 are refused outright:
  // pkexec/run0 would raise the desktop's own dialog outside the app.
  describe('the admin floor', () => {
    const bashTool = () => fakeTool('Bash', {
      schema: z.object({ command: z.string() }),
      permissionSubject: (a: any) => a.command,
    });
    const oneBash = (command: string) => scriptedModel([
      stream(toolCallChunk('c1', 'Bash', { command }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const run = async (command: string, decide: () => Promise<PermissionDecision>, answer: AskDecision = { behavior: 'allow', always: true }) => {
      const bash = bashTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => answer);
      const session = new HarnessSession(makeOpts({ tools: [bash], decide, askUser }), async () => oneBash(command) as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      const events = collect(session);
      await session.send('go');
      return { askUser, remembered, ran: (bash as any).calls.length, events };
    };

    it('a session-only admin grant covers later commands but is never persisted or inherited by a new session', async () => {
      const bash = bashTool();
      const askUser = vi.fn(async (): Promise<AskDecision> => ({ behavior: 'allow', adminApprovalScope: 'session' } as any));
      const session = new HarnessSession(makeOpts({ tools: [bash], decide: async () => ({ action: 'ask', denyListed: true }), askUser }), async () => oneBash('sudo true') as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', r => remembered.push(r));
      collect(session);
      await session.send('first');
      await session.send('again');
      expect(askUser).toHaveBeenCalledTimes(1);
      expect((bash as any).calls).toHaveLength(2);
      expect(remembered).toEqual([]);
      session.seedHistory([]);
      await session.send('restored history');
      expect(askUser).toHaveBeenCalledTimes(2);
      const resumed = new HarnessSession(makeOpts({ tools: [bash], decide: async () => ALLOW, askUser }), async () => oneBash('sudo true') as any);
      collect(resumed);
      await resumed.send('resume');
      expect(askUser).toHaveBeenCalledTimes(3);
    });

    it.each(['command', 'full-auto'] as const)('persists the explicit %s admin scope at the chosen width', async (scope) => {
      const { remembered } = await run('sudo true', async () => ALLOW, { behavior: 'allow', adminApprovalScope: scope } as any);
      expect(remembered).toEqual([scope === 'command'
        ? { tool: 'Bash', pattern: 'sudo true', action: 'allow', match: 'exact' }
        : { tool: 'AdminFullAuto', action: 'allow', match: 'exact' }]);
    });

    it.each(['sudo true;rm -rf build', '/usr/bin/sudo true;rm -rf build', 'sudo /usr/bin/rm -rf build',
      `sudo node -e"require('fs').rmSync('build',{recursive:true,force:true})"`,
    ])('does not execute %s on broad admin consent alone', async command => {
      const { askUser, ran } = await run(command,
        async () => ({ action: 'allow', denyListed: false, passwordlessAdminAllowed: true }),
        { behavior: 'deny' });
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(ran).toBe(0);
    });

    it.each(['command', 'full-auto', 'session'] as const)('honors the %s choice on a subsequent destructive ask with no admin floor marker', async scope => {
      const broker = new PermissionBroker();
      const requests: any[] = [];
      broker.on('hook-event', e => {
        if (e.type !== 'PermissionRequest') return;
        requests.push(e);
        broker.respond(e.payload._requestId, { decision: { behavior: 'allow' }, adminApprovalScope: scope });
      });
      const bash = bashTool();
      let command = 'sudo rm -rf build';
      let existingAdminGrant = true;
      const session = new HarnessSession(makeOpts({ tools: [bash],
        decide: async () => ({ action: 'ask', denyListed: true, passwordlessAdminAllowed: existingAdminGrant }),
        askUser: req => broker.ask(req),
      }), async () => oneBash(command) as any);
      const remembered: unknown[] = [];
      session.on('remember-rule', r => remembered.push(r));
      collect(session);
      await session.send('approve the deletion');
      expect(requests).toHaveLength(1);
      expect(requests[0].payload.floorStop).toBeUndefined();
      expect((bash as any).calls).toHaveLength(1);
      if (scope === 'session') {
        expect(remembered).toEqual([]);
        existingAdminGrant = false;
        command = 'sudo true';
        await session.send('another admin command');
        expect(requests).toHaveLength(1);
        expect((bash as any).calls).toHaveLength(2);
      } else expect(remembered).toEqual([scope === 'command'
        ? { tool: 'Bash', pattern: 'sudo rm -rf build', action: 'allow', match: 'exact' }
        : { tool: 'AdminFullAuto', action: 'allow', match: 'exact' }]);
    });

    it('honors explicit admin consent but keeps secret and protected-removal floors', async () => {
      const decide = async () => ({ action: 'ask' as const, denyListed: true, passwordlessAdminAllowed: true });
      expect((await run('sudo true', decide)).askUser).not.toHaveBeenCalled();
      const secret = await run('sudo cat ~/.ssh/id_rsa', decide);
      expect(secret.askUser.mock.calls[0][0].floorStop).toBe('secret-path');
      const removal = await run('sudo rm -rf ~', decide);
      expect(removal.askUser.mock.calls[0][0].floorStop).toBe('removal');
      expect((await run('sudo true', async () => ({ action: 'deny', denyListed: false, passwordlessAdminAllowed: true }))).ran).toBe(0);
    });

    it('an admin ask carries the admin floor marker', async () => {
      const { askUser, ran } = await run('sudo apt update', async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'admin', external: false });
      expect(ran).toBe(1); // the person said yes, so it runs
    });

    it('a configured allow without explicit admin consent does not skip the card', async () => {
      // An unmarked allow can come from a mode or broad Bash rule. Exact saved
      // approvals carry passwordlessAdminAllowed from the host; this one does not.
      const { askUser, remembered, ran } = await run('sudo systemctl restart nginx', async () => ALLOW);
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'admin' });
      expect(remembered).toEqual([]);
      expect(ran).toBe(1);
    });

    it('Full auto still asks', async () => {
      // Full auto's own decide() answers 'allow' with denyListed:true for a
      // command on its list — the floor still turns it into an ask.
      const { askUser, ran } = await run('sudo apt update', async () => ({ action: 'allow', denyListed: true }));
      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0]).toMatchObject({ denyListed: true, floorStop: 'admin' });
      expect(ran).toBe(1);
    });

    it('a no from the person stops the admin command', async () => {
      const { ran } = await run('sudo apt update', async () => ALLOW, { behavior: 'deny' });
      expect(ran).toBe(0);
    });

    it('never turns a deny rule into an ask', async () => {
      const { askUser, ran } = await run('sudo apt update', async () => ({ action: 'deny', denyListed: false }));
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(0);
    });

    it('pkexec is denied without an ask', async () => {
      const { askUser, ran, events } = await run('pkexec apt update', async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(0);
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/pkexec can't be used here/);
      expect(res.data.toolResult).toMatch(/use sudo instead/i);
    });

    // Review T1-4: pkexec/run0 and doas/su fail for DIFFERENT reasons — the
    // message must state the true cause for each, never one invented sentence
    // shared by all four (docs/error-message-standards.md).
    it.each(['pkexec', 'run0'])('%s: the message names the real cause — a password window outside YouCoded', async (word) => {
      const { events } = await run(`${word} apt update`, async () => ALLOW);
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.toolResult).toMatch(/password window outside YouCoded/);
      expect(res.data.toolResult).not.toMatch(/terminal/);
    });

    it.each(['doas', 'su'])('%s: the message names the real cause — a terminal YouCoded can\'t show', async (word) => {
      const { askUser, ran, events } = await run(`${word} apt update`, async () => ALLOW);
      expect(askUser).not.toHaveBeenCalled();
      expect(ran).toBe(0);
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/asks for your password in a terminal/);
      expect(res.data.toolResult).toMatch(/use sudo instead/i);
      expect(res.data.toolResult).not.toMatch(/password window outside YouCoded/);
    });

    it('the admin floor beats the removal-target floor: `sudo rm -rf ~` shows the admin band', async () => {
      const { askUser } = await run('sudo rm -rf ~', async () => ALLOW);
      expect(askUser.mock.calls[0][0]).toMatchObject({ floorStop: 'admin' });
    });
  });

  // admin-password design §2.4/R20/§11 task 5: after the approval card above
  // returns allow for a visibly-sudo command, the session asks a SECOND
  // question — the password — BEFORE the fake tool's own execute() ever runs.
  describe('the up-front password ask (R20)', () => {
    const bashTool = () => fakeTool('Bash', {
      schema: z.object({ command: z.string() }),
      permissionSubject: (a: any) => a.command,
    });
    const oneBash = (command: string) => scriptedModel([
      stream(toolCallChunk('c1', 'Bash', { command }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);

    function fakeAdminPasswordService(result: 'submitted' | 'canceled' = 'submitted') {
      const calls: Array<{ sessionId: string; toolCallId: string; expectedArgvLines: string[][] }> = [];
      const askUpFront = vi.fn(async (req: any) => {
        calls.push(req);
        return result;
      });
      return { askUpFront, wipeUpfront: vi.fn(), calls };
    }

    const run = async (command: string, adminPasswordService: ReturnType<typeof fakeAdminPasswordService>) => {
      const bash = bashTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
      const session = new HarnessSession(
        makeOpts({ tools: [bash], decide: async () => ALLOW, askUser, adminPasswordService: adminPasswordService as any }),
        async () => oneBash(command) as any,
      );
      const events = collect(session);
      await session.send('go');
      return { askUser, ran: (bash as any).calls.length, events };
    };

    it('asks for the password AFTER the approval card, naming the sudo line, and BEFORE the command spawns', async () => {
      const svc = fakeAdminPasswordService('submitted');
      const { askUser, ran } = await run('sudo apt update', svc);
      expect(askUser).toHaveBeenCalledTimes(1);       // the approval card ran first
      expect(svc.askUpFront).toHaveBeenCalledTimes(1); // then the password ask
      expect(svc.calls[0]).toMatchObject({ toolCallId: 'c1', expectedArgvLines: [['apt', 'update']] });
      expect(ran).toBe(1); // submitted -> the command still spawns
    });

    it('Skip/cancel of the password ask means the command never runs at all', async () => {
      const svc = fakeAdminPasswordService('canceled');
      const { ran, events } = await run('sudo apt update', svc);
      expect(ran).toBe(0);
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/interrupted/i);
    });

    it('an admin allowance skips speculative password entry, leaving the real askpass flow to ask only if needed', async () => {
      const svc = fakeAdminPasswordService();
      const onExecute = vi.fn(async (_args: unknown, ctx: any) => {
        expect(ctx.adminPasswordService).toBe(svc);
        return { text: 'ran' };
      });
      const bash = fakeTool('Bash', { schema: z.object({ command: z.string() }), permissionSubject: (a: any) => a.command, onExecute });
      const askUser = vi.fn(async (): Promise<AskDecision> => ({ behavior: 'allow' }));
      const session = new HarnessSession(makeOpts({ tools: [bash], decide: async () => ({ action: 'ask', denyListed: true, passwordlessAdminAllowed: true }), askUser, adminPasswordService: svc }), async () => oneBash('sudo true') as any);
      collect(session);
      await session.send('go');
      expect(askUser).not.toHaveBeenCalled();
      expect(svc.askUpFront).not.toHaveBeenCalled();
      expect((bash as any).calls).toHaveLength(1);
      expect(onExecute).toHaveBeenCalledTimes(1);
    });

    it('a command that names no visible sudo line never calls askUpFront', async () => {
      const svc = fakeAdminPasswordService('submitted');
      const { ran } = await run('apt update', svc);
      expect(svc.askUpFront).not.toHaveBeenCalled();
      expect(ran).toBe(1);
    });

    // Where the password card is unavailable (macOS, Windows, failed self-test)
    // the service is `undefined`; passwordless sudo must still work after approval.
    it('passwordless sudo still runs after approval when adminPasswordService is unset entirely (F1)', async () => {
      const bash = bashTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
      const session = new HarnessSession(
        makeOpts({ tools: [bash], decide: async () => ALLOW, askUser }), // no adminPasswordService key at all
        async () => oneBash('sudo -n true') as any,
      );
      collect(session);
      await session.send('go');
      expect(askUser).toHaveBeenCalledTimes(1); // the approval band still shows
      expect((bash as any).calls.length).toBe(1); // and the command still runs
      // The row also promises the assistant is told password sudo won't work.
      resetAdminCapabilityForTests();
      settleAdminCapability('no-password-only');
      expect(BashTool.description).toContain('`sudo` only works here when the command needs no password (NOPASSWD)');
      expect(BashTool.description).not.toContain('the user types their admin password in a card');
      resetAdminCapabilityForTests(); // never leak into a later test in this file
    });

    it('a no from the person on the APPROVAL card means the password is never asked either', async () => {
      const svc = fakeAdminPasswordService('submitted');
      const bash = bashTool();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
      const session = new HarnessSession(
        makeOpts({ tools: [bash], decide: async () => ALLOW, askUser, adminPasswordService: svc as any }),
        async () => oneBash('sudo apt update') as any,
      );
      collect(session);
      await session.send('go');
      expect(svc.askUpFront).not.toHaveBeenCalled();
      expect((bash as any).calls.length).toBe(0);
    });
  });

  // The renderer sends only a width selector; the session derives the pattern.
  // A renderer naming its own pattern could grant itself anything.
  describe('"Always allow" derives the rule it stores', () => {
    const bashTool = () => fakeTool('Bash', {
      schema: z.object({ command: z.string() }),
      permissionSubject: (a: any) => a.command,
    });
    const oneBash = (command: string) => scriptedModel([
      stream(toolCallChunk('c1', 'Bash', { command }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);

    /** Drive one gated Bash call answered with "Always allow" at `grantScope`. */
    async function rulesFor(command: string, grantScope?: 'exact' | 'wide'): Promise<unknown[]> {
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true, grantScope }));
      const session = new HarnessSession(
        makeOpts({
          tools: [bashTool()],
          decide: async () => ({ action: 'ask', denyListed: false }) as PermissionDecision,
          askUser,
        }),
        async () => oneBash(command) as any,
      );
      const remembered: unknown[] = [];
      session.on('remember-rule', (r) => remembered.push(r));
      collect(session);
      await session.send('go');
      return remembered;
    }

    it('an exact grant stores the literal command with match:exact', async () => {
      expect(await rulesFor('rm *.log', 'exact'))
        .toEqual([{ tool: 'Bash', pattern: 'rm *.log', action: 'allow', match: 'exact' }]);
    });

    it('a wide grant stores the DERIVED rule, not the raw command', async () => {
      expect(await rulesFor('git push origin feat/x', 'wide'))
        .toEqual([{ tool: 'Bash', pattern: 'git push*origin feat/x', action: 'allow', match: 'glob' }]);
    });

    it('a renderer asking for "wide" on a command with no wide rung gets the narrow one', async () => {
      expect(await rulesFor('rm -rf build', 'wide'))
        .toEqual([{ tool: 'Bash', pattern: 'rm -rf build', action: 'allow', match: 'exact' }]);
    });

    it('a renderer asking for "wide" on a WITHHELD rung gets the narrow one', async () => {
      // 'Any git command' is withheld because it would cover pushes and resets.
      expect(await rulesFor('git --no-pager log', 'wide'))
        .toEqual([{ tool: 'Bash', pattern: 'git --no-pager log', action: 'allow', match: 'exact' }]);
    });

    it('nothing is remembered when the command offers no grant at all', async () => {
      // Bare `git push` sends whatever branch is checked out AT RUN TIME.
      expect(await rulesFor('git push', 'exact')).toEqual([]);
    });

    it('a missing selector is treated as the narrowest option', async () => {
      expect(await rulesFor('npm run build', undefined))
        .toEqual([{ tool: 'Bash', pattern: 'npm run build', action: 'allow', match: 'exact' }]);
    });
  });

  // A Task call with `task_id` (steer/resume/interrupt) has no subject. It must
  // never mint a tool-wide rule: that would pre-approve every future spawn.
  it('never remembers a tool-wide rule for a Task call with no subject (task_id management)', async () => {
    const task = fakeTool('Task', { permissionSubject: () => undefined, schema: z.object({ task_id: z.string() }) });
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow', always: true }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Task', { task_id: 'abc' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(
      makeOpts({ tools: [task], decide: async () => ({ action: 'ask', denyListed: false }) as PermissionDecision, askUser }),
      async () => model as any,
    );
    const remembered: unknown[] = [];
    session.on('remember-rule', (r) => remembered.push(r));
    collect(session);
    await session.send('go');
    expect(askUser).toHaveBeenCalledTimes(1);   // the one-time approval still happens
    expect(remembered).toEqual([]);              // …but nothing tool-wide is ever persisted
  });

  it('tool-layer guard: a secret path hard-denies BEFORE any permission consultation', async () => {
    // C:/x/.env is a dotenv file → isSensitivePath → checkPathGuard 'deny'.
    const write = fakeTool('Write', { permissionSubject: (a: any) => a.file_path });
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'C:/x/.env' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [write], decide, askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.isError).toBe(true);
    expect(res.data.toolResult).toMatch(/blocked/i);
    expect(decide).not.toHaveBeenCalled();               // guard precedes configuration
    expect(askUser).not.toHaveBeenCalled();
    expect((write as any).calls).toHaveLength(0);         // never executed
  });

  it('CRITICAL regression: a canceled ask back-fills tool-results so the NEXT send ships valid history', async () => {
    const write = fakeTool('Write');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),  // turn 1 step 1
      stream(...textChunks('b', 'ok'), finishChunk('stop')),                                    // turn 2 step 1
    ]);
    const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
    const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    // A synthesized canceled tool-result was emitted (transcript agrees with history).
    const synth = events.find((e) => e.type === 'tool-result' && e.data.toolResult === 'Canceled: the user interrupted this action.');
    expect(synth).toBeTruthy();
    expect(looseData(synth!).isError).toBe(true);
    expect(looseData(synth!).toolUseId).toBe('c1');

    // History-shape invariant: NO assistant tool-call without a following tool
    // message carrying a matching toolCallId (a dangling tool_call → provider 400).
    const history = (session as any).history as any[];
    const callIds = new Set<string>();
    const resultIds = new Set<string>();
    for (const m of history) {
      if (!Array.isArray(m.content)) continue;
      for (const part of m.content) {
        if (part?.type === 'tool-call') callIds.add(part.toolCallId);
        if (part?.type === 'tool-result') resultIds.add(part.toolCallId);
      }
    }
    expect(callIds.size).toBeGreaterThan(0);
    for (const id of callIds) expect(resultIds.has(id)).toBe(true);

    // And the follow-up turn must complete cleanly on that valid history.
    await session.send('again');
    expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(1);
  });

  it('absent askUser on an ask decision → decline RESULT (config error), not an interrupt', async () => {
    const write = fakeTool('Write');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ]);
    // decide → ask, but NO askUser handler wired.
    const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }) }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const res = events.find((e) => e.type === 'tool-result')!;
    expect(res.data.isError).toBe(true);
    expect(res.data.toolResult).toMatch(/No approval handler is wired/);
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(false);   // NOT masqueraded as a cancel
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);     // loop continues
    expect((write as any).calls).toHaveLength(0);
  });

  describe('interactive tools (AskUserQuestion)', () => {
    // A minimal interactive fake matching the AskUserQuestion contract the driver
    // reads: interactive:true, a questions schema, no permission subject. execute
    // RECORDS so we can prove it is never reached.
    function fakeInteractive(over: Partial<NativeTool> & { schema?: z.ZodType } = {}): NativeTool {
      const calls: any[] = [];
      const t: NativeTool = {
        name: 'AskUserQuestion',
        description: 'ask',
        inputSchema: over.schema ?? z.object({
          questions: z.array(z.object({
            question: z.string().min(1),
            header: z.string().min(1).max(12),
            options: z.array(z.object({ label: z.string().min(1), description: z.string().optional() })).min(2).max(4),
            multiSelect: z.boolean(),
          })).min(1).max(4),
        }),
        permissionSubject: () => undefined,
        interactive: true,
        async execute(args) { calls.push(args); return { text: 'execute reached' }; },
      };
      (t as any).calls = calls;
      return t;
    }
    const oneQuestion = () => ({
      questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Red' }] }],
    });

    it('routes to askUser, skips decide, returns formatted answers; call/result pair recorded; turn ends', async () => {
      const ask = fakeInteractive();
      const decide = vi.fn(async () => ALLOW);
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({
        behavior: 'allow', updatedInput: { questions: [], answers: { 'Which color?': 'Blue' } },
      }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), finishChunk('tool-calls')),
        stream(...textChunks('b', 'thanks'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [ask], decide, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');

      expect(askUser).toHaveBeenCalledTimes(1);
      expect(askUser.mock.calls[0][0].toolName).toBe('AskUserQuestion');
      expect(decide).not.toHaveBeenCalled();          // interactive skips decide
      expect((ask as any).calls).toHaveLength(0);      // execute() never reached
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBeFalsy();
      expect(res.data.toolResult).toContain('Blue');
      expect(res.data.toolResult).toContain('Which color?');
      // call/result pair present in history.
      const history = (session as any).history as any[];
      const callIds = new Set<string>(); const resultIds = new Set<string>();
      for (const m of history) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content) {
          if (part?.type === 'tool-call') callIds.add(part.toolCallId);
          if (part?.type === 'tool-result') resultIds.add(part.toolCallId);
        }
      }
      expect(callIds.has('c1')).toBe(true);
      expect(resultIds.has('c1')).toBe(true);
      expect(events.some((e) => e.type === 'turn-complete')).toBe(true);   // turn ended
    });

    it('deny (dismissal) → records the result, ends the turn as question_dismissed, takes NO further step', async () => {
      const ask = fakeInteractive();
      // `dismissed` is what PermissionBroker.respond stamps on a HUMAN "no" —
      // the flag that separates a person closing the card from a policy refusal.
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny', dismissed: true }));
      const seen: any[] = [];
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), finishChunk('tool-calls')),
        // If the loop wrongly continued it would consume this second step and
        // emit its text — which is exactly the guessing behavior this change removes.
        stream(...textChunks('b', 'GUESSED ANYWAY'), finishChunk('stop')),
      ], seen);
      const session = new HarnessSession(makeOpts({ tools: [ask], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');

      // The dismissal is a REAL tool result on the real call id — pairing holds.
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.toolUseId).toBe('c1');
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toBe('The user closed this question without answering and took over. Stop here and wait for their next message.');
      // The loop STOPPED: the model was consulted exactly once.
      expect(seen).toHaveLength(1);
      expect(events.some((e) => e.type === 'assistant-text' && e.data.text === 'GUESSED ANYWAY')).toBe(false);
      // ORDERLY end — turn-complete with the new reason, never a user-interrupt.
      const done = events.find((e) => e.type === 'turn-complete')!;
      expect(done.data.stopReason).toBe('question_dismissed');
      expect(events.some((e) => e.type === 'user-interrupt')).toBe(false);
    });

    it('multi-call step, dismissal on the FIRST call → sibling marked not-run, both paired, turn ends', async () => {
      // A step with two tool-calls where the first is the question. The sibling
      // must still get a tool-result or it dangles → provider 400 on the next
      // send. It must NOT get the interrupt copy: the user did not interrupt.
      const ask = fakeInteractive();
      const read = fakeTool('Read');
      const askUser = async (): Promise<AskDecision> => ({ behavior: 'deny', dismissed: true });
      const model = scriptedModel([
        stream(
          toolCallChunk('c1', 'AskUserQuestion', oneQuestion()),
          toolCallChunk('c2', 'Read', { file_path: 'x.ts' }),
          finishChunk('tool-calls'),
        ),
        stream(...textChunks('b', 'unreached'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [ask, read], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');

      const results = events.filter((e) => e.type === 'tool-result');
      expect(results.map((e) => e.data.toolUseId)).toEqual(['c1', 'c2']);
      expect(results[1].data.toolResult).toBe('Not run: the turn ended when the user closed the question.');
      expect(results[1].data.toolResult).not.toMatch(/interrupted/i);
      expect(results[1].data.isError).toBe(true);
      expect((read as any).calls).toHaveLength(0);   // sibling never executed

      // Pairing invariant: every tool-call in history has a matching tool-result.
      const history = (session as any).history as any[];
      const callIds = new Set<string>(); const resultIds = new Set<string>();
      for (const m of history) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content) {
          if (part?.type === 'tool-call') callIds.add(part.toolCallId);
          if (part?.type === 'tool-result') resultIds.add(part.toolCallId);
        }
      }
      expect([...callIds].sort()).toEqual(['c1', 'c2']);
      expect([...resultIds].sort()).toEqual(['c1', 'c2']);
      expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('question_dismissed');
    });

    it('POLICY deny (no `dismissed`) → corrective text and the loop CONTINUES', async () => {
      // For askUsers with no human (childAskPolicy, the harness evaluator), deny
      // means "carry on and finish"; ending the turn would lose the answer.
      const ask = fakeInteractive();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }));
      const seen: any[] = [];
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), finishChunk('tool-calls')),
        stream(...textChunks('b', 'fine, here is the answer'), finishChunk('stop')),
      ], seen);
      const session = new HarnessSession(makeOpts({ tools: [ask], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');

      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/without answering/i);
      // The loop CONTINUED: the model was consulted twice and produced its answer.
      expect(seen).toHaveLength(2);
      expect(events.some((e) => e.type === 'assistant-text' && e.data.text === 'fine, here is the answer')).toBe(true);
      // A normal completion — NOT the dismissal reason.
      expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).not.toBe('question_dismissed');
    });

    it('canceled (interrupt) → back-filled canceled result + user-interrupt, no turn-complete', async () => {
      const ask = fakeInteractive();
      const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'AskUserQuestion', oneQuestion()), finishChunk('tool-calls')),
        stream(...textChunks('b', 'unreached'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [ask], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      // Same unwind as a canceled permission ask: back-filled canceled tool-result + user-interrupt.
      const synth = events.find((e) => e.type === 'tool-result' && e.data.toolResult === 'Canceled: the user interrupted this action.');
      expect(synth).toBeTruthy();
      expect(looseData(synth!).toolUseId).toBe('c1');
      expect(looseData(synth!).isError).toBe(true);
      expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
      expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
    });

    it('multi-call step, interactive cancel on the FIRST call → BOTH calls back-filled canceled + user-interrupt', async () => {
      // Canceling the first call must back-fill both, or the second dangles (400).
      const ask = fakeInteractive();
      const read = fakeTool('Read');
      const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
      const model = scriptedModel([
        stream(
          toolCallChunk('c1', 'AskUserQuestion', oneQuestion()),
          toolCallChunk('c2', 'Read', { file_path: 'x.ts' }),
          finishChunk('tool-calls'),
        ),
        stream(...textChunks('b', 'unreached'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [ask, read], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      // BOTH calls get a back-filled canceled tool-result.
      const canceled = events.filter((e) => e.type === 'tool-result' && e.data.toolResult === 'Canceled: the user interrupted this action.');
      expect(canceled.map((e) => looseData(e).toolUseId).sort()).toEqual(['c1', 'c2']);
      expect(canceled.every((e) => looseData(e).isError === true)).toBe(true);
      expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
      expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
      expect((read as any).calls).toHaveLength(0);   // second call never executed
      // Pairing invariant: every tool-call in history has a matching tool-result.
      const history = (session as any).history as any[];
      const callIds = new Set<string>(); const resultIds = new Set<string>();
      for (const m of history) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content) {
          if (part?.type === 'tool-call') callIds.add(part.toolCallId);
          if (part?.type === 'tool-result') resultIds.add(part.toolCallId);
        }
      }
      for (const id of callIds) expect(resultIds.has(id)).toBe(true);
    });

    it('invalid questions shape → corrective validation result; askUser NOT called', async () => {
      const ask = fakeInteractive();
      const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
      const model = scriptedModel([
        stream(toolCallChunk('c1', 'AskUserQuestion', { questions: [] }), finishChunk('tool-calls')),  // zero questions
        stream(...textChunks('b', 'fixed'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({ tools: [ask], decide: async () => ALLOW, askUser }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      const res = events.find((e) => e.type === 'tool-result')!;
      expect(res.data.isError).toBe(true);
      expect(res.data.toolResult).toMatch(/Invalid arguments/);
      expect(askUser).not.toHaveBeenCalled();          // validation precedes the interactive ask
    });
  });

  it('no tools configured (tools absent) → v0 plain-text turn; no tool plumbing invoked', async () => {
    const decide = vi.fn(async () => ALLOW);
    const askUser = vi.fn(async (_r: AskRequest): Promise<AskDecision> => ({ behavior: 'allow' }));
    const model = scriptedModel([stream(...textChunks('a', 'Hi there'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ decide, askUser }), async () => model as any); // no `tools`
    const events = collect(session);
    await session.send('hi');
    expect(types(events)).toEqual(['user-message', 'assistant-text', 'assistant-thinking', 'turn-complete']);
    expect(events.some((e) => e.type === 'tool-use')).toBe(false);
    expect(decide).not.toHaveBeenCalled();
    expect(askUser).not.toHaveBeenCalled();
  });

  it('emits a toolPreparing heartbeat at tool-input-start, before the tool-call completes', async () => {
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(
        ...toolInputChunks('c1', 'Read', '{"file_path":', '"x.ts"}'),
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'Done.'), finishChunk('stop')),
    ]);
    const session = makeSession({ model, tools: [read], decide: async () => ALLOW });
    const events = collect(session);
    await drainTurn(session, 'go');

    const prep = events.filter((e) => looseData(e).toolPreparing);
    // The FIRST preparing event must precede the tool-use card entirely.
    expect(prep.length).toBeGreaterThan(0);
    expect(prep[0].type).toBe('assistant-thinking');
    expect(looseData(prep[0]).toolPreparing).toMatchObject({ toolCallId: 'c1', toolName: 'Read', chars: 0 });
    expect(events.indexOf(prep[0])).toBeLessThan(events.findIndex((e) => e.type === 'tool-use'));
  });

  it('preparing heartbeats carry no text and no partId, so SessionStore drops them', async () => {
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(
        ...toolInputChunks('c1', 'Read', '{"file_path":"x.ts"}'),
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'Done.'), finishChunk('stop')),
    ]);
    const session = makeSession({ model, tools: [read], decide: async () => ALLOW });
    const events = collect(session);
    await drainTurn(session, 'go');

    for (const e of events.filter((ev) => looseData(ev).toolPreparing)) {
      expect(looseData(e).text).toBeUndefined();
      expect(looseData(e).partId).toBeUndefined();
    }
  });

  it('throttles argument-progress emits to one per TOOL_PREPARING_EMIT_MS per call', async () => {
    // Assert "far fewer events than deltas", not wall-clock timing.
    const read = fakeTool('Read');
    const deltas = Array.from({ length: 40 }, (_, i) => `chunk${i}`);
    const model = scriptedModel([
      stream(
        ...toolInputChunks('c1', 'Read', ...deltas),
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'Done.'), finishChunk('stop')),
    ]);
    const session = makeSession({ model, tools: [read], decide: async () => ALLOW });
    const events = collect(session);
    await drainTurn(session, 'go');

    const prep = events.filter((e) => looseData(e).toolPreparing);
    expect(prep.length).toBeLessThan(10);
    expect(prep.length).toBeGreaterThan(0);
  });

  it('tool-input-end emits nothing on its own', async () => {
    // The completed tool-call part follows immediately and supersedes the card;
    // an event here would be pure noise on every single tool call.
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(
        { type: 'tool-input-start', id: 'c1', toolName: 'Read' },
        { type: 'tool-input-end', id: 'c1' },
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('b', 'Done.'), finishChunk('stop')),
    ]);
    const session = makeSession({ model, tools: [read], decide: async () => ALLOW });
    const events = collect(session);
    await drainTurn(session, 'go');

    expect(events.filter((e) => looseData(e).toolPreparing).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// tok/s measures generation time, not the turn's wall-clock (prefill, tools and
// permission waits are excluded).
// ---------------------------------------------------------------------------
describe('turn-complete tokensPerSecond', () => {
  const TOOL_MS = 600;
  it('excludes time spent OUTSIDE the stream (tool execution)', async () => {
    const slowTool = fakeTool('Read', {
      // Long tool, so a loaded machine's stream time stays well under it.
      onExecute: async () => { await new Promise((r) => setTimeout(r, TOOL_MS)); return { text: 'done' }; },
    });
    const model = scriptedModel([
      stream(...textChunks('a', 'x'.repeat(80)), toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), finishChunk('tool-calls', 10, 100)),
      stream(...textChunks('b', 'y'.repeat(80)), finishChunk('stop', 10, 100)),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [slowTool], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    const usage = events.find((e) => e.type === 'turn-complete')!.data.usage as any;
    // Had the tool's time been in the denominator, the rate could not exceed this.
    expect(usage.tokensPerSecond).toBeGreaterThan(0);
    const wallClockRate = 200 / (TOOL_MS / 1000);   // an upper bound on what wall-clock could yield
    expect(usage.tokensPerSecond).toBeGreaterThan(wallClockRate);
  });

  it('a turn with no output reports 0 rather than dividing by zero', async () => {
    const model = scriptedModel([stream(finishChunk('stop', 10, 0))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const usage = events.find((e) => e.type === 'turn-complete')!.data.usage as any;
    expect(Number.isFinite(usage.tokensPerSecond)).toBe(true);
    expect(usage.tokensPerSecond).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Image tool-results: image paths become content-type outputs, under a per-turn
// budget and unchanged-file dedupe. Every skip is named in the text both the
// model and transcript see.
// ---------------------------------------------------------------------------
describe('image tool-results', () => {
  // Real files on disk: deliverToolImages calls fs.statSync/readFileSync
  // directly (no injection seam like history-rebuild's fakeReader), so the
  // dedupe/vanish contracts need a real mtime and a real disappearance.
  function tmpImage(dir: string, name: string): string {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])); // bytes are arbitrary — readImageFromDisk never decodes
    return p;
  }

  // Tracked so every temp dir is swept, pass or fail.
  const tmpDirs: string[] = [];
  function mkTmpDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-img-'));
    tmpDirs.push(d);
    return d;
  }
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it('a delivered image lands as a content-type output AND its path on the event', async () => {
    const dir = mkTmpDir();
    const imgPath = tmpImage(dir, 'x.png');
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [imgPath] }) });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: imgPath }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    // findLast is ES2023; this file's tsconfig lib target doesn't guarantee it
    // (brief note) — manual reverse-scan via filter().pop() instead.
    const history = (session as any).history as any[];
    const toolMsg = history.filter((m) => m.role === 'tool').pop();
    const output = toolMsg.content[0].output;
    expect(output.type).toBe('content');
    expect(output.value[0]).toEqual({ type: 'text', text: expect.stringContaining('Read image') });
    // filename (Fix 3) is the file's own basename, not the tool's name — this
    // is what lets wire-adapter.ts label a multi-image result with each
    // image's real name instead of N identical "Read" placeholders.
    expect(output.value[1]).toEqual({ type: 'file', mediaType: 'image/png', filename: 'x.png', data: { type: 'data', data: expect.any(Buffer) } });

    const ev = events.find((e) => e.type === 'tool-result');
    expect(ev!.data.images).toEqual([imgPath]);
  });

  it('live gate: a tiny file whose header claims 2904×17528 is refused by the driver with the basename note', async () => {
    const dir = mkTmpDir();
    const imgPath = path.join(dir, 'contact.png');
    fs.writeFileSync(imgPath, pngHeader(2904, 17528));
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [imgPath] }) });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: imgPath }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW,
      profile: resolveProfile({ providerType: 'chatgpt', modelId: 'gpt-x', contextLength: null }) }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const toolMsg = ((session as any).history as any[]).filter((m) => m.role === 'tool').pop();
    expect(toolMsg.content[0].output).toEqual({ type: 'text', value: 'Read image\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 }) });
    expect(events.find((e) => e.type === 'tool-result')!.data.images).toBeUndefined();
  });

  it('an unchanged re-fetch is deduped with a named note, no second copy', async () => {
    const dir = mkTmpDir();
    const imgPath = tmpImage(dir, 'x.png');
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [imgPath] }) });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: imgPath }), finishChunk('tool-calls')), // turn 1 step 1
      stream(...textChunks('b', 'done'), finishChunk('stop')),                                                               // turn 1 step 2
      stream(...textChunks('c', 'reading again'), toolCallChunk('c2', 'Read', { file_path: imgPath }), finishChunk('tool-calls')), // turn 2 step 1
      stream(...textChunks('d', 'done again'), finishChunk('stop')),                                                         // turn 2 step 2
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    collect(session);
    await session.send('go');
    await session.send('go again');   // same unchanged file, requested again in a second turn

    const history = (session as any).history as any[];
    const toolMsgs = history.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    const secondToolMsg = toolMsgs[toolMsgs.length - 1];   // last tool message of turn 2
    expect(secondToolMsg.content[0].output.type).toBe('text');   // deduped → no second image, stays text-only
    expect(secondToolMsg.content[0].output.value).toContain('already visible earlier');
  });

  it('a prepared picture’s "already visible" note names the original file, never the hashed cache path', async () => {
    const dir = mkTmpDir();
    const cached = tmpImage(dir, 'a1b2c3d4e5f6a7b8-contact.png');   // a derivative's name in the image cache
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [cached], imageLabels: ['contact.png'] }) });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: '/x/contact.png' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
      stream(...textChunks('c', 'again'), toolCallChunk('c2', 'Read', { file_path: '/x/contact.png' }), finishChunk('tool-calls')),
      stream(...textChunks('d', 'done again'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    collect(session);
    await session.send('go');
    await session.send('go again');
    const value = ((session as any).history as any[]).filter((m) => m.role === 'tool').pop().content[0].output.value;
    expect(value).toBe('Read image\n[image not re-attached: contact.png is unchanged and already visible earlier in this conversation]');
    expect(value).not.toContain(cached);
  });

  it('the per-turn image count budget skips with a named note', async () => {
    const dir = mkTmpDir();
    // MAX_IMAGES_PER_TURN distinct, never-before-seen images fill the budget
    // exactly; one more in the SAME turn must be skipped with a budget note.
    const paths = Array.from({ length: MAX_IMAGES_PER_TURN + 1 }, (_, i) => tmpImage(dir, `img${i}.png`));
    const read = fakeTool('Read', { onExecute: (args: any) => ({ text: `Read ${args.file_path}`, images: [args.file_path] }) });
    const toolCalls = paths.map((p, i) => toolCallChunk(`c${i}`, 'Read', { file_path: p }));
    const model = scriptedModel([
      stream(...toolCalls, finishChunk('tool-calls')),   // one step, N+1 parallel calls — same turn, shared budget
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    collect(session);
    await session.send('go');

    const history = (session as any).history as any[];
    const toolMsg = history.filter((m) => m.role === 'tool').pop();
    const lastOutput = toolMsg.content[toolMsg.content.length - 1].output;   // the (N+1)th call's result — the one over budget
    expect(lastOutput.type).toBe('text');   // budget skip → no image attached, stays text-only
    expect(lastOutput.value).toContain('images-per-turn budget');
    // Also check in-budget calls delivered, or skipping every image would pass.
    const firstOutputs = toolMsg.content.slice(0, MAX_IMAGES_PER_TURN).map((c: any) => c.output);
    expect(firstOutputs.every((o: any) => o.type === 'content')).toBe(true);
  });

  it('a file that vanished between promise and delivery gets a named note, not silence', async () => {
    const dir = mkTmpDir();
    const goneP = path.join(dir, 'gone.png');
    fs.writeFileSync(goneP, Buffer.from([1, 2, 3]));
    // The file vanishes after the tool promised it, before delivery.
    const read = fakeTool('Read', {
      onExecute: () => { fs.unlinkSync(goneP); return { text: 'Read image', images: [goneP] }; },
    });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: goneP }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    collect(session);
    await session.send('go');

    const history = (session as any).history as any[];
    const toolMsg = history.filter((m) => m.role === 'tool').pop();
    const output = toolMsg.content[0].output;
    expect(output.type).toBe('text');   // no image attached
    expect(output.value).toContain('no longer readable');
  });

  // Each null cause (format, size, read error) gets its own note, never a guess
  // (docs/error-message-standards.md).
  describe('readImageFromDisk-null skip reasons are named, not guessed (Fix 4)', () => {
    it('an undeliverable format (e.g. .bmp) is named as unsupported', () => {
      const dir = mkTmpDir();
      // deliverableImageMediaType keys off the extension only — a real .bmp
      // file (not in IMAGE_MEDIA_TYPES) exercises this branch with no mocking.
      const imgPath = path.join(dir, 'x.bmp');
      fs.writeFileSync(imgPath, Buffer.from([1, 2, 3]));
      const session = new HarnessSession(makeOpts({ decide: async () => ALLOW }), async () => ({}) as any);
      const result = deliverToolImages((session as any).shownImages, { text: 'Read image', images: [imgPath] }, { count: 0, bytes: 0 }, 'c1', session.imageLimits);
      expect(result.images).toHaveLength(0);
      expect(result.text).toContain('not a deliverable image format');
    });

    it('a file over MAX_ATTACHMENT_BYTES is named with the size limit', () => {
      const dir = mkTmpDir();
      const imgPath = path.join(dir, 'big.png');
      // Sparse file: stat() reports the size without writing the data.
      fs.closeSync(fs.openSync(imgPath, 'w'));
      fs.truncateSync(imgPath, MAX_ATTACHMENT_BYTES + 1);
      const session = new HarnessSession(makeOpts({ decide: async () => ALLOW }), async () => ({}) as any);
      const result = deliverToolImages((session as any).shownImages, { text: 'Read image', images: [imgPath] }, { count: 0, bytes: 0 }, 'c1', session.imageLimits);
      expect(result.images).toHaveLength(0);
      expect(result.text).toContain('MB per-image size limit');
    });

    it('a read that throws behind a successful stat is named as unreadable, not guessed as vanished', () => {
      const dir = mkTmpDir();
      // A directory named like an image passes the stat checks but fails to read.
      const dirLikeImage = path.join(dir, 'x.png');
      fs.mkdirSync(dirLikeImage);
      const session = new HarnessSession(makeOpts({ decide: async () => ALLOW }), async () => ({}) as any);
      const result = deliverToolImages((session as any).shownImages, { text: 'Read image', images: [dirLikeImage] }, { count: 0, bytes: 0 }, 'c1', session.imageLimits);
      expect(result.images).toHaveLength(0);
      expect(result.text).toContain('could not be read');
    });
  });

  // The byte budget is a separate branch; the budget is pre-loaded so no large
  // fixtures are needed.
  it('the per-turn image byte budget skips with a named note, independent of the count budget', () => {
    const dir = mkTmpDir();
    const imgPath = tmpImage(dir, 'x.png');
    const fileSize = fs.statSync(imgPath).size;
    const session = new HarnessSession(makeOpts({ decide: async () => ALLOW }), async () => ({}) as any);
    const budget = { count: 0, bytes: MAX_IMAGE_BYTES_PER_TURN - fileSize + 1 };   // one byte short of room for this file
    const result = deliverToolImages((session as any).shownImages, { text: 'Read image', images: [imgPath] }, budget, 'c1', session.imageLimits);
    expect(result.images).toHaveLength(0);
    expect(result.text).toContain('MB-per-turn image budget');
  });

  // Pins the accumulation itself; the guard test above pre-loads budget.bytes.
  it('a delivered image adds its real byte length to the shared budget', () => {
    const dir = mkTmpDir();
    const imgPath = tmpImage(dir, 'x.png');
    const fileSize = fs.statSync(imgPath).size;
    const session = new HarnessSession(makeOpts({ decide: async () => ALLOW }), async () => ({}) as any);
    const budget = { count: 0, bytes: 0 };
    const result = deliverToolImages((session as any).shownImages, { text: 'Read image', images: [imgPath] }, budget, 'c1', session.imageLimits);
    expect(result.images).toHaveLength(1);
    expect(budget.bytes).toBe(fileSize);
    expect(budget.count).toBe(1);
  });
});

// The shown-image cache must reset when history is discarded (/clear,
// compaction), or it claims a gone image is still visible.
describe('shown-image cache resets on history-discarding events', () => {
  function tmpImage(dir: string, name: string): string {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    return p;
  }
  const tmpDirs: string[] = [];
  function mkTmpDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-img-clear-'));
    tmpDirs.push(d);
    return d;
  }
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it('Fix 1: /clear resets the dedupe cache — a re-Read of the same unchanged file after /clear delivers again, not "already visible"', async () => {
    const dir = mkTmpDir();
    const imgPath = tmpImage(dir, 'x.png');
    const read = fakeTool('Read', { onExecute: () => ({ text: 'Read image', images: [imgPath] }) });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: imgPath }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
      stream(...textChunks('c', 'reading again'), toolCallChunk('c2', 'Read', { file_path: imgPath }), finishChunk('tool-calls')),
      stream(...textChunks('d', 'done again'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    await session.send('go');
    expect((session as any).shownImages.has(imgPath)).toBe(true);   // sanity: the first delivery actually populated the cache

    const cleared = session.clearHistory();
    expect(cleared).toEqual({ ok: true });

    await session.send('go again');   // same unchanged file, requested again after /clear

    const history = (session as any).history as any[];
    const toolMsg = history.filter((m) => m.role === 'tool').pop();
    const output = toolMsg.content[0].output;
    // The image really is gone from history after /clear (rebuildHistory
    // treats context-clear as a hard barrier), so a re-Read must deliver a
    // REAL image again — the dedupe note would be a FALSE "already visible".
    expect(output.type).toBe('content');
    expect(output.value[1]).toEqual({ type: 'file', mediaType: 'image/png', filename: 'x.png', data: { type: 'data', data: expect.any(Buffer) } });
  });

  it('Fix 2: automatic compaction (maybeCompact) resets the dedupe cache along with the summarized span', async () => {
    const events: any[] = [];
    const session = makeSession({
      // WHY: a complete summary and its output allowance cannot fit the old
      // 6k history into a 4k window; use a feasible over-trigger window.
      contextLength: 32_768, seedBulkHistoryTokens: 25_000, onEvent: (e) => events.push(e),
      model: scriptModel([{ text: FAKE_SUMMARY }, { text: 'here is the answer' }]),
    });
    // Seed the cache directly: only the reset on compaction is under test.
    (session as any).shownImages.set('/fake/already-shown.png', 111);
    await drainTurn(session, 'continue');
    expect(events.filter((e) => e.type === 'compact-summary')).toHaveLength(1);   // sanity: summarize actually fired
    expect((session as any).shownImages.size).toBe(0);
  });

  it('Fix 2: manual compaction (compactNow) resets the dedupe cache along with the discarded span', async () => {
    const session = makeSession({ contextLength: 4096, model: scriptModel([{ text: TINY_FAKE_SUMMARY }]) });
    // At least 2 user-delimited turns so summarizeCutIndex() finds a
    // condensable span (compactNow has no MIN_SUMMARIZE_SPAN thrash guard, so
    // small content is enough — unlike the maybeCompact test above).
    session.seedHistory([
      { role: 'assistant', content: 'a1' + ' padding'.repeat(60) } as any,
      { role: 'user', content: 'u1' + ' padding'.repeat(60) } as any,
      { role: 'assistant', content: 'a2' + ' padding'.repeat(60) } as any,
      { role: 'user', content: 'u2' + ' padding'.repeat(60) } as any,
    ]);
    (session as any).shownImages.set('/fake/already-shown.png', 111);
    const result = await session.compactNow();
    expect(result).toEqual({ ok: true });
    expect((session as any).shownImages.size).toBe(0);
  });
});

// Task 3: postSteer — mid-run course corrections drained at turn-loop
// iteration boundaries, never mid-step (a tool call is never cut).
describe('HarnessSession — postSteer', () => {
  it('postSteer lands as a user-role message before the NEXT model step, never mid-step', async () => {
    const seen: any[] = [];
    let session!: HarnessSession;
    // Posted mid-step-1: accepted, but step 1's request has already been sent.
    const read = fakeTool('Read', {
      onExecute: async () => {
        expect(session.postSteer('focus on X')).toBe(true);
        return { text: 'Read ran' };
      },
    });
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ], seen);
    session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    // Step 1's request predates the steer — it can't be in there.
    expect(JSON.stringify(seen[0])).not.toContain('<steer>');
    // Step 2's request has it, positioned AFTER step 1's tool result — proof
    // it landed at the iteration boundary, not mid-step.
    const p2 = JSON.stringify(seen[1]);
    expect(p2).toContain('<steer>');
    expect(p2).toContain('focus on X');
    expect(p2.indexOf('Read ran')).toBeLessThan(p2.indexOf('<steer>'));
    // History-only, like injectPathTriggers: no new transcript event type, and
    // nothing on the existing events references it — the frozen emit surface
    // is untouched.
    expect(JSON.stringify(events)).not.toContain('<steer>');
  });

  it('postSteer with no turn in flight returns false and injects nothing', () => {
    const session = new HarnessSession(
      makeOpts({ decide: async () => ALLOW }),
      async () => { throw new Error('model factory should not be called — no turn is ever started'); },
    );
    expect(session.postSteer('late note')).toBe(false);
    expect((session as any).history).toHaveLength(0);
    expect(session.drainUnappliedSteers()).toEqual([]);
  });

  it('a steer posted during the FINAL step never lands — drainUnappliedSteers returns it after the turn', async () => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    let session!: HarnessSession;
    let call = 0;
    // The steer posts from inside the LAST step's doStream, after its drain check.
    const model = new MockLanguageModelV4({
      doStream: async (req: any) => {
        seen.push(req.prompt);
        call++;
        if (call === 2) {
          expect(session.postSteer('the steer')).toBe(true);
        }
        const chunks = call === 1
          ? stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls'))
          : stream(...textChunks('t2', 'done'), finishChunk('stop'));
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    await session.send('go');

    expect(session.drainUnappliedSteers()).toEqual(['the steer']);
    // Never reached any model request, nor persisted history.
    expect(seen.some((p) => JSON.stringify(p).includes('<steer>'))).toBe(false);
    expect(JSON.stringify((session as any).history)).not.toContain('<steer>');
    // Draining empties the queue.
    expect(session.drainUnappliedSteers()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ModelSearch attaches under the same gate as Task, never alone.
// ---------------------------------------------------------------------------
describe('ModelSearch attachment mirrors Task\'s gate', () => {
  const toolNames = (s: HarnessSession) => Object.keys((s as any).buildAiTools());

  it('canDelegate: true attaches BOTH Task and ModelSearch', () => {
    const s = new HarnessSession(
      makeOpts({ profile: { ...CLOUD_DEFAULT, canDelegate: true } }),
      async () => ({} as any),
    );
    expect(toolNames(s)).toContain('Task');
    expect(toolNames(s)).toContain('ModelSearch');
  });

  it('canDelegate: false withholds BOTH', () => {
    const s = new HarnessSession(
      makeOpts({ profile: { ...CLOUD_DEFAULT, canDelegate: false } }),
      async () => ({} as any),
    );
    expect(toolNames(s)).not.toContain('Task');
    expect(toolNames(s)).not.toContain('ModelSearch');
  });

  it('canDelegate: true but isSpecialistChild: true STILL withholds both (depth-1 guard)', () => {
    const s = new HarnessSession(
      makeOpts({ profile: { ...CLOUD_DEFAULT, canDelegate: true }, isSpecialistChild: true }),
      async () => ({} as any),
    );
    expect(toolNames(s)).not.toContain('Task');
    expect(toolNames(s)).not.toContain('ModelSearch');
  });

  it('a model swap records one model-switch line; re-applying the same model records none', () => {
    const s = new HarnessSession(makeOpts({}), async () => ({} as any));
    const events = collect(s);
    const current = s.binding;
    s.setBinding({ ...current }, 8_192);                                  // a pricing or window refresh
    expect(events.filter((e) => e.type === 'model-switch')).toEqual([]);
    s.setBinding({ providerId: 'openrouter', modelId: 'deepseek/deepseek-v4-flash' });
    expect(events.filter((e) => e.type === 'model-switch').map((e) => e.data)).toEqual([{ model: 'deepseek/deepseek-v4-flash' }]);
  });

  it('a model swap re-gates ModelSearch exactly like Task', () => {
    const s = new HarnessSession(
      makeOpts({ profile: { ...CLOUD_DEFAULT, canDelegate: true } }),
      async () => ({} as any),
    );
    expect(toolNames(s)).toContain('ModelSearch');
    s.setBinding({ providerId: 'local', modelId: 'tiny' }, 8_192, { ...CLOUD_DEFAULT, canDelegate: false });
    expect(toolNames(s)).not.toContain('ModelSearch');
    s.setBinding({ providerId: 'openrouter', modelId: 'big' }, 200_000, { ...CLOUD_DEFAULT, canDelegate: true });
    expect(toolNames(s)).toContain('ModelSearch');
  });
});

// Empty-step recovery: an empty step with an orderly finish gets ONE silent
// re-run; a second ends the turn as 'empty_response'. History never gains an
// empty assistant message, and every attempt is billed.
describe('HarnessSession — empty final step recovery', () => {
  it('case 1: empty final step after a tool result → ONE silent re-run → real content → end_turn', async () => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(finishChunk('stop')),                                  // the degenerate empty step
      stream(...textChunks('b', 'recovered'), finishChunk('stop')), // the silent re-run's real answer
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(3);   // exactly ONE extra model call
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.stopReason).toBe('end_turn');
    expect(events.filter((e) => e.type === 'assistant-text').map((e) => e.data.text)).toEqual(['reading', 'recovered']);
    // History is exactly user / assistant(text+call) / tool / assistant(text) —
    // the empty step contributed NOTHING (that is what makes the re-run safe).
    const history = (session as any).history as any[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(JSON.stringify(history.at(-1))).toContain('recovered');
  });

  it('accepts ready busy input after a second empty response within the same turn', async () => {
    const queue: Array<{ id: string; text: string; attachments: string[] }> = [];
    const prompts: any[] = [];
    const scripts = [stream(finishChunk('stop')), stream(finishChunk('stop')),
      stream(finishChunk('stop')), stream(...textChunks('reply', 'answer to correction'), finishChunk('stop'))];
    let requests = 0;
    const model = new MockLanguageModelV4({ doStream: async (request: any) => {
      prompts.push(request.prompt);
      const index = requests++;
      if (index === 1) queue.push({ id: 'correction', text: 'please correct that', attachments: [] });
      return { stream: simulateReadableStream({ chunks: scripts[index] ?? scripts.at(-1)! }) };
    } });
    const session = new HarnessSession(makeOpts({ takeReadyBusyMessage: () => queue.shift() }), async () => model as any);
    const events = collect(session);
    await session.send('original');
    expect(prompts).toHaveLength(4); // two empty attempts before AND one permitted retry after the new input
    expect(JSON.stringify(prompts[2])).toContain('please correct that');
    expect(queue).toHaveLength(0);
    expect(events.filter(e => e.type === 'user-message').map(e => e.data.text)).toEqual(['original', 'please correct that']);
    expect(events.filter(e => e.type === 'turn-complete').map(e => e.data.stopReason)).toEqual(['end_turn']);
    expect(session.acceptedHistory().eventUuids).toContain(events.find(e => e.type === 'user-message' && e.data.text === 'please correct that')!.uuid);
  });

  it('case 2: empty twice consecutively → empty_response; usage sums BOTH attempts; no empty history', async () => {
    const seen: any[] = [];
    const model = scriptedModel([
      stream(finishChunk('stop', 10, 2)),
      stream(finishChunk('stop', 11, 3)),
    ], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);   // bounded: two attempts, never a third
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.stopReason).toBe('empty_response');
    expect(done.data.usage).toMatchObject({ inputTokens: 21, outputTokens: 5 }); // both attempts billed
    // Neither empty step pushed an assistant message.
    expect(((session as any).history as any[]).map((m) => m.role)).toEqual(['user']);
  });

  it('case 3: counter resets on a non-empty step — a later empty step gets its own retry', async () => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = scriptedModel([
      stream(finishChunk('stop')),                                  // empty #1 → retry
      stream(...textChunks('a', 'ok'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')), // real step → counter resets
      stream(finishChunk('stop')),                                  // empty #2 → retry AGAIN (consecutive semantics)
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(4);   // both empties retried — the counter reset in between
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
    expect((read as any).calls).toHaveLength(1);
  });

  it('case 4: first-step empty (no tools all turn) → same ladder', async () => {
    const seen: any[] = [];
    const model = scriptedModel([
      stream(finishChunk('stop')),
      stream(...textChunks('a', 'hello'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.stopReason).toBe('end_turn');
    expect(events.filter((e) => e.type === 'assistant-text').map((e) => e.data.text)).toEqual(['hello']);
  });

  it('case 5: reasoning-only step is classified empty and retried; history untouched', async () => {
    // StepResult has NO reasoning field (spec §3) — a step that thinks and then
    // stops is loop-indistinguishable from total silence, and BY DESIGN gets the
    // same retry: nothing was pushed to history, so the re-run is history-safe.
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...reasoningChunks('r1', 'pondering'), finishChunk('stop')),
      stream(...textChunks('a', 'answer'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);   // retried despite having streamed thinking
    // The thinking WAS emitted to the transcript (stays on screen — accepted cost).
    expect(events.some((e) => e.type === 'assistant-thinking' && e.data.text === 'pondering')).toBe(true);
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.stopReason).toBe('end_turn');
    // The reasoning-only attempt pushed nothing; the second user message is the reminder.
    const history = (session as any).history as any[];
    expect(history.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
    expect(JSON.stringify(history[1])).toContain('You thought about this but did not write a reply');
    expect(JSON.stringify(seen[1])).toContain('You thought about this');
    expect(JSON.stringify(history[2])).toContain('answer');
  });

  it('an empty step that Gemini ended with MALFORMED_FUNCTION_CALL (SDK finishReason error) is retried once, like a dropped call', async () => {
    const seen: any[] = [];
    const model = scriptedModel([stream(finishChunk('error')), stream(...textChunks('a', 'fixed'), finishChunk('stop'))], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(seen).toHaveLength(2);
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
  });

  it('case 6: empty step with finishReason length → ONE no-thinking retry (not the plain empty retry), then ends thinking_exhausted', async () => {
    // 'length' with nothing written is a thinking-only cut-off: one retry with thinking off.
    const seen: any[] = [];
    const model = scriptedModel([stream(finishChunk('length'))], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('thinking_exhausted');
  });

  it('case 7: interrupt during the retry attempt → user-interrupt wins, no turn-complete', async () => {
    // Same direct-mock pattern as the postSteer tests above (including the
    // `let session!:` definite-assignment declaration): a per-call side effect
    // fires the interrupt while the RETRY attempt (call 2) is running.
    let session!: HarnessSession;
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        call++;
        if (call === 2) session.interrupt();
        return { stream: simulateReadableStream({ chunks: stream(finishChunk('stop')) }) };
      },
    });
    session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(call).toBe(2);           // the retry attempt DID start…
    expect(types(events)).toContain('user-interrupt');          // …but the interrupt won
    expect(types(events)).not.toContain('turn-complete');       // never 'empty_response'
  });

  // A specialist child gets the same bounded retry; an unbounded loop would hit
  // the test timeout.
  it('case 8a: specialist child — empty then content settles send() with end_turn', async () => {
    const seen: any[] = [];
    const model = scriptedModel([
      stream(finishChunk('stop')),
      stream(...textChunks('a', 'report'), finishChunk('stop')),
    ], seen);
    const child = new HarnessSession(makeOpts({ isSpecialistChild: true }), async () => model as any);
    const events = collect(child);
    await child.send('go');

    expect(seen).toHaveLength(2);
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
    expect(events.filter((e) => e.type === 'assistant-text').map((e) => e.data.text)).toEqual(['report']);
  });

  it('case 8b: specialist child — empty twice settles send() with empty_response', async () => {
    // scriptedModel REPLAYS its last script when calls outrun it, so this one
    // empty script feeds every attempt — the assertion that only TWO calls
    // happened is what pins the bound (an unbounded retry would spin here).
    const seen: any[] = [];
    const model = scriptedModel([stream(finishChunk('stop'))], seen);
    const child = new HarnessSession(makeOpts({ isSpecialistChild: true }), async () => model as any);
    const events = collect(child);
    await child.send('go');

    expect(seen).toHaveLength(2);
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('empty_response');
  });

  it('whitespace-only step: classified empty AND kept out of history', async () => {
    // Push and retry gate must share one emptiness test, or a whitespace step is
    // both kept and retried, and a trailing whitespace message is a 400.
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...textChunks('a', '\n  \n'), finishChunk('stop')),   // whitespace-only step
      stream(...textChunks('b', 'recovered'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);   // retried like a fully-silent step
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
    // History: user + ONLY the real answer — the whitespace step pushed nothing.
    const history = (session as any).history as any[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(history[1])).toContain('recovered');
  });

  it("finishReason 'tool-calls' with ZERO parsed calls: orderly → retried, preparing card withdrawn", async () => {
    // Every announced call dropped: finishReason 'tool-calls' with no calls, common
    // on small local models. It counts as empty, and the "Preparing…" card must
    // be withdrawn before the in-turn re-run.
    const seen: any[] = [];
    const model = scriptedModel([
      stream(...toolInputChunks('c1', 'Read', '{"file_pa'), finishChunk('tool-calls')),
      stream(...textChunks('a', 'recovered'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);   // one retry, then the real answer
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
    // The dead attempt's preparing card was explicitly withdrawn.
    const cleared = events.filter((e) => e.type === 'assistant-thinking' && e.data.toolPreparing?.cleared);
    expect(cleared.map((e) => looseData(e).toolPreparing!.toolCallId)).toEqual(['c1']);
  });

  it('ROADMAP L241: an orphan preparing card is withdrawn on a step that ALSO ran a real tool', async () => {
    // One call completes, one is announced then dropped: its card must be withdrawn
    // without waiting for turn end.
    const read = fakeTool('Read', { schema: z.object({ file_path: z.string() }).strict(), onExecute: () => ({ text: 'contents' }) });
    const model = scriptedModel([
      stream(
        ...toolInputChunks('c2', 'Write', '{"file_pa'),          // announced, never completed
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),      // the real one
        finishChunk('tool-calls'),
      ),
      stream(...textChunks('a', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    const cleared = events.filter((e) => e.type === 'assistant-thinking' && e.data.toolPreparing?.cleared);
    expect(cleared.map((e) => looseData(e).toolPreparing!.toolCallId)).toEqual(['c2']);

    // …and the withdrawal lands BEFORE the real card goes up, so the two never
    // share the screen.
    const clearedAt = events.findIndex((e) => e.type === 'assistant-thinking' && e.data.toolPreparing?.cleared);
    const useAt = events.findIndex((e) => e.type === 'tool-use');
    expect(clearedAt).toBeGreaterThanOrEqual(0);
    expect(clearedAt).toBeLessThan(useAt);

    // The real call still ran — the withdrawal must not touch a completed call,
    // whose card transitions in place under the same id.
    expect(events.filter((e) => e.type === 'tool-result')).toHaveLength(1);
  });

  it('G-1: BashOutput is exempt from the doom-loop window — nine identical polls raise no ask, the 9th hits the per-turn cap', async () => {
    const poll = fakeTool('BashOutput', { schema: z.object({ shell_id: z.string().optional() }).strict(), onExecute: () => ({ text: 'sh-1 · running · 1s\nline' }) });
    const calls = Array.from({ length: 9 }, (_, i) => stream(toolCallChunk(`c${i}`, 'BashOutput', { shell_id: 'sh-1' }), finishChunk('tool-calls')));
    const model = scriptedModel([...calls, stream(...textChunks('b', 'done'), finishChunk('stop'))]);
    const askUser = vi.fn(async (_r: AskRequest) => ({ behavior: 'allow' as const }));
    const session = new HarnessSession(makeOpts({ tools: [poll], decide: async () => ALLOW, askUser }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(askUser.mock.calls.some((c) => (c[0] as any).toolName === 'doom_loop')).toBe(false);
    const results = events.filter((e) => e.type === 'tool-result');
    expect(results).toHaveLength(9);
    expect((poll as any).calls).toHaveLength(8);
    expect(results[8].data!.isError).toBe(true);
    expect(results[8].data!.toolResult).toBe('You have read background output 8 times this turn. Do NOT use this tool again without instruction from the user. Do NOT attempt to continuously poll for outputs — the finished notice arrives automatically.');
  });

  it('G-1: the BashOutput cap resets on the next turn', async () => {
    const poll = fakeTool('BashOutput', { schema: z.object({ shell_id: z.string().optional() }).strict(), onExecute: () => ({ text: 'x' }) });
    const nine = Array.from({ length: 9 }, (_, i) => stream(toolCallChunk(`c${i}`, 'BashOutput', {}), finishChunk('tool-calls')));
    const model = scriptedModel([
      ...nine, stream(...textChunks('a', 'done'), finishChunk('stop')),
      stream(toolCallChunk('d1', 'BashOutput', {}), finishChunk('tool-calls')), stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [poll], decide: async () => ALLOW, askUser: async () => ({ behavior: 'allow' as const }) }), async () => model as any);
    const events = collect(session);
    await session.send('one');
    await session.send('two');
    const results = events.filter((e) => e.type === 'tool-result');
    expect(results[9].data!.isError).toBe(false);
  });

  it('G-1: opts.shells reaches the tool as ctx.shells (absent when not wired)', async () => {
    let seen: unknown = 'unset';
    const probe = fakeTool('Read', { onExecute: (_a, c) => { seen = c.shells; return { text: 'ok' }; } });
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const shells = { marker: 'registry' } as any;
    const session = new HarnessSession(makeOpts({ tools: [probe], decide: async () => ALLOW, shells }), async () => model as any);
    collect(session);
    await session.send('go');
    expect(seen).toBe(shells);
  });

  it("empty 'tool-calls' twice → empty_response (the honest end, not the raw passthrough)", async () => {
    const seen: any[] = [];
    const model = scriptedModel([stream(finishChunk('tool-calls'))], seen);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(seen).toHaveLength(2);   // one retry, then the honest end
    expect(events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('empty_response');
  });
});

// The session id must reach the model factory as `cacheKey` on every path: it is
// the ChatGPT prompt_cache_key, and losing it silently re-bills the whole
// conversation each step.
describe('HarnessSession — the model factory always gets the session id as cacheKey', () => {
  function recordingFactory(sink: Array<{ cacheKey?: string }>, model: any) {
    return async (_binding: any, o?: { cacheKey?: string }) => { sink.push({ ...o }); return model as any; };
  }

  it('the turn path passes cacheKey === sessionId', async () => {
    const seen: Array<{ cacheKey?: string }> = [];
    const model = scriptModel([{ text: 'done' }]);
    const session = new HarnessSession(
      makeOpts({ sessionId: 'sess-abc', tools: [], decide: async () => ALLOW }),
      recordingFactory(seen, model),
    );
    await session.send('go');
    expect(seen).toHaveLength(1);
    expect(seen[0].cacheKey).toBe('sess-abc');
  });

  it('the compaction path passes cacheKey === sessionId too', async () => {
    const seen: Array<{ cacheKey?: string }> = [];
    const model = scriptModel([{ text: TINY_FAKE_SUMMARY }]);
    const session = new HarnessSession(
      makeOpts({ sessionId: 'sess-xyz', contextLength: 4096, tools: [], decide: async () => ALLOW }),
      recordingFactory(seen, model),
    );
    // Two user-delimited turns so compactNow finds a span it can condense.
    session.seedHistory([
      { role: 'assistant', content: 'a1' + ' padding'.repeat(60) } as any,
      { role: 'user', content: 'u1' + ' padding'.repeat(60) } as any,
      { role: 'assistant', content: 'a2' + ' padding'.repeat(60) } as any,
      { role: 'user', content: 'u2' + ' padding'.repeat(60) } as any,
    ]);
    expect(await session.compactNow()).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0].cacheKey).toBe('sess-xyz');
  });
});

describe('HarnessSession keeps over-limit pictures out of model memory and recovers from the provider rejection', () => {
  const PATCH_400 = () => Object.assign(new Error('rejected'), { statusCode: 400,
    responseBody: JSON.stringify({ error: { message: 'The image you provided requires 49868 patches after processing, exceeding the limit of 30000.' } }) });
  const huge = Buffer.concat([pngHeader(2904, 17528), Buffer.alloc(40)]);
  const fine = pngHeader(640, 480);
  const NOTE = imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 });
  /** A finished turn: the model asked Read for pictures and got two back — one over budget. */
  const blockedHistory = () => ([
    { role: 'user', content: 'look at the sheet' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'Read', input: { file_path: '/tmp/contact.png' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c0', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text: 'Read images' },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: huge }, filename: 'contact.png' },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fine }, filename: 'ok.png' },
    ] } }] },
    { role: 'assistant', content: 'I see them.' },
  ] as any);
  const chatgpt = () => resolveProfile({ providerType: 'chatgpt', modelId: 'gpt-x', contextLength: null });
  /** Limits that ACCEPT the sheet: only the provider's rejection can trigger a collapse — the safety-net scenario (a wrong-high placeholder). */
  const lax = () => ({ ...chatgpt(), imageLimits: { maxEdgePx: 100_000, maxPatches: 1_000_000 } });
  const twoStep = (prompts: any[]) => {
    const scripts = [stream({ type: 'error', error: PATCH_400() }), stream(...textChunks('a', 'done'), finishChunk('stop'))];
    let index = 0;
    return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[index++] ?? stream(finishChunk('stop')) }) }; } });
  };
  /** An image service whose FIRST shrink waits until the test releases it (a slow resize
   *  worker), so a model switch or a Stop can land while pictures are being shrunk. */
  const heldShrinker = () => {
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const running = new Promise<void>((r) => { started = r; });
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
  /** A provider-private reasoning message (ChatGPT's encrypted reasoning): a real switch strips it, dropping the whole message. */
  const privateReasoning = { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE-THOUGHT', providerOptions: { openai: { itemId: 'rs_1' } } }] } as any;
  const toolPicture = (session: HarnessSession) => (session as any).history.find((m: any) => m.role === 'tool').content[0].output.value[1].data.data as Buffer;
  const expectStripHeld = (session: HarnessSession) => {
    const history = (session as any).history as any[];
    expect(JSON.stringify(history)).not.toContain('PRIVATE-THOUGHT');
    expect((session as any).modelHistory.origins).toHaveLength(history.length);
  };

  it('safety net: collapses the offending image to the note, retries ONCE, the turn completes, no tool rerun', async () => {
    const read = fakeTool('Read');
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW, contextLength: 128_000, profile: lax() }), async () => twoStep(prompts) as any);
    session.seedHistory(blockedHistory());
    const events = collect(session);
    await session.send('uh');
    expect(prompts).toHaveLength(2);
    expect((read as any).calls).toHaveLength(0);
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
    const out = (session.acceptedHistory().messages.find((m: any) => m.role === 'tool') as any).content[0].output;
    expect(out).toEqual({ type: 'content', value: [
      { type: 'text', text: 'Read images\n' + NOTE },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fine }, filename: 'ok.png' },
    ] });
    expect(JSON.stringify(prompts[1].prompt)).toContain("above this model's image size limit");
  });

  describe('Anthropic\'s many-image rejection', () => {
    const EDGE_400 = () => Object.assign(new Error('rejected'), { statusCode: 400, responseBody: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
      message: 'messages.21.content.91.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels' } }) });
    const wide = () => Buffer.concat([pngHeader(2160, 1350), Buffer.alloc(40)]);
    const anthropic = () => resolveProfile({ providerType: 'anthropic', modelId: 'claude-x', contextLength: null });
    /** A model that rejects the first request with the many-image 400, then answers. */
    const rejectOnce = (prompts: any[]) => {
      const scripts = [stream({ type: 'error', error: EDGE_400() }), stream(...textChunks('a', 'done'), finishChunk('stop'))];
      let index = 0;
      return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[index++] ?? stream(...textChunks('b', 'again'), finishChunk('stop')) }) }; } });
    };
    const wideHistory = () => { const h = blockedHistory(); (h[2] as any).content[0].output.value[1].data.data = wide(); return h; };
    /** A shrinker standing in for the image worker: returns a header claiming the requested fit. */
    const fakeShrinker = (calls: Array<{ width: number; height: number }>) => ({
      prepare: async () => ({ kind: 'unchanged' as const }), preparedPathFor: () => null,
      shrinkBytes: async (bytes: Buffer, limits: any) => {
        const d = imageDimensions(bytes)!; const s = (limits.maxEdgePx * 0.9) / Math.max(d.width, d.height);
        const out = { width: Math.floor(d.width * s), height: Math.floor(d.height * s) };
        calls.push(out);
        return { bytes: Buffer.concat([pngHeader(out.width, out.height), Buffer.alloc(8)]), mediaType: 'image/png' as const };
      },
    });

    it('a 2160 px picture is sent as-is until the provider objects — no picture is touched up front', async () => {
      const prompts: any[] = [];
      const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'done'), finishChunk('stop')) }) }; } });
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000, profile: anthropic() }), async () => model as any);
      session.seedHistory(wideHistory());
      await session.send('continue');
      expect(prompts).toHaveLength(1);
      expect(JSON.stringify(prompts[0].prompt)).not.toContain('image not attached');
    });

    it('shrinks the over-limit pictures to the named edge and retries ONCE — the model keeps every picture', async () => {
      const prompts: any[] = []; const shrinks: any[] = [];
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000, profile: anthropic(),
        toolServices: { images: fakeShrinker(shrinks) } as any }), async () => rejectOnce(prompts) as any);
      session.seedHistory(wideHistory());
      const events = collect(session);
      await session.send('continue');
      expect(prompts).toHaveLength(2);
      expect(events.some(e => e.type === 'session-error')).toBe(false);
      expect(events.some(e => e.type === 'turn-complete')).toBe(true);
      expect(shrinks).toEqual([{ width: 1800, height: 1125 }]);
      const out = (session.acceptedHistory().messages.find((m: any) => m.role === 'tool') as any).content[0].output;
      expect(out.value[0].text).toBe('Read images');                                    // no note: nothing was lost
      expect(out.value.slice(1).map((v: any) => v.filename)).toEqual(['contact.png', 'ok.png']);
      expect(imageDimensions(out.value[1].data.data)).toEqual({ width: 1800, height: 1125 });
    });

    it('remembers the cap for the rest of the conversation: later pictures are judged against it up front', async () => {
      const prompts: any[] = [];
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000, profile: anthropic(),
        toolServices: { images: fakeShrinker([]) } as any }), async () => rejectOnce(prompts) as any);
      session.seedHistory(wideHistory());
      expect(session.imageLimits.maxEdgePx).toBe(4096);
      await session.send('continue');
      expect(session.imageLimits.maxEdgePx).toBe(2000);
      await session.send('more');
      expect(prompts).toHaveLength(3);                                                  // no second rejection
    });

    it('a switch landing while the rejected pictures shrink: the stale result is dropped, the strip holds, the retry fits the newest model', async () => {
      const prompts: any[] = []; const held = heldShrinker();
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000, profile: anthropic(),
        toolServices: { images: held.images } as any }), async () => rejectOnce(prompts) as any);
      const seeded = wideHistory(); seeded.splice(3, 0, privateReasoning);
      session.seedHistory(seeded);
      const sending = session.send('continue');
      await held.running;
      session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, { ...chatgpt(), imageLimits: { maxEdgePx: 1000, maxPatches: 30_000 } });
      held.release();
      await sending;
      expectStripHeld(session);
      expect(held.edges).toEqual([2000, 1000]);
      expect(imageDimensions(toolPicture(session))).toEqual({ width: 900, height: 562 });
      expect(prompts).toHaveLength(2);
      expect(JSON.stringify(prompts[1].prompt)).not.toContain('PRIVATE-THOUGHT');
    });

    it('without an image service, falls back to the note for that picture and still recovers', async () => {
      const prompts: any[] = [];
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000, profile: anthropic() }), async () => rejectOnce(prompts) as any);
      session.seedHistory(wideHistory());
      const events = collect(session);
      await session.send('continue');
      expect(prompts).toHaveLength(2);
      expect(events.some(e => e.type === 'session-error')).toBe(false);
      const out = (session.acceptedHistory().messages.find((m: any) => m.role === 'tool') as any).content[0].output;
      expect(out.value[0].text).toBe('Read images\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2160, height: 1350 }));
    });
  });

  it('collapse output equals rebuildHistory output for the same persisted tool events (one label, one shape)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-collapse-'));
    const contact = path.join(dir, 'contact.png'); fs.writeFileSync(contact, huge);
    const ok = path.join(dir, 'ok.png'); fs.writeFileSync(ok, fine);
    const ev = (type: string, data: any) => ({ type, sessionId: 's', uuid: crypto.randomUUID(), timestamp: 1, data }) as any;
    // Tool events only: a collapsed bare user part is labelled 'image' (no path in memory), the rebuild knows the basename.
    const events = [
      ev('user-message', { text: 'see' }),
      ev('tool-use', { toolUseId: 't1', toolName: 'Read', toolInput: { file_path: contact } }),
      ev('tool-result', { toolUseId: 't1', toolName: 'Read', toolResult: 'Read images', images: [contact, ok] }),
      ev('turn-complete', {}),
    ];
    const permissive = rebuildHistory(events, (p) => readImageFromDisk(p));             // pre-gate shape: both pictures in
    const gated = rebuildHistory(events, (p) => readImageFromDisk(p, IMAGE_LIMITS_OPENAI));
    const session = new HarnessSession(makeOpts({ tools: [], profile: chatgpt() }), async () => scriptedModel([]) as any);
    session.seedHistory(permissive);
    expect((session as any).collapseOversizedImages(IMAGE_LIMITS_OPENAI)).toBe(true);
    expect((session as any).history).toEqual(gated);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('a provider switch to stricter limits collapses history before the next request', async () => {
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax() }), async () => model as any);
    session.seedHistory(blockedHistory());
    const before = session.acceptedHistory().revision;
    session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
    await session.send('now?');
    // No image service here, so nothing can be shrunk: the picture becomes the note, as before.
    expect(session.acceptedHistory().revision).toBeGreaterThan(before);
    expect(JSON.stringify(prompts[0].prompt)).toContain(NOTE);
    expect(JSON.stringify(prompts[0].prompt)).not.toContain(huge.toString('base64'));
  });

  // Card #66 (f3): an ordinary switch used only the non-shrinking gate, so a
  // picture the new model could have taken smaller was replaced by the note.
  describe('a switch to stricter limits shrinks pictures when it can', () => {
    const okModel = (prompts: any[]) => new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
    const shrinker = (calls: number[], result: 'fit' | 'none') => ({
      prepare: async () => ({ kind: 'unchanged' as const }), preparedPathFor: () => null,
      shrinkBytes: async (_bytes: Buffer, limits: any) => {
        calls.push(limits.maxEdgePx);
        if (result === 'none') return null;
        return { bytes: Buffer.concat([pngHeader(300, 600), Buffer.alloc(8)]), mediaType: 'image/png' as const };
      },
    });

    it('sends the shrunk picture, not the note, on the first request after the switch — even a send issued straight after it', async () => {
      const prompts: any[] = []; const calls: number[] = [];
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax(),
        toolServices: { images: shrinker(calls, 'fit') } as any }), async () => okModel(prompts) as any);
      session.seedHistory(blockedHistory());
      session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
      // The switch itself does no picture work: the shrinking happens off the switch, inside the next turn.
      expect((session as any).history[2].content[0].output.value[1].data.data).toBe(huge);
      expect(calls).toEqual([]);
      await session.send('now?');
      expect(calls).toHaveLength(1);
      const sent = JSON.stringify(prompts[0].prompt);
      expect(sent).not.toContain(NOTE);
      expect(sent).not.toContain(huge.toString('base64'));
      expect(sent).toContain('now?');                                                  // the new message was not lost
      const out = (session.acceptedHistory().messages.find((m: any) => m.role === 'tool') as any).content[0].output;
      expect(out.value[0].text).toBe('Read images');
      expect(imageDimensions(out.value[1].data.data)).toEqual({ width: 300, height: 600 });
      // Once per switch, not once per request.
      await session.send('again');
      expect(calls).toHaveLength(1);
    });

    it('falls back to the note when the picture cannot be shrunk', async () => {
      const prompts: any[] = []; const calls: number[] = [];
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax(),
        toolServices: { images: shrinker(calls, 'none') } as any }), async () => okModel(prompts) as any);
      session.seedHistory(blockedHistory());
      session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
      await session.send('now?');
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(prompts[0].prompt)).toContain(NOTE);
    });

    it('a second switch landing while pictures shrink: the stale result is dropped, the strip holds, and the picture fits the newest model', async () => {
      const prompts: any[] = []; const held = heldShrinker();
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax(),
        toolServices: { images: held.images } as any }), async () => okModel(prompts) as any);
      const seeded = blockedHistory(); seeded.splice(3, 0, privateReasoning);
      session.seedHistory(seeded);
      // Same model, stricter profile: marks the refit WITHOUT stripping, so the reasoning is still there when shrinking starts.
      session.setBinding({ providerId: 'openrouter', modelId: 'm' }, null, chatgpt());
      const sending = session.send('now?');
      await held.running;
      const strictest = { ...chatgpt(), imageLimits: { maxEdgePx: 500, maxPatches: 30_000 } };
      session.setBinding({ providerId: 'anthropic', modelId: 'claude-x' }, null, strictest);   // strips the private reasoning
      held.release();
      await sending;
      expectStripHeld(session);
      expect(Math.max(imageDimensions(toolPicture(session))!.width, imageDimensions(toolPicture(session))!.height)).toBeLessThanOrEqual(500);
      expect(held.edges).toEqual([8192, 500, 500]);                                    // shrunk again against the newest limits (ok.png is over 500 too)
      const sent = JSON.stringify(prompts[0].prompt);
      expect(sent).not.toContain('PRIVATE-THOUGHT');
      expect(sent).not.toContain(NOTE);
      expect(sent).not.toContain(huge.toString('base64'));
    });

    it('a Stop while pictures shrink leaves them for the next request to shrink, not to the note', async () => {
      const prompts: any[] = []; const held = heldShrinker();
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax(),
        toolServices: { images: held.images } as any }), async () => okModel(prompts) as any);
      session.seedHistory(blockedHistory());
      session.setBinding({ providerId: 'chatgpt', modelId: 'gpt-y' }, null, chatgpt());
      const sending = session.send('now?');
      await held.running;
      session.interrupt();
      held.release();
      await sending;
      expect(toolPicture(session)).toBe(huge);                                          // untouched: no note, no half-done rewrite
      await session.send('again');
      expect(held.edges).toHaveLength(2);
      const sent = JSON.stringify(prompts.at(-1).prompt);
      expect(sent).not.toContain(NOTE);
      expect(sent).not.toContain(huge.toString('base64'));
    });
  });

  it('a summary never receives an over-limit picture: compaction enforces the limits first', async () => {
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('s', 'summary'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => model as any);
    // Seeded past the gate on purpose; a later exchange puts the picture's group in the retired span.
    session.seedHistory([...blockedHistory(), { role: 'user', content: 'and now?' }, { role: 'assistant', content: 'later' }] as any);
    await session.compactNow();
    expect(prompts.length).toBeGreaterThan(0);
    const fileBytes = (p: any) => p.prompt.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
      .flatMap((c: any) => c.type === 'tool-result' && c.output?.type === 'content' ? c.output.value : [c])
      .filter((c: any) => c.type === 'file').map(providerFileBytes);
    for (const p of prompts) {
      expect(fileBytes(p).some((b: Buffer) => b.equals(huge))).toBe(false);
      expect(JSON.stringify(p.prompt)).not.toContain(huge.toString('base64'));
    }
    // The summariser saw the note in the picture's place, and the kept history holds no over-limit picture either.
    expect(prompts.some((p) => JSON.stringify(p.prompt).includes(NOTE))).toBe(true);
  });

  it('a compaction refused because a turn is in flight leaves history and its revision untouched', async () => {
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => scriptedModel([]) as any);
    session.seedHistory(blockedHistory());
    const history = (session as any).history;
    const revision = session.acceptedHistory().revision;
    (session as any).abort = new AbortController();   // the state a running turn holds
    expect(await session.compactNow()).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect((session as any).history).toBe(history);
    expect(session.acceptedHistory().revision).toBe(revision);
    (session as any).abort = null;
  });

  it('an oversized composer attachment becomes a trailing note on recovery; the text stays', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax() }), async () => twoStep(prompts) as any);
    session.seedHistory([{ role: 'user', content: [{ type: 'text', text: '/tmp/huge.png what' }, { type: 'file', mediaType: 'image/png', data: huge }] }, { role: 'assistant', content: 'hm' }] as any);
    await session.send('again');
    expect(prompts).toHaveLength(2);
    expect(session.acceptedHistory().messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: '/tmp/huge.png what' }, { type: 'text', text: imageNote({ kind: 'oversized', label: 'image', width: 2904, height: 17528 }) }] });
  });

  it('does not retry when nothing in history is over the reported limit — the provider error surfaces unchanged', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => { calls++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error', error: PATCH_400() }) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => model as any);
    const events = collect(session);
    await session.send('plain text');
    expect(calls).toBe(1);
    expect(events.find(e => e.type === 'session-error')!.data.text).toContain('requires 49868 patches');
  });

  describe('when the provider counts patches differently from us', () => {
    const rejectAs = (required: number, limit: number) => Object.assign(new Error('rejected'), { statusCode: 400,
      responseBody: JSON.stringify({ error: { message: `The image you provided requires ${required} patches after processing, exceeding the limit of ${limit}.` } }) });
    const thenOk = (prompts: any[], err: Error) => {
      const scripts = [stream({ type: 'error', error: err }), stream(...textChunks('a', 'done'), finishChunk('stop'))];
      let index = 0;
      return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[index++] ?? stream(finishChunk('stop')) }) }; } });
    };
    const userPic = (text: string, data: Buffer) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'file', mediaType: 'image/png', data }] });
    const note = (w: number, h: number) => ({ type: 'text', text: imageNote({ kind: 'oversized', label: 'image', width: w, height: h }) });

    it('a picture under our count but over the provider’s is collapsed to the note and the step is retried once', async () => {
      const prompts: any[] = [];
      // 640×480 is 300 patches by our count, far under 30,000 — only the provider says otherwise.
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => thenOk(prompts, rejectAs(49_868, 30_000)) as any);
      session.seedHistory([userPic('pic', fine), { role: 'assistant', content: 'seen' }] as any);
      const events = collect(session);
      await session.send('again');
      expect(prompts).toHaveLength(2);
      expect(events.some(e => e.type === 'session-error')).toBe(false);
      expect(session.acceptedHistory().messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'pic' }, note(640, 480)] });
      expect(JSON.stringify(prompts[1].prompt)).not.toContain(fine.toString('base64'));
    });

    it('only as many pictures as the provider’s numbers need are collapsed, the largest first', async () => {
      const prompts: any[] = [];
      const small = pngHeader(640, 480);     // 300 patches
      const big = pngHeader(1280, 960);      // 1,200 patches: removing it alone covers the 1,000 over
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => thenOk(prompts, rejectAs(31_000, 30_000)) as any);
      session.seedHistory([userPic('big', big), { role: 'assistant', content: 'a' }, userPic('small', small), { role: 'assistant', content: 'b' }] as any);
      await session.send('again');
      expect(prompts).toHaveLength(2);
      const [first, , second] = session.acceptedHistory().messages as any[];
      expect(first.content).toEqual([{ type: 'text', text: 'big' }, note(1280, 960)]);
      expect(second.content[1]).toMatchObject({ type: 'file', data: small });
    });

    it('between equal pictures the most recent is collapsed first', async () => {
      const prompts: any[] = [];
      const older = pngHeader(640, 480); const newer = pngHeader(640, 480);
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => thenOk(prompts, rejectAs(30_100, 30_000)) as any);
      session.seedHistory([userPic('older', older), { role: 'assistant', content: 'a' }, userPic('newer', newer), { role: 'assistant', content: 'b' }] as any);
      await session.send('again');
      const [first, , second] = session.acceptedHistory().messages as any[];
      expect(first.content[1]).toMatchObject({ type: 'file', data: older });
      expect(second.content).toEqual([{ type: 'text', text: 'newer' }, note(640, 480)]);
    });

    it('with no picture in history there is nothing to collapse: no retry, the provider error surfaces', async () => {
      let calls = 0;
      const model = new MockLanguageModelV4({ doStream: async () => { calls++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error', error: rejectAs(49_868, 30_000) }) }) }; } });
      const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => model as any);
      session.seedHistory([{ role: 'user', content: 'words only' }, { role: 'assistant', content: 'ok' }] as any);
      const events = collect(session);
      await session.send('more words');
      expect(calls).toBe(1);
      expect(events.find(e => e.type === 'session-error')!.data.text).toContain('requires 49868 patches');
    });
  });

  it('retries at most once: a second rejection surfaces', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => { calls++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error', error: PATCH_400() }) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax() }), async () => model as any);
    session.seedHistory(blockedHistory());
    const events = collect(session);
    await session.send('uh');
    expect(calls).toBe(2);
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });

  it('never retries after output began', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => { calls++; return { stream: simulateReadableStream({ chunks: stream(...textChunks('p', 'partial'), { type: 'error', error: PATCH_400() }) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax() }), async () => model as any);
    session.seedHistory(blockedHistory());
    await session.send('uh');
    expect(calls).toBe(1);
  });

  it('a no-op enforce keeps history identity, the capture revision and the shown-image cache', () => {
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: lax() }), async () => scriptedModel([]) as any);
    session.seedHistory([...blockedHistory(), { role: 'user', content: [{ type: 'text', text: 'pic' }, { type: 'file', mediaType: 'image/png', data: fine }] }] as any);
    (session as any).shownImages.set('/tmp/ok.png', { mtime: 1, toolCallId: 'c0' });
    const history = (session as any).history;
    const revision = session.acceptedHistory().revision;
    // Same binding, a profile whose limits everything already fits: nothing may move.
    session.setBinding((session as any).binding, undefined, lax());
    expect((session as any).enforceImageLimits()).toBe(false);
    expect((session as any).history).toBe(history);
    expect(session.acceptedHistory().revision).toBe(revision);
    expect((session as any).shownImages.size).toBe(1);
  });

  it('prepared bytes are stable across requests: the same file part object is sent twice', async () => {
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], contextLength: 128_000, profile: chatgpt() }), async () => model as any);
    session.seedHistory([{ role: 'user', content: [{ type: 'text', text: 'pic' }, { type: 'file', mediaType: 'image/png', data: fine }] }, { role: 'assistant', content: 'ok' }] as any);
    const first = (session as any).history[0];
    await session.send('one'); await session.send('two');
    expect((session as any).history[0]).toBe(first);            // same message object, never rebuilt
    expect((session as any).history[0].content[1].data).toBe(fine);   // never re-encoded, never copied
    expect(prompts).toHaveLength(2);
  });
});

describe('HarnessSession answers a tool call whose pre-execution checks throw', () => {
  it('records the error as that call\'s result, keeps pairing, and the turn completes', async () => {
    // A throwing guard must still answer the call, or every later request fails
    // with "Tool result is missing".
    const brittle = fakeTool('Read', { permissionSubject: () => { throw new Error('Range out of order in character class'); } });
    const session = new HarnessSession(makeOpts({ tools: [brittle], decide: async () => ALLOW, triggers: { match: () => [], prepare: async () => {} } }),
      async () => scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: '/tmp/x' } }] }, { text: 'carrying on' }]) as any);
    const events = collect(session);
    await session.send('go');
    expect(events.some(e => e.type === 'session-error')).toBe(false);
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
    const result = events.find(e => e.type === 'tool-result');
    expect(result?.data).toMatchObject({ isError: true });
    expect(String(result?.data.toolResult)).toContain('Range out of order');
    expect((brittle as any).calls).toHaveLength(0);
    const history = session.acceptedHistory().messages as any[];
    const callIdx = history.findIndex(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool-call'));
    expect(history[callIdx + 1].role).toBe('tool');
  });
});

describe('HarnessSession keeps the request under the provider\'s picture count', () => {
  it('with 101 pictures in history, the first request sends 80 and notes the oldest 21', async () => {
    const history: any[] = [];
    for (let i = 0; i < 101; i++) {
      history.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'Read', input: { file_path: `/tmp/p${i}.png` } }] });
      history.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 'Read', output: { type: 'content', value: [
        { type: 'text', text: 'Read image' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: pngHeader(100, 100) }, filename: `p${i}.png` },
      ] } }] });
    }
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 1_000_000,
      profile: resolveProfile({ providerType: 'anthropic', modelId: 'claude-x', contextLength: null }) }), async () => model as any);
    session.seedHistory(history);
    await session.send('next');
    const wire = JSON.stringify(prompts[0].prompt);
    expect((wire.match(/"type":"file"/g) ?? []).length).toBe(80);
    expect((wire.match(/no longer sent: this conversation holds more pictures/g) ?? []).length).toBe(21);
    expect(wire).toContain('p0.png is no longer sent');
    expect(wire).not.toContain('p100.png is no longer sent');
  });
});

describe('HarnessSession recovers from a reply cut off at the output limit', () => {
  /** A model that plays the given streams in order, recording each request. */
  const playing = (prompts: any[], ...scripts: any[][]) => {
    let i = 0;
    return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[i++] ?? stream(...textChunks('z', 'done'), finishChunk('stop')) }) }; } });
  };
  const lastUserText = (prompt: any) => JSON.stringify(prompt.prompt.filter((m: any) => m.role === 'user').at(-1));

  it('text cut off mid-answer: asks the model to continue where it stopped, and the turn completes', async () => {
    const prompts: any[] = [];
    const model = playing(prompts, stream(...textChunks('a', 'Here is the first half'), finishChunk('length')), stream(...textChunks('b', ' and the rest.'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    const events = collect(session);
    await session.send('write it');
    expect(prompts).toHaveLength(2);
    expect(lastUserText(prompts[1])).toContain('Continue exactly where you stopped');
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('end_turn');
  });

  it('a helper report arriving with a cut-off reply does not stop the continuation request', async () => {
    // The driver's delivery gap must not swallow truncation recovery: the report is spliced AND the model is asked to continue.
    const prompts: any[] = [];
    const model = playing(prompts, stream(...textChunks('a', 'Here is the first half'), finishChunk('length')), stream(...textChunks('b', ' and the rest.'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    let spliced = false;
    session.setDeliveryBoundary(async () => { if (!spliced) { spliced = true; await session.spliceNotice('REPORT-TOKEN'); } });
    const events = collect(session);
    await session.send('write it');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1].prompt)).toContain('REPORT-TOKEN');
    expect(lastUserText(prompts[1])).toContain('Continue exactly where you stopped');
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('end_turn');
  });

  it('a tool call cut off mid-arguments is NEVER run; the model is told to split it, and the turn carries on', async () => {
    const prompts: any[] = [];
    const write = fakeTool('Write', { schema: z.object({ file_path: z.string(), content: z.string() }) });
    const model = playing(prompts,
      stream(...textChunks('a', 'Writing the plan.'), ...toolInputChunks('w1', 'Write', '{"file_path":"/tmp/plan.md","content":"# Plan\\n'), finishChunk('length')),
      stream(...textChunks('b', 'Written in parts.'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({ tools: [write], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    const events = collect(session);
    await session.send('write the plan');
    expect((write as any).calls).toHaveLength(0);
    expect(prompts).toHaveLength(2);
    expect(lastUserText(prompts[1])).toContain('Write call was cut off');
    expect(lastUserText(prompts[1])).toContain('NOT run');
    // The "preparing" card for the dropped call is withdrawn.
    expect(events.some(e => e.type === 'assistant-thinking' && (e.data as any).toolPreparing?.cleared === true)).toBe(true);
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('end_turn');
  });

  it('a recovered turn reopens as valid history: the cut-off and continued text rebuild into ONE assistant message', async () => {
    // The continue message is history-only (like a steer), so the transcript holds
    // assistant text, then more assistant text; the rebuild must not produce two
    // assistant messages in a row (providers reject that) or lose either half.
    const prompts: any[] = [];
    const model = playing(prompts, stream(...textChunks('a', 'First half'), finishChunk('length')), stream(...textChunks('b', ' second half.'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    const events = collect(session);
    await session.send('write it');
    const rebuilt = rebuildHistory(events as any);
    expect(rebuilt.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(rebuilt[1].content)).toContain('First half second half.');
  });

  it('a complete answer ending with an odd finish value is a normal end; an error flag is kept', async () => {
    for (const [finish, expected] of [['other', 'end_turn'], ['unknown', 'end_turn'], ['error', 'error']] as const) {
      const model = playing([], stream(...textChunks('a', 'All done.'), finishChunk(finish as any)));
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
      const events = collect(session);
      await session.send('go');
      expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason, finish).toBe(expected);
    }
  });

  it.each(['openai', 'anthropic'] as const)('%s: a stream that closes before the provider says it finished reads as stopped partway', async (kind) => {
    // The real providers: neither raises an error for this, and both report 'other' with no finish word.
    const sse = kind === 'openai'
      ? [{ type: 'response.created', response: { id: 'r', created_at: 0, model: 'gpt-5' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm' } },
        { type: 'response.output_text.delta', item_id: 'm', delta: 'Half an ans' }]
      : [{ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], model: 'claude', usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half an ans' } }];
    const fetch = (async () => new Response(sse.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof globalThis.fetch;
    const model = kind === 'openai'
      ? createOpenAI({ apiKey: 'x', fetch }).responses('gpt-5')
      : createAnthropic({ apiKey: 'x', fetch })('claude-sonnet-4-5');
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('error');
  });

  it('stops recovering after two attempts — the turn ends with the truncation footer as before', async () => {
    const prompts: any[] = [];
    const cut = () => stream(...textChunks(`t${prompts.length}`, 'more'), finishChunk('length'));
    const model = playing(prompts, cut(), cut(), cut(), cut());
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 128_000 }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(prompts).toHaveLength(3);
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('max_tokens');
  });

  it('sends the provider\'s output cap: the published maximum on an Anthropic key and on OpenRouter', async () => {
    for (const [providerType, published, expected] of [['anthropic', 128_000, 128_000], ['openrouter', 128_000, 128_000], ['openrouter', 8_192, 8_192]] as const) {
      const prompts: any[] = [];
      const profile = resolveProfile({ providerType, modelId: 'm', contextLength: 1_000_000, maxOutputTokens: published });
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, contextLength: 1_000_000, profile }), async () => playing(prompts) as any);
      await session.send('hi');
      expect(prompts[0].maxOutputTokens).toBe(expected);
    }
  });
});

describe('HarnessSession sorts a provider failure before deciding to retry', () => {
  const failing = (prompts: any[], errs: any[]) => {
    let i = 0;
    return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); const e = errs[i++];
      return { stream: simulateReadableStream({ chunks: e ? stream({ type: 'error', error: e }) : stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
  };
  const err = (statusCode: number, type: string, message: string, more: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), { statusCode, responseBody: JSON.stringify({ type: 'error', error: { type, message, ...more } }) });

  it('an Anthropic overload is retried with a visible countdown, and the turn completes', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1000] }),
      async () => failing(prompts, [err(529, 'overloaded_error', 'Overloaded')]) as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const events = collect(session);
      const turn = session.send('hi');
      await vi.waitFor(() => expect(events.some(e => e.type === 'assistant-thinking' && (e.data as any).stallWarning?.willRetry === true)).toBe(true));
      await vi.advanceTimersByTimeAsync(1000);
      await turn;
      expect(prompts).toHaveLength(2);
      expect(events.some(e => e.type === 'session-error')).toBe(false);
      expect(events.some(e => e.type === 'turn-complete')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('a spend cap is NOT retried even though it is a 429, and the error says what kind it was', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1, 1] }),
      async () => failing(prompts, [err(429, 'rate_limit_error', 'You have reached your monthly spend cap', { details: { error_code: 'enforced_spend_limit_reached' } })]) as any);
    const events = collect(session);
    await session.send('hi');
    expect(prompts).toHaveLength(1);
    expect((events.find(e => e.type === 'session-error') as any)?.data).toMatchObject({ errorKind: 'account', errorCode: 'spend-limit' });
  });

  const networkDown = () => Object.assign(new Error('Cannot connect to API: getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' });

  it('a network failure with the computer offline ends the turn at once as no-internet, with no retry', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1, 1], checkInternet: async () => false }),
      async () => failing(prompts, [networkDown(), networkDown(), networkDown()]) as any);
    const events = collect(session);
    await session.send('hi');
    expect(prompts).toHaveLength(1);
    expect((events.find(e => e.type === 'session-error') as any)?.data).toMatchObject({ errorCode: 'no-internet', errorKind: 'temporary' });
  });

  it('a failure against a server on this machine or the LAN is never called "no internet", even when the computer is offline', async () => {
    for (const url of ['http://127.0.0.1:11434/v1/chat/completions', 'http://192.168.1.20:1234/v1/chat/completions']) {
      const prompts: any[] = [];
      const check = vi.fn(async () => false);
      const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1], checkInternet: check }),
        async () => failing(prompts, [Object.assign(networkDown(), { url }), null]) as any);
      const events = collect(session);
      await session.send('hi');
      expect(check).not.toHaveBeenCalled();
      expect(prompts).toHaveLength(2); // the normal retry ladder, then it completed
      expect(events.some(e => e.type === 'session-error')).toBe(false);
    }
  });

  it('a connection that drops during the retries ends as no-internet, not as the provider being unreachable', async () => {
    const prompts: any[] = [];
    let online = true;
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1], checkInternet: async () => { const was = online; online = false; return was; } }),
      async () => failing(prompts, [networkDown(), networkDown(), networkDown()]) as any);
    const events = collect(session);
    await session.send('hi');
    expect(prompts).toHaveLength(3);
    expect((events.find(e => e.type === 'session-error') as any)?.data).toMatchObject({ errorCode: 'no-internet' });
  });

  it('a network failure while online keeps today\'s retry ladder and the turn completes', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1, 1], checkInternet: async () => true }),
      async () => failing(prompts, [networkDown()]) as any);
    const events = collect(session);
    await session.send('hi');
    expect(prompts).toHaveLength(2);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
  });

  it('an unrecognised error is not retried and is reported as unknown, in the provider\'s own words', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [1, 1, 1] }),
      async () => failing(prompts, [err(400, 'invalid_request_error', 'messages: text content blocks must be non-empty')]) as any);
    const events = collect(session);
    await session.send('hi');
    expect(prompts).toHaveLength(1);
    const data = (events.find(e => e.type === 'session-error') as any).data;
    expect(data.errorKind).toBe('unknown');
    expect(data.errorCode).toBeUndefined();
    expect(data.text).toContain('text content blocks must be non-empty');
  });
});

describe('HarnessSession.continueTurn — Try again / Keep going without a new message', () => {
  it('after a provider error, re-runs on the same history: no new user-message event, and the turn completes', async () => {
    const prompts: any[] = []; let i = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o);
      return { stream: simulateReadableStream({ chunks: i++ === 0
        ? stream({ type: 'error', error: Object.assign(new Error('bad'), { statusCode: 400, responseBody: JSON.stringify({ error: { message: 'unrecognised' } }) }) })
        : stream(...textChunks('a', 'Here it is.'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW, retryDelays: [] }), async () => model as any);
    const events = collect(session);
    await session.send('write the plan');
    expect(events.some(e => e.type === 'session-error')).toBe(true);
    const before = events.filter(e => e.type === 'user-message').length;
    const from = events.length;
    await session.continueTurn();
    // Said before the model answers, so the screen shows a running turn at once.
    expect(events[from]).toMatchObject({ type: 'assistant-thinking', data: { turnStarted: true } });
    expect(events.filter(e => e.type === 'user-message')).toHaveLength(before);
    expect(prompts).toHaveLength(2);
    // The second request is the same conversation: it still ends on the person's message.
    expect(JSON.stringify(prompts[1].prompt.at(-1))).toContain('write the plan');
    expect((events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason).toBe('end_turn');
  });

  it('when history ends on the assistant (a kept partial), adds a history-only "continue" so the request never ends on it', async () => {
    const prompts: any[] = [];
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'more'), finishChunk('stop')) }) }; } });
    const session = new HarnessSession(makeOpts({ tools: [], decide: async () => ALLOW }), async () => model as any);
    session.seedHistory([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'half a pla' }] as any);
    const events = collect(session);
    await session.continueTurn();
    const last = prompts[0].prompt.at(-1);
    expect(last.role).toBe('user');
    expect(JSON.stringify(last)).toContain('Continue from where you left off');
    expect(events.some(e => e.type === 'user-message')).toBe(false);
  });
});
