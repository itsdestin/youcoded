// A model that cannot take tools must still answer: from the catalog's word, or from the provider's refusal.
import { describe, it, expect } from 'vitest';
import { APICallError } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { resolveProfile, refusedTools } from '../src/main/harness/capability-profile';
import { isToolsRefusal, classifyFailure } from '../src/main/providers/provider-failure';
import { makeSession } from './helpers/harness-fakes';
import { textChunks, finishChunk, stream } from './helpers/scripted-model';

const refusal = (statusCode: number, message: string) => new APICallError({
  message, url: 'http://localhost:11434/v1/chat/completions', requestBodyValues: {}, statusCode,
  responseBody: JSON.stringify({ error: { message } }),
});

describe('a model without tools', () => {
  it.each(['openrouter', 'openai-compatible', 'anthropic'] as const)('%s: the catalog saying no tools attaches none', (providerType) => {
    expect(resolveProfile({ providerType, modelId: 'm', contextLength: null, supportsTools: false }).supportsTools).toBe(false);
    expect(resolveProfile({ providerType, modelId: 'm', contextLength: null }).supportsTools).toBe(true);
  });

  it.each([
    [400, 'registry.ollama.ai/library/gemma3:4b does not support tools'],
    [404, 'No endpoints found that support tool use. To learn more about provider routing, visit: https://openrouter.ai/docs'],
    [400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'],
    [500, 'tools param requires --jinja flag'],
    [400, 'Tool calling is not supported for this model'],
  ])('reads a %i refusal and does not retry it unchanged', (status, message) => {
    expect(isToolsRefusal(refusal(status, message))).toBe(true);
    expect(classifyFailure(refusal(status, message)).kind).toBe('unknown');
  });

  it.each([
    'Parallel tool calls are not supported for this model.',
    'Built-in tools are not supported with this model.',
  ])('a refusal of one feature does not take every tool away: %s', (message) => {
    expect(isToolsRefusal(refusal(400, message))).toBe(false);
  });

  it('leaves other failures alone', () => {
    expect(isToolsRefusal(refusal(429, 'rate limited'))).toBe(false);
    expect(isToolsRefusal(refusal(404, 'model not found'))).toBe(false);
  });

  it('asks again without tools when the provider refuses them, and stays that way', async () => {
    const seen: any[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (options: any) => {
        seen.push(options);
        if (options.tools?.length) throw refusal(400, 'registry.ollama.ai/library/gemma3:4b does not support tools');
        return { stream: simulateReadableStream({ chunks: stream(...textChunks('t', 'hello'), finishChunk('stop')) }) };
      },
    });
    const events: any[] = [];
    const session = makeSession({ model, onEvent: (e) => events.push(e) });
    let told = 0;
    session.on('tools-refused', () => told++);
    await session.send('hello');
    expect(events.map((e) => e.type)).toContain('turn-complete');
    expect(events.map((e) => e.type)).not.toContain('session-error');
    expect(seen).toHaveLength(2);
    expect(seen[1].tools ?? []).toEqual([]);
    expect(seen[1].prompt[0].content).toMatch(/no tools here/);
    expect(told).toBe(1);
    expect(session.profileSnapshot.supportsTools).toBe(false);
    expect(session.contextInventory().toolNames).toEqual([]);
    expect(refusedTools({ providerId: 'openrouter', modelId: 'm' })).toBe(true);
  });
});
