// OpenRouter through the official plug-in (plan §1d): reasoning_details with signatures survive a tool loop,
// and the plug-in reports what our old hand-written extractor did (cost, serving company, cache writes).
// Offline: the plug-in's fetch is a mock that answers with recorded-shape server-sent events.
import { describe, it, expect } from 'vitest';
import { streamText, tool, wrapLanguageModel } from 'ai';
import { promptCacheMiddleware } from '../src/main/providers/prompt-cache';
import { z } from 'zod';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { keptStepContent } from '../src/main/harness/reasoning-history';
import { providerCostFromMetadata, servedByFromMetadata } from '../src/main/harness/pricing';
import { cacheTokensForStep } from '../src/main/harness/cache-usage';
import { resolveRequestReasoning } from '../src/main/harness/reasoning/wire';

const DETAIL = { type: 'reasoning.text', text: 'I should read the file', format: 'anthropic-claude-v1', signature: 'SIG-OR-1', index: 0 };
const sse = (...chunks: unknown[]) => new Response(
  [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join(''),
  { status: 200, headers: { 'content-type': 'text/event-stream' } });
const base = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'anthropic/claude-x', provider: 'Anthropic' };

describe('OpenRouter plug-in round trip', () => {
  it('replays reasoning_details with their signature, and reports cost, provider and cache writes', async () => {
    const bodies: any[] = [];
    let n = 0;
    const fetchMock = (async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (n++ === 0) {
        return sse(
          { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning: 'I should read the file', reasoning_details: [DETAIL] }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a"}' } }] }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          { ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.0123,
            prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } } },
        );
      }
      return sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] });
    }) as any;
    const model = createOpenRouter({ apiKey: 'k', fetch: fetchMock, headers: { 'HTTP-Referer': 'https://youcoded.ai', 'X-Title': 'YouCoded' } })('anthropic/claude-x');
    const tools = { Read: tool({ description: 'r', inputSchema: z.object({ file_path: z.string() }) }) };

    const first = streamText({ model, tools, messages: [{ role: 'user', content: 'go' }] });
    await first.consumeStream();
    // Extractors that moved to the plug-in: cost, serving company, cache writes.
    const meta = await first.providerMetadata as any;
    expect(providerCostFromMetadata(meta)).toBeCloseTo(0.0123, 10);
    expect(servedByFromMetadata(meta)).toBe('Anthropic');
    expect(cacheTokensForStep(await first.usage, meta)).toEqual({ cacheReadTokens: 10, cacheCreationTokens: 40 });

    // Our keeper turns the SDK's response into history, then the plug-in must put the details back on the wire.
    const content = keptStepContent({
      route: { providerType: 'openrouter', providerId: 'openrouter', modelId: 'anthropic/claude-x' },
      toolCalls: [{ toolCallId: 'call_1', toolName: 'Read', input: { file_path: 'a' } }], finishReason: 'tool-calls',
      responseMessages: (await first.response).messages as any,
    })!;
    expect(content.map(p => p.type)).toEqual(['reasoning', 'tool-call']);
    const second = streamText({ model, tools, messages: [
      { role: 'user', content: 'go' }, { role: 'assistant', content } as any,
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'text', value: 'ok' } }] },
    ] });
    await second.consumeStream();
    const sent = bodies[1].messages.find((m: any) => m.role === 'assistant');
    expect(sent.reasoning_details).toEqual([expect.objectContaining({ type: 'reasoning.text', signature: 'SIG-OR-1' })]);
    expect(sent.reasoning).toBe('I should read the file');
    // Headers we always sent are unchanged.
    // (the plug-in adds its own User-Agent suffix on top)
  });

  it('keeps prompt caching: the session pin and the Claude cache marker still reach the request body', async () => {
    const bodies: any[] = []; const heads: any[] = [];
    const fetchMock = (async (_u: any, init: any) => { bodies.push(JSON.parse(init.body)); heads.push(init.headers);
      return sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }); }) as any;
    const inner = createOpenRouter({ apiKey: 'k', fetch: fetchMock, headers: { 'HTTP-Referer': 'https://youcoded.ai', 'X-Title': 'YouCoded' } })('anthropic/claude-x');
    const model = wrapLanguageModel({ model: inner, middleware: promptCacheMiddleware({ provider: 'openrouter', modelId: 'anthropic/claude-x', cacheKey: 'sess-7' }) });
    await streamText({ model, messages: [{ role: 'user', content: 'hello' }] }).consumeStream();
    expect(bodies[0].session_id).toBe('sess-7');
    expect(bodies[0].cache_control).toBeDefined();
    const h = new Headers(heads[0]);
    expect(h.get('http-referer')).toBe('https://youcoded.ai');
    expect(h.get('x-title')).toBe('YouCoded');
  });
});

// Review F4: what the thinking layer hands the plug-in must be the names OpenRouter reads. The plug-in spreads
// providerOptions.openrouter into the body verbatim, so only the wire names work.
describe('thinking options reach the real OpenRouter request body through the plug-in', () => {
  const run = async (modelId: string, providerOptions: any) => {
    const bodies: any[] = [];
    const fetchMock = (async (_u: any, init: any) => { bodies.push(JSON.parse(init.body));
      return sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }); }) as any;
    const model = createOpenRouter({ apiKey: 'k', fetch: fetchMock })(modelId);
    await streamText({ model, messages: [{ role: 'user', content: 'go' }], providerOptions }).consumeStream();
    return bodies[0];
  };
  const facts = (over: any = {}) => ({ levels: ['low', 'medium', 'high'], canTurnOff: false, control: 'effort', ...over });

  it('Claude: the level is sent as top-level `verbosity` with reasoning.enabled, and no unknown key', async () => {
    const options = resolveRequestReasoning({ facts: facts() as any, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'high' });
    const body = await run('anthropic/claude-opus-4.8', options);
    expect(body.verbosity).toBe('high');
    expect(body.textVerbosity).toBeUndefined();
    expect(body.reasoning).toEqual({ enabled: true });
  });
  it('other models: reasoning:{effort} and the "off" form reach the body', async () => {
    const level = await run('deepseek/deepseek-v4', resolveRequestReasoning({ facts: facts() as any, provider: 'openrouter', modelId: 'deepseek/deepseek-v4', effort: 'medium' }));
    expect(level.reasoning).toEqual({ effort: 'medium' });
    const off = await run('deepseek/deepseek-v4', resolveRequestReasoning({ facts: facts({ canTurnOff: true }) as any, provider: 'openrouter', modelId: 'deepseek/deepseek-v4', effort: 'off' }));
    expect(off.reasoning).toEqual({ effort: 'none' });
  });
});
