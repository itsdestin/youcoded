// Plan §1d "keep thinking in history": one pinning test per rule, offline.
// Pure rules first (reasoning-history.ts), then the session wiring with scripted models.
import { describe, it, expect, beforeEach } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../src/main/harness/harness-session';
import {
  keptStepContent, withoutThinking, thinkingRefusal, carryableReasoning, forgetThinkingRefusals, renameReasoningContentField,
  reasoningFieldFor, rememberThinkingRefusal, routeKey, type ThinkingRoute,
} from '../src/main/harness/reasoning-history';
import { rebuildHistoryWithOrigins } from '../src/main/harness/history-rebuild';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { textChunks, toolCallChunk, finishChunk, stream, reasoningChunks } from './helpers/scripted-model';
import { makeOpts, fakeTool } from './helpers/harness-fakes';

const route = (providerType: string, modelId = 'm'): ThinkingRoute => ({ providerType, providerId: `p-${providerType}`, modelId });
const call = { toolCallId: 'c1', toolName: 'Read', input: { file_path: 'a' } };
const assistant = (...content: any[]) => [{ role: 'assistant', content }] as any;
const sig = (signature: string) => ({ anthropic: { signature } });

beforeEach(() => forgetThinkingRefusals());

describe('keptStepContent (rules 1, 3, 4, 5)', () => {
  it('keeps signed Claude thinking in front of the text, with its signature', () => {
    const out = keptStepContent({
      route: route('anthropic'), toolCalls: [call], finishReason: 'tool-calls',
      responseMessages: assistant({ type: 'reasoning', text: 'plan', providerMetadata: sig('S1') },
        { type: 'text', text: 'ok' }, { type: 'tool-call', ...call }),
    })!;
    expect(out.map(p => p.type)).toEqual(['reasoning', 'text', 'tool-call']);
    expect(out[0].providerOptions).toEqual(sig('S1'));
  });

  it('rule 3: an empty unsigned block is dropped, a signed or redacted one is kept even when empty', () => {
    const unsigned = keptStepContent({ route: route('anthropic'), toolCalls: [call], responseMessages: assistant(
      { type: 'reasoning', text: '' }, { type: 'tool-call', ...call }) });
    expect(unsigned).toBeNull();   // nothing worth keeping: today's flat message is used
    const redacted = keptStepContent({ route: route('anthropic'), toolCalls: [call], responseMessages: assistant(
      { type: 'reasoning', text: '', providerMetadata: { anthropic: { redactedData: 'ENC' } } }, { type: 'tool-call', ...call }) })!;
    expect(redacted[0]).toMatchObject({ type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: 'ENC' } } });
  });

  it('rule 4: a cut-off step drops thinking unless real text or a complete call follows', () => {
    const only = keptStepContent({ route: route('anthropic'), toolCalls: [], finishReason: 'length',
      responseMessages: assistant({ type: 'reasoning', text: 'half a thought', providerMetadata: sig('S') }) });
    expect(only).toBeNull();
    const withText = keptStepContent({ route: route('anthropic'), toolCalls: [], finishReason: 'length',
      responseMessages: assistant({ type: 'reasoning', text: 'whole thought', providerMetadata: sig('S') }, { type: 'text', text: 'partial answ' }) })!;
    expect(withText.map(p => p.type)).toEqual(['reasoning', 'text']);
    const trailing = keptStepContent({ route: route('anthropic'), toolCalls: [], finishReason: 'error',
      responseMessages: assistant({ type: 'text', text: 'x' }, { type: 'reasoning', text: 'cut here', providerMetadata: sig('S') }) });
    expect(trailing).toBeNull();   // the block with nothing after it goes; plain text alone uses today's flat message
  });

  it('rule 5: plain-text routes merge thinking into one block; DeepSeek and Kimi get a space when it is empty', () => {
    const merged = keptStepContent({ route: route('openai-compatible', 'qwen3'), toolCalls: [call], responseMessages: assistant(
      { type: 'reasoning', text: 'a' }, { type: 'reasoning', text: 'b' }, { type: 'tool-call', ...call }) })!;
    expect(merged[0]).toEqual({ type: 'reasoning', text: 'ab' });
    for (const model of ['deepseek-v4', 'kimi-k3']) {
      const filled = keptStepContent({ route: route('openai-compatible', model), toolCalls: [call], responseMessages: assistant(
        { type: 'tool-call', ...call }) })!;
      expect(filled[0]).toEqual({ type: 'reasoning', text: ' ' });
    }
    expect(keptStepContent({ route: route('openai-compatible', 'qwen3'), toolCalls: [call], responseMessages: assistant({ type: 'tool-call', ...call }) })).toBeNull();
  });

  it('rule 5: the field each model reads', () => {
    expect(reasoningFieldFor(route('openai-compatible', 'deepseek-v4'))).toBe('reasoning_content');
    expect(reasoningFieldFor(route('openai-compatible', 'gpt-oss-120b'))).toBe('reasoning');
    expect(reasoningFieldFor({ ...route('openai-compatible'), field: 'reasoning' })).toBe('reasoning');
    expect(reasoningFieldFor(route('openrouter'))).toBe('reasoning_details');
    expect(reasoningFieldFor(route('anthropic'))).toBeUndefined();
    const body = renameReasoningContentField({ messages: [{ role: 'assistant', reasoning_content: 'x' }, { role: 'user', content: 'y' }] });
    expect(body.messages[0]).toEqual({ role: 'assistant', reasoning: 'x' });
  });

  it('OpenAI: dropping a reasoning item also drops the ids on the items that point at it', () => {
    const out = keptStepContent({ route: route('openai'), toolCalls: [call], responseMessages: assistant(
      { type: 'reasoning', text: '' }, { type: 'tool-call', ...call, providerMetadata: { openai: { itemId: 'fc_1' } } }) });
    expect(out).toBeNull();
  });

  it('Gemini: the thought signature on a call is kept', () => {
    const out = keptStepContent({ route: route('google'), toolCalls: [call], responseMessages: assistant(
      { type: 'tool-call', ...call, providerMetadata: { google: { thoughtSignature: 'TS' } } }) })!;
    expect(out[0].providerOptions).toEqual({ google: { thoughtSignature: 'TS' } });
  });

  it('drops provider-private data that belongs to another provider', () => {
    const out = keptStepContent({ route: route('anthropic'), toolCalls: [call], responseMessages: assistant(
      { type: 'reasoning', text: 'x', providerMetadata: { ...sig('S'), openai: { itemId: 'rs_1' } } }, { type: 'tool-call', ...call }) })!;
    expect(out[0].providerOptions).toEqual(sig('S'));
  });
});

describe('removing thinking (rules 2, 8)', () => {
  it('withoutThinking drops blocks and private options, and leaves a thinking-free history as the same objects', () => {
    const plain = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'a' }] }] as any;
    expect(withoutThinking(plain)).toBe(plain);
    const kept = [{ role: 'assistant', content: [{ type: 'reasoning', text: 'r', providerOptions: sig('S') },
      { type: 'text', text: 'a', providerOptions: { google: { thoughtSignature: 'x' } } }] }] as any;
    expect(withoutThinking(kept)).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'a' }] }]);
  });
});

describe('carryableReasoning (thinking-only cut-off)', () => {
  const cut = (...parts: any[]) => ({ rawResponseMessages: assistant(...parts) });
  it('returns plain-text thinking for plain and OpenRouter-text routes', () => {
    expect(carryableReasoning(cut({ type: 'reasoning', text: 'step 1... ' }, { type: 'reasoning', text: 'step 2' }), route('openai-compatible'))).toBe('step 1... step 2');
    expect(carryableReasoning(cut({ type: 'reasoning', text: 'hm', providerMetadata: { openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'hm' }] } } }), route('openrouter', 'deepseek/x'))).toBe('hm');
  });
  it('never returns signed or encrypted thinking, or anything for Claude, ChatGPT and Gemini', () => {
    const signed = cut({ type: 'reasoning', text: 'secret', providerMetadata: sig('S') });
    for (const t of ['anthropic', 'openai', 'chatgpt', 'google']) expect(carryableReasoning(signed, route(t))).toBeUndefined();
    expect(carryableReasoning(cut({ type: 'reasoning', text: 'x', providerMetadata: { openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'x', signature: 'S' }] } } }), route('openrouter'))).toBeUndefined();
    expect(carryableReasoning(cut({ type: 'reasoning', text: '  ' }), route('openai-compatible'))).toBeUndefined();
  });
  it('is silent for a route that refused replayed thinking', () => {
    rememberThinkingRefusal(routeKey(route('openai-compatible')));
    expect(carryableReasoning(cut({ type: 'reasoning', text: 'x' }), route('openai-compatible'))).toBeUndefined();
  });
});

describe('thinkingRefusal (rule 6 detection)', () => {
  it.each([
    ['messages.1.content.0.thinking.signature: Invalid `signature` in `thinking` block', 'signature'],
    ["Item 'rs_123' of type 'reasoning' was provided without its required following item.", 'signature'],
    ['Unrecognized request argument supplied: reasoning_content', 'field'],
    ['messages.2.reasoning: Extra inputs are not permitted', 'field'],
  ])('%s', (message, kind) => expect(thinkingRefusal(new Error(message))).toBe(kind));
  it.each([
    "Unsupported value: 'reasoning.effort' does not support 'xhigh' with this model.",
    "400 reasoning_effort is not supported for this model, supported values are: low, medium, high",
    "Invalid value: 'max'. Supported values are: 'low', 'medium', 'high' (param: reasoning.effort)",
  ])('review F9: a refused thinking LEVEL is not a refused replay (%s)', (message) => expect(thinkingRefusal(new Error(message))).toBeNull());
  it('ignores unrelated errors and a MISSING Gemini signature', () => {
    expect(thinkingRefusal(new Error('rate limited'))).toBeNull();
    expect(thinkingRefusal(new Error('Function call is missing a thought_signature'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Session wiring
// ---------------------------------------------------------------------------
function modelFor(scripts: any[][], prompts: any[]) {
  let n = 0;
  return new MockLanguageModelV4({ doStream: async (req: any) => {
    prompts.push(req.prompt);
    const chunk = scripts[Math.min(n++, scripts.length - 1)];
    if (chunk instanceof Error) throw chunk;
    return { stream: simulateReadableStream({ chunks: chunk }) };
  } });
}
const THINK_THEN_CALL = stream(...reasoningChunks('r', 'I should read the file'), toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls'));
const DONE = stream(...textChunks('t', 'done'), finishChunk('stop'));
const assistantParts = (prompt: any[]) => prompt.filter(m => m.role === 'assistant').flatMap(m => m.content);

function session(providerType: string, scripts: any[][], prompts: any[], remember: boolean | (() => boolean) = true, modelId = 'qwen3') {
  const profile = resolveProfile({ providerType: providerType as any, modelId, contextLength: null });
  const rememberThinking = typeof remember === 'function' ? remember : () => remember;
  return new HarnessSession(makeOpts({
    binding: { providerId: `p-${providerType}`, modelId }, profile, tools: [fakeTool('Read')], rememberThinking,
    decide: async () => ({ action: 'allow', denyListed: false }),
  } as any), async () => modelFor(scripts, prompts) as any);
}

describe('HarnessSession keeps thinking (rules 1, 2, setting)', () => {
  it('same route: the next request carries the previous step\'s thinking', async () => {
    const prompts: any[] = [];
    await session('openai-compatible', [THINK_THEN_CALL, DONE], prompts).send('go');
    expect(assistantParts(prompts[1]).map(p => p.type)).toEqual(['reasoning', 'tool-call']);
    expect(assistantParts(prompts[1])[0].text).toBe('I should read the file');
  });

  it('setting off: exactly today\'s history (text and calls only)', async () => {
    const prompts: any[] = [];
    await session('openai-compatible', [THINK_THEN_CALL, DONE], prompts, false).send('go');
    expect(assistantParts(prompts[1]).map(p => p.type)).toEqual(['tool-call']);
  });

  it('the setting is read at request time: turning it off mid-chat removes kept thinking', async () => {
    const prompts: any[] = []; let on = true;
    const s = session('openai-compatible', [THINK_THEN_CALL, DONE, DONE], prompts, () => on);
    await s.send('go');
    on = false;
    await s.send('again');
    expect(assistantParts(prompts[2]).some(p => p.type === 'reasoning')).toBe(false);
  });

  it('a model switch drops all of it, text included', async () => {
    const prompts: any[] = [];
    const s = session('openai-compatible', [THINK_THEN_CALL, DONE, DONE], prompts);
    await s.send('go');
    s.setBinding({ providerId: 'p-other', modelId: 'other' });
    await s.send('and now?');
    expect(JSON.stringify(prompts[2])).not.toContain('I should read the file');
  });

  it('Claude: the signature streamed with the thinking comes back on the next request', async () => {
    const prompts: any[] = [];
    const thinking = stream({ type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'plan', providerMetadata: sig('SIG-9') },
      { type: 'reasoning-end', id: 'r' }, toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls'));
    await session('anthropic', [thinking, DONE], prompts, true, 'claude-x').send('go');
    const part = assistantParts(prompts[1]).find(p => p.type === 'reasoning');
    expect(part?.providerOptions?.anthropic?.signature).toBe('SIG-9');
  });
});

describe('self-heal (rule 6)', () => {
  it('retries once without the thinking, then remembers the route', async () => {
    const prompts: any[] = [];
    const refusal = Object.assign(new Error('messages.1.content.0.thinking.signature: Invalid `signature` in `thinking` block'), { statusCode: 400 });
    const thinking = stream({ type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'plan', providerMetadata: sig('BAD') },
      { type: 'reasoning-end', id: 'r' }, toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls'));
    const s = session('anthropic', [thinking, stream({ type: 'error', error: refusal }), DONE, thinking, DONE], prompts, true, 'claude-heal');
    await s.send('go');
    // call 0 thinks, call 1 is refused, call 2 is the retry WITHOUT the thinking
    expect(prompts).toHaveLength(3);
    expect(assistantParts(prompts[1]).some(p => p.type === 'reasoning')).toBe(true);
    expect(assistantParts(prompts[2]).some(p => p.type === 'reasoning')).toBe(false);
    // remembered: a later step on this route no longer keeps the blocks
    await s.send('more');
    await s.send('again');
    expect(prompts.slice(3).every(p => !assistantParts(p).some(x => x.type === 'reasoning'))).toBe(true);
  });
});

describe('restart rebuild (rule 7)', () => {
  const ev = (type: string, data: any, uuid: string) => ({ type, data, uuid, sessionId: 's', timestamp: 1 } as any);
  const events = [
    ev('user-message', { text: 'go' }, 'u1'),
    ev('assistant-thinking', { text: 'I should read', partId: 'r1' }, 't1'),
    ev('tool-use', { toolUseId: 'c1', toolName: 'Read', toolInput: { a: 1 } }, 'c1u'),
    ev('tool-result', { toolUseId: 'c1', toolName: 'Read', toolResult: 'ok' }, 'r1u'),
    ev('assistant-text', { text: 'done', partId: 'x' }, 'a1'),
    ev('turn-complete', {}, 'tc'),
  ];
  it('plain-text thinking returns from the saved chat; without the option nothing changes', () => {
    const withThinking = rebuildHistoryWithOrigins(events, undefined, { reasoning: 'plain' }).messages as any[];
    expect(withThinking[1].content.map((p: any) => p.type)).toEqual(['reasoning', 'tool-call']);
    expect(withThinking[1].content[0].text).toBe('I should read');
    const today = rebuildHistoryWithOrigins(events).messages as any[];
    expect(today[1].content.map((p: any) => p.type)).toEqual(['tool-call']);
  });
  it('thinking from before the last model switch is not replayed to the new model', () => {
    const switched = [events[0], events[1], ev('model-switch', { model: 'other' }, 'ms'), ...events.slice(2)];
    expect((rebuildHistoryWithOrigins(switched, undefined, { reasoning: 'plain' }).messages as any[])[1].content.map((p: any) => p.type)).toEqual(['tool-call']);
  });
  it('plain-fill adds the single space on a tool-calling turn that had no thinking', () => {
    const bare = events.filter(e => e.type !== 'assistant-thinking');
    expect((rebuildHistoryWithOrigins(bare, undefined, { reasoning: 'plain-fill' }).messages as any[])[1].content[0]).toEqual({ type: 'reasoning', text: ' ' });
  });
});
