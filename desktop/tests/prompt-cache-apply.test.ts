// Pins applyPromptCache/promptCacheMiddleware directly (pure request rewrite): where cache markers land per provider and the summary exception, so a refactor can't silently double-bill cache writes.
import { describe, it, expect } from 'vitest';
import { applyPromptCache, promptCacheMiddleware } from '../src/main/providers/prompt-cache';
import { withChatGptRequest } from '../src/main/providers/chatgpt-request-diagnostics';
import { ENV_OPEN } from '../src/main/harness/prompt-assembly';

const MARKER = { type: 'ephemeral', ttl: '1h' };
const base = (prompt: any[], providerOptions?: any): any => ({ prompt, ...(providerOptions ? { providerOptions } : {}) });
const sys = (content: string, po?: any): any => ({ role: 'system', content, ...(po ? { providerOptions: po } : {}) });
const user = (t: string): any => ({ role: 'user', content: [{ type: 'text', text: t }] });
const A = { provider: 'anthropic' as const, modelId: 'claude-x', cacheKey: 'k1' };

describe('applyPromptCache: anthropic', () => {
  it('marks the last system message and sets the top-level tail marker', () => {
    const out: any = applyPromptCache(base([sys('s1'), sys('s2'), user('hi')]), A);
    expect(out.prompt[0].providerOptions).toBeUndefined();
    expect(out.prompt[1].providerOptions.anthropic.cacheControl).toEqual(MARKER);
    expect(out.prompt[2]).toEqual(user('hi'));
    expect(out.providerOptions.anthropic.cacheControl).toEqual(MARKER);
  });

  it('splits the last system message at the env block into two marked blocks', () => {
    const content = `identity\n\n${ENV_OPEN}\ndate</env>`;
    const out: any = applyPromptCache(base([sys(content), user('x')]), A);
    expect(out.prompt).toHaveLength(3);
    expect(out.prompt[0].content).toBe('identity');
    expect(out.prompt[1].content).toBe(`${ENV_OPEN}\ndate</env>`);
    for (const i of [0, 1]) expect(out.prompt[i].providerOptions.anthropic.cacheControl).toEqual(MARKER);
  });

  it('does not split when the env block is at the very start (index 0 / absent)', () => {
    for (const content of [`\n\n${ENV_OPEN}x`, 'plain']) {
      const out: any = applyPromptCache(base([sys(content)]), A);
      expect(out.prompt).toHaveLength(1);
      expect(out.prompt[0].content).toBe(content);
      expect(out.prompt[0].providerOptions.anthropic.cacheControl).toEqual(MARKER);
    }
  });

  it('with no system message, marks no messages but still sets the tail marker', () => {
    const out: any = applyPromptCache(base([user('hi')]), A);
    expect(out.prompt).toEqual([user('hi')]);
    expect(out.providerOptions.anthropic.cacheControl).toEqual(MARKER);
  });

  it('summary purpose marks the system block only, no tail marker', () => {
    const out: any = applyPromptCache(base([sys('s'), user('x')]), { ...A, purpose: 'summary' });
    expect(out.prompt[0].providerOptions.anthropic.cacheControl).toEqual(MARKER);
    expect(out.providerOptions).toBeUndefined();
  });

  it('preserves existing providerOptions and does not mutate the input', () => {
    const params = base([sys('s', { anthropic: { foo: 1 }, other: { a: 1 } })], { anthropic: { thinking: true }, openai: { z: 1 } });
    const snapshot = JSON.stringify(params);
    const out: any = applyPromptCache(params, A);
    expect(out.prompt[0].providerOptions.anthropic).toEqual({ foo: 1, cacheControl: MARKER });
    expect(out.prompt[0].providerOptions.other).toEqual({ a: 1 });
    expect(out.providerOptions.anthropic).toEqual({ thinking: true, cacheControl: MARKER });
    expect(out.providerOptions.openai).toEqual({ z: 1 });
    expect(JSON.stringify(params)).toBe(snapshot);
  });
});

describe('applyPromptCache: openai', () => {
  it('sets promptCacheKey (also on summaries) and leaves the prompt untouched', () => {
    const p = base([sys('s'), user('x')], { openai: { a: 1 } });
    for (const purpose of [undefined, 'summary']) {
      const out: any = applyPromptCache(p, { provider: 'openai', modelId: 'gpt', cacheKey: 'k9', purpose });
      expect(out.providerOptions.openai).toEqual({ a: 1, promptCacheKey: 'k9' });
      expect(out.prompt).toBe(p.prompt);
    }
  });
});

describe('applyPromptCache: openrouter', () => {
  const R = (modelId: string, purpose?: string) => ({ provider: 'openrouter' as const, modelId, cacheKey: 'sess', purpose });
  it('claude models get session_id and cache_control', () => {
    const out: any = applyPromptCache(base([user('x')]), R('anthropic/claude-sonnet'));
    expect(out.providerOptions.openrouter).toEqual({ session_id: 'sess', cache_control: MARKER });
  });
  it('non-claude models get session_id only', () => {
    const out: any = applyPromptCache(base([user('x')]), R('deepseek/deepseek-chat'));
    expect(out.providerOptions.openrouter).toEqual({ session_id: 'sess' });
  });
  it('summary on a claude model keeps session_id but drops cache_control', () => {
    const out: any = applyPromptCache(base([user('x')], { openrouter: { keep: 1 } }), R('anthropic/claude-sonnet', 'summary'));
    expect(out.providerOptions.openrouter).toEqual({ keep: 1, session_id: 'sess' });
  });
});

describe('promptCacheMiddleware', () => {
  const mw = promptCacheMiddleware(A);
  const run = (params: any) => (mw as any).transformParams({ params });
  it('treats a request outside any harness context as ordinary (tail marker set)', async () => {
    const out = await run(base([sys('s')]));
    expect(out.providerOptions.anthropic.cacheControl).toEqual(MARKER);
  });
  it('reads the summary purpose from the ChatGPT request context', async () => {
    const out = await withChatGptRequest('s', 'summary', () => run(base([sys('s')])));
    expect(out.providerOptions).toBeUndefined();
  });
  it('other purposes (chat) still get the tail marker', async () => {
    const out = await withChatGptRequest('s', 'chat', () => run(base([sys('s')])));
    expect(out.providerOptions.anthropic.cacheControl).toEqual(MARKER);
  });
});
