// Pins the ai@7 behaviors the turn driver depends on (see
// docs/provider-dependencies.md). If an SDK bump breaks this, fix the driver first:
//  1. tools WITHOUT execute: a 'tool-call' part, then finishReason 'tool-calls'
//     (the SDK does not loop).
//  2. 'tool-call' carries a PARSED `input` (the raw provider chunk carries a
//     JSON string; raw finishReason is { unified, raw }, raw usage is nested).
//  3. tool-call / tool-result messages round-trip; the result field is `output`,
//     not `result`.
import { describe, it, expect } from 'vitest';
import { streamText, tool, zodSchema } from 'ai';
// MockLanguageModelV4 + simulateReadableStream confirmed present in ai@7.0.22
// (node_modules/ai/dist/test/index.d.ts), same pattern as harness-session.test.ts.
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import { makeSession, scriptModel, fakeTool } from './helpers/harness-fakes';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
// Fixtures are minimal raw provider stream parts, cast once here because the
// strict type demands every usage field.
const asParts = (chunks: unknown[]): LanguageModelV4StreamPart[] => chunks as unknown as LanguageModelV4StreamPart[];

// RAW LanguageModelV4ToolCall chunk: `input` is a stringified JSON string.
const toolCallChunk = {
  type: 'tool-call' as const,
  toolCallId: 'call-1',
  toolName: 'Read',
  input: JSON.stringify({ file_path: '/tmp/x.ts' }),
};

describe('ai@7 tool-call stream contract (provider-dependencies row)', () => {
  it('emits tool-call part and finishReason tool-calls when tool has no execute', async () => {
    const result = streamText({
      model: new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: asParts([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'Let me read that.' },
              { type: 'text-end', id: 't1' },
              toolCallChunk,
              // V4 finish reason is the { unified, raw } object; usage is nested.
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } },
            ]),
          }),
        }),
      }),
      tools: { Read: tool({ description: 'read', inputSchema: zodSchema(z.object({ file_path: z.string() })) }) },
      prompt: 'read /tmp/x.ts',
    });
    const parts: any[] = [];
    for await (const p of result.fullStream) parts.push(p);
    const call = parts.find((p) => p.type === 'tool-call');
    expect(call).toBeTruthy();
    expect(call.toolName).toBe('Read');
    expect(call.toolCallId).toBe('call-1');
    // streamText parses the raw JSON-string args into an object here.
    expect(call.input).toEqual({ file_path: '/tmp/x.ts' });
    // Result flattens the V4 { unified, raw } object back to the 'tool-calls' string.
    expect(await result.finishReason).toBe('tool-calls');
  });

  it('accepts assistant tool-call + tool-result messages in history', async () => {
        // Not tautological: streamText validates `messages` up front, so a wrong field
        // name throws before the mock stream is read. Do not weaken.
    const messages = [
      { role: 'user' as const, content: 'read it' },
      { role: 'assistant' as const, content: [
        { type: 'text' as const, text: 'Reading.' },
        // ToolCallPart.input is `unknown` (object form) in history messages.
        { type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'Read', input: { file_path: '/tmp/x.ts' } },
      ] },
      { role: 'tool' as const, content: [
        // v7 ToolResultPart uses `output: ToolResultOutput` ({ type:'text', value }), NOT `result`.
        { type: 'tool-result' as const, toolCallId: 'call-1', toolName: 'Read', output: { type: 'text' as const, value: '1: hello' } },
      ] },
    ];
    const result = streamText({
      model: new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({ chunks: asParts([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'done' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
          ]) }),
        }),
      }),
      tools: { Read: tool({ description: 'read', inputSchema: zodSchema(z.object({ file_path: z.string() })) }) },
      messages,
    });
    expect(await result.text).toBe('done');
  });
});

// A weak model may send the whole args object as a JSON STRING. The validation
// seam parses it and re-validates once; never a general coercion layer.
describe('JSON-string tool-arg recovery', () => {
  it('recovers when a weak model double-encodes its args as a JSON string', async () => {
    const echo = fakeTool('Echo', { schema: z.object({ prompt: z.string() }) });
        // Passing an already-stringified object reproduces the double encoding.
    const model = scriptModel([
      { toolCalls: [{ name: 'Echo', input: JSON.stringify({ prompt: 'do the actual thing now' }) }] },
      { text: 'done' },
    ]);
    const session = makeSession({ model, tools: [echo] });
    const events: any[] = [];
    session.on('transcript-event', (e) => events.push(e));

    await session.send('go');

    // The tool actually ran with the RECOVERED object, not the raw string.
    expect((echo as any).calls).toEqual([{ prompt: 'do the actual thing now' }]);
    // No "Invalid arguments" error was ever surfaced for this call.
    const toolResults = events.filter((e) => e.type === 'tool-result');
    expect(toolResults.some((e) => e.data.isError)).toBe(false);
  });

  it('one attempt only: a recovered object that STILL fails validation falls through to the normal arg error', async () => {
    const echo = fakeTool('Echo', { schema: z.object({ prompt: z.string() }) });
    // Valid JSON, valid object shape at the JSON level, but the wrong TYPE for
    // the schema (`prompt` must be a string) — recovery succeeds at JSON.parse,
    // but the re-validate must still fail, and there must be no third attempt.
    const model = scriptModel([
      { toolCalls: [{ name: 'Echo', input: JSON.stringify({ prompt: 12345 }) }] },
      { text: 'done' },
    ]);
    const session = makeSession({ model, tools: [echo] });
    const events: any[] = [];
    session.on('transcript-event', (e) => events.push(e));

    await session.send('go');

    expect((echo as any).calls).toHaveLength(0);   // never executed
    const toolResults = events.filter((e) => e.type === 'tool-result');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].data.isError).toBe(true);
    expect(toolResults[0].data.toolResult).toMatch(/Invalid arguments for Echo/);
  });

  it('a plain non-JSON string falls straight through to the normal arg error (JSON.parse throws, caught, no crash)', async () => {
    const echo = fakeTool('Echo', { schema: z.object({ prompt: z.string() }) });
    const model = scriptModel([
      { toolCalls: [{ name: 'Echo', input: 'not json at all' }] },
      { text: 'done' },
    ]);
    const session = makeSession({ model, tools: [echo] });
    const events: any[] = [];
    session.on('transcript-event', (e) => events.push(e));

    await session.send('go');

    expect((echo as any).calls).toHaveLength(0);
    const toolResults = events.filter((e) => e.type === 'tool-result');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].data.isError).toBe(true);
    expect(toolResults[0].data.toolResult).toMatch(/Invalid arguments for Echo/);
  });
});
