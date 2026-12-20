// desktop/tests/provider-brand.test.ts
import { describe, it, expect } from 'vitest';
import { resolveModelBrand } from '../src/renderer/components/provider-brand';

describe('resolveModelBrand', () => {
  it.each([
    ['Qwen (version numbers or suffixes)', 'qwen', ['qwen2.5-coder:14b', 'qwen3-30b-a3b', 'qwen/qwen-2.5-72b-instruct', 'qwq-32b-preview']],
    ['OpenAI / GPT', 'openai', ['openai/gpt-5.6-sol', 'gpt-4o', 'o3-mini']],
    ['Anthropic / Claude', 'anthropic', ['anthropic/claude-sonnet-4-6', 'claude-3-5-sonnet-20241022', 'opus']],
    ['Google / Gemini / Gemma', 'google', ['google/gemini-2.5-flash', 'gemma-2-9b-it']],
    ['Grok / xAI', 'grok', ['x-ai/grok-3', 'grok-2-1212']],
    ['Kimi / Moonshot', 'kimi', ['moonshot/kimi-k1.5', 'kimi-latest']],
    ['DeepSeek', 'deepseek', ['deepseek/deepseek-r1', 'deepseek-chat']],
    ['Meta / Llama', 'meta', ['meta-llama/llama-3-70b-instruct', 'llama-3.3-70b']],
    ['Mistral / Codestral', 'mistral', ['mistral/codestral-2501', 'mistral-large-2411']],
    ['Perplexity', 'perplexity', ['perplexity/sonar-reasoning']],
    ['Cohere', 'cohere', ['cohere/command-r-plus']],
  ])('detects %s models', (_vendor, icon, ids) => {
    for (const id of ids) expect(resolveModelBrand(id)?.icon, id).toBe(icon);
  });

  // The Claude Code runtime gets the CC mascot, NOT the Anthropic mark, even
  // though its model ids all match /claude/i. Pinned because the resume
  // browser's card line and its Model picker disagreed for exactly this reason
  // (2026-09-04): one mark per session, everywhere it is shown.
  it('pins the Claude Code runtime to the CC mascot, ahead of the id sweep', () => {
    expect(resolveModelBrand('claude-opus-5', 'claude-code')?.icon).toBe('claudecode');
    expect(resolveModelBrand('claude-haiku-4-5-20251001', 'claude-code')?.icon).toBe('claudecode');
    expect(resolveModelBrand('<synthetic>', 'claude-code')?.icon).toBe('claudecode');
    // An Anthropic API key (OpenRouter or direct) is still the Anthropic mark.
    expect(resolveModelBrand('anthropic/claude-opus-5', 'openrouter')?.icon).toBe('anthropic');
    expect(resolveModelBrand('claude-opus-5', 'anthropic')?.icon).toBe('anthropic');
  });

  it('falls back to null for unrecognized models', () => {
    expect(resolveModelBrand('custom-endpoint-unknown-model-xyz')).toBeNull();
    expect(resolveModelBrand(undefined)).toBeNull();
  });
});
