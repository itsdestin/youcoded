import { describe, it, expect } from 'vitest';
import { matchesQuery } from '../src/shared/text-match';

// The bug that produced this file: the model picker showed "OpenAI: GPT-5.6
// Luna Pro" for the query "gpt", then "No models match." for "gpt 5.6".
const GPT = ['OpenAI: GPT-5.6 Luna Pro', 'OpenRouter'];

describe('matchesQuery', () => {
  it.each<[string, string, Array<string | null | undefined>, boolean]>([
    // finds a punctuated name from a space-separated query
    ['space-separated query finds punctuated name', 'gpt 5.6', GPT, true],
    ['partial version number', 'gpt 5', GPT, true],
    ['no such word — a miss is correct', 'gpt5', GPT, false],
    // still matches the punctuation the user typed
    ['typed punctuation still matches', 'gpt-5.6', GPT, true],
    ['single word', 'gpt', GPT, true],
    ['hyphenated query against a spaced name', 'luna-pro', GPT, true],
    // ignores word order and spans fields
    ['word order ignored', 'pro luna', GPT, true],
    ['spans fields', 'luna openrouter', GPT, true],
    // requires every word
    ['a wrong word excludes the row', 'gpt claude', GPT, false],
    ['this row only is not GPT-4', 'gpt 4', GPT, false],
    // the OTHER GPT rows the same query names
    ['finds GPT-4', 'gpt 4', ['OpenAI: GPT-4', 'OpenRouter'], true],
    ['finds GPT-4o mini', 'gpt 4', ['OpenAI: GPT-4o mini', 'OpenRouter'], true],
    ['excludes Claude Opus 4', 'gpt 4', ['Anthropic: Claude Opus 4', 'OpenRouter'], false],
    ['case-insensitive and extra whitespace', '  GPT   Luna ', GPT, true],
    ['blank query matches everything', '', GPT, true],
    ['whitespace-only query matches everything', '   ', GPT, true],
    ['tolerates absent fields', 'qwen', ['qwen3-30b-a3b', null, undefined], true],
    ['tolerates absent fields with two words', 'qwen 30b', ['qwen3-30b-a3b', null], true],
  ])('%s', (_label, query, fields, expected) => {
    expect(matchesQuery(query, ...fields)).toBe(expected);
  });
});
